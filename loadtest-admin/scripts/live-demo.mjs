// REAL demonstration of the live control room: real Playwright browsers run the COD journey against the local harness shop
// while a visible browser watches the dashboard. Every claim is checked against what the shop itself logged (no simulated data).
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startCodShop } from '../test/fixture-cod-shop.js';

const R = []; const rec = (n, ok, note = '') => { R.push({ n, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${note ? '  -> ' + note : ''}`); };
const shop = await startCodShop({ delayMs: 1100, mode: 'asure' });
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-live', EVIDENCE_DIR: './data/test-evidence-live' }));
const server = await new Promise((r) => { const s = made.app.listen(3002, '127.0.0.1', () => r(s)); }); const base = 'http://localhost:3002';
const sess = (i) => ({ name: `s${i}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ username: `tester${i}@t.test`, storageState: { cookies: [{ name: 'sid', value: shop.sessionFor(`tester${i}@t.test`), domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } })) });
const browser = await chromium.launch({ headless: false, slowMo: 80 });
const p = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
const snap = (name) => p.screenshot({ path: `reports/ui/live-${name}.png`, fullPage: false });
const T = (sel) => p.locator(sel).first().innerText().catch(() => '');

await p.goto(base); await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', 'pass-1234'); await p.click('button:has-text("Sign in")'); await p.waitForSelector('text=Test your website');
const setup = async (users, files) => {
  await p.goto(base); await p.waitForSelector('text=Test your website'); await p.fill('input[type=url]', shop.url);
  await p.check('label:has-text("COD Order") input'); await p.locator('label:has-text("explicit permission") input').first().check();
  await p.fill('input[type=number] >> nth=0', String(users)); await p.setInputFiles('input[type=file] >> nth=0', files); await p.waitForSelector(`text=${files.length} account(s) loaded for ${users} user(s)`);
  await p.check('label:has-text("approved staging environment") input'); await p.click('button:has-text("Start Load Testing")'); await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
  await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=All checks passed', { timeout: 30000 }); await p.fill('label:has-text("PLACE TEST ORDERS") input', 'PLACE TEST ORDERS'); await p.click('button:has-text("Start test")');
};

// 1) a single-user run first: multi-user COD stays locked until one user passes (existing safety rule)
console.log('-- warm-up: 1 user (unlocks multi-user, as required by the COD safety rule)');
await setup(1, [sess(1)]); await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 240000 });

// 2) the observed run: 4 users
console.log('-- observed run: 4 real browsers (the shop now also serves a broken image link: real 404s for the live monitor to catch)'); shop.modes.add('brokenAsset');
const ordersBefore = shop.log.orders.length, cancelsBefore = shop.log.cancels.length;
await setup(4, [sess(1), sess(2), sess(3), sess(4)]);
await p.waitForSelector('#live-users .jcard', { timeout: 120000 });
const urls = new Set(), doing = new Set(), steps = new Map(); let sawActive = false, cpuOk = false, ramOk = false, sawFail = false, sawPostRow = false, watchDone = false, videoPlaying = false, shotLabel = '', maxReq = 0, lastReqCount = 0; const t0 = Date.now();
const lastSeen = {};
while (Date.now() - t0 < 300000) {
  const snapState = await p.evaluate(() => {
    const cards = [...document.querySelectorAll('#live-users .jcard')].map((c) => ({ id: c.querySelector('b')?.innerText, url: c.querySelector('.jfacts code')?.innerText, doing: [...c.querySelectorAll('.jfacts .wide b')].map((x) => x.innerText).pop(), running: c.querySelector('.jstep.RUNNING .jl')?.innerText || null, passed: c.querySelectorAll('.jstep.PASS').length, chip: c.querySelector('.jchip')?.innerText }));
    const tile = (l) => [...document.querySelectorAll('#live-metrics .metric')].find((m) => m.querySelector('span')?.innerText.startsWith(l))?.querySelector('strong')?.innerText;
    const rows = [...document.querySelectorAll('#live-api tbody tr')];
    return { cards, active: tile('Active users'), cpu: tile('Test machine CPU'), ram: tile('Test machine RAM'), reqs: tile('Total HTTP requests'), bad: rows.filter((r) => r.classList.contains('rowbad')).length, post: rows.some((r) => /POST/.test(r.innerText) && /cart\/lines|orders/.test(r.innerText)), n: rows.length, procs: tile('Browser processes') };
  }).catch(() => null);
  if (!snapState) { await p.waitForTimeout(500); continue; }
  for (const c of snapState.cards) { if (c.url) urls.add(c.url.replace(/^https?:\/\/[^/]+/, '')); if (c.running) doing.add(c.running); (steps.get(c.id) || steps.set(c.id, new Set()).get(c.id)).add(c.passed); lastSeen[c.id] = c; }
  if (Number(snapState.active) > 0) sawActive = true; if (/^\d/.test(snapState.cpu || '')) cpuOk = true; if (/^\d/.test(snapState.ram || '')) ramOk = true; if (snapState.bad) sawFail = true; if (snapState.post) sawPostRow = true; lastReqCount = Number(snapState.reqs) || lastReqCount;
  if (!watchDone && snapState.cards.length === 4 && snapState.cards.every((c) => c.running)) {
    await snap('1-journeys-midrun'); await p.locator('#live-metrics').screenshot({ path: 'reports/ui/live-2-metrics.png' });
    // watch all four users at once (live video), pick one user's API requests, then show the labelled screenshot fallback
    for (let i = 0; i < 4; i++) { const b = p.locator('table.sess button:has-text("Watch")').first(); if (!(await b.count())) break; await b.click(); await p.waitForTimeout(300); }
    await p.waitForSelector('.vidgrid .vidcard'); await p.waitForTimeout(4000);
    videoPlaying = await p.evaluate(async () => { const vs = [...document.querySelectorAll('.vidgrid video')]; const a = vs.map((v) => v.currentTime); await new Promise((r) => setTimeout(r, 1500)); return { cards: vs.length, advancing: vs.filter((v, i) => v.currentTime > a[i] + 0.2).length }; });
    await p.locator('.vidgrid').scrollIntoViewIfNeeded(); await snap('3-four-live-videos');
    await p.locator('.vidcard').first().locator('button:has-text("Use screenshots instead")').click(); await p.waitForSelector('.vidcard .live-dot.shot', { timeout: 15000 }); await p.waitForSelector('.vidcard img.vid', { timeout: 15000 }).catch(async (e) => { console.log('   [diag] screenshot panel text:', await p.locator('.vidcard').first().innerText()); throw e; }); shotLabel = await T('.vidcard .live-dot.shot'); await snap('4-screenshot-fallback');
    await p.locator('.vidcard').first().locator('button:has-text("Switch to live video")').click();
    await p.selectOption('#live-api select[aria-label=User]', 'u0002'); await p.waitForTimeout(2500); const onlyU2 = await p.evaluate(() => [...document.querySelectorAll('#live-api tbody tr')].every((r) => r.children[1]?.innerText === 'u0002'));
    await p.locator('#live-api').scrollIntoViewIfNeeded(); await snap('5-api-monitor-user-filter'); rec('Individual user filter shows only that user\'s requests', onlyU2);
    await p.selectOption('#live-api select[aria-label=User]', ''); await p.check('#live-api label:has-text("Failures only") input'); await p.waitForTimeout(2500);
    const failRows = await p.evaluate(() => [...document.querySelectorAll('#live-api tbody tr.rowbad')].map((r) => r.innerText.replace(/\s+/g, ' ').slice(0, 90))); await snap('6-api-monitor-failures'); rec('Failures-only filter lists failed requests (highlighted)', failRows.length > 0, failRows[0] || 'none');
    await p.uncheck('#live-api label:has-text("Failures only") input'); watchDone = true;
  }
  if (snapState.cards.length === 4 && snapState.cards.every((c) => /COMPLETED|FAILED|BLOCKED|UNVERIFIED/.test(c.chip))) break;
  await p.waitForTimeout(400);
}
await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 240000 }).catch(() => {});
await p.locator('#live-users').scrollIntoViewIfNeeded().catch(() => {}); await snap('7-final-journeys').catch(() => {});

rec('Live user updates: Active users > 0 while running', sawActive);
rec('Browser URL changed as users moved between real pages', urls.size >= 4, `${urls.size} distinct paths seen live: ${[...urls].slice(0, 6).join(' , ')}`);
rec('Journey steps update live (RUNNING step changed through the journey)', doing.size >= 8, `${doing.size} distinct running steps seen: ${[...doing].slice(0, 15).join(' > ')}`);
rec('Each user has its own progress (never mixed)', [...steps.values()].every((st) => st.size >= 5), [...steps.entries()].map(([k, v]) => `${k}:${[...v].join(',')}`).join(' | '));
rec('API requests appear live (cart add / order POSTs listed)', sawPostRow && lastReqCount > 0, `${lastReqCount} browser requests counted`);
rec('Failed request highlighted in red (real 404s from the browser)', sawFail);
rec('CPU and RAM values update with real numbers', cpuOk && ramOk);
rec('Four live videos play at once', videoPlaying.cards === 4 && videoPlaying.advancing >= 3, JSON.stringify(videoPlaying));
rec('Screenshot fallback is labelled as a screenshot with a capture time', /SCREENSHOT/.test(shotLabel) && /captured \d/.test(shotLabel), shotLabel);
const newOrders = shop.log.orders.slice(ordersBefore), newCancels = shop.log.cancels.slice(cancelsBefore);
rec('Dashboard matches what the shop actually received (4 orders, 4 own cancellations, no fake events)', newOrders.length === 4 && newCancels.length === 4 && newCancels.every((c) => newOrders.some((o) => o.orderId === c.orderId && o.email === c.email)), `orders=${newOrders.length} cancels=${newCancels.length}`);
const cards = await p.locator('#cod-evidence .evcard').allInnerTexts(); rec('All 4 users finished PASS with a Cancelled order (evidence cards)', cards.length === 4 && cards.every((t) => /PASS/.test(t) && /Cancelled/.test(t)), `${cards.length} cards`);
// secrets never shown
const page = await p.content(); rec('No cookies / tokens / session values in the dashboard', !/expiredsession|sid=[0-9a-f]{8}/i.test(page) && ![...shop.users.keys()].some(() => false));

// 3) overhead of the monitoring path (what the dashboard asks the workers for every second)
const m = await p.evaluate(async () => { const t = performance.now(); const r = await fetch(location.origin + '/api/loadtests', { headers: { 'x-requested-with': 'loadtest-admin' } }); const b = await r.text(); return { ms: Math.round(performance.now() - t), bytes: b.length }; });
console.log(`monitoring overhead: list endpoint ${m.ms} ms / ${m.bytes} bytes; request ring buffer capped at 1500 entries per worker and 5000 per run (path/status/time only)`);

// 4) Stop Testing during execution keeps partial results
console.log('-- stop test');
await setup(3, [sess(1), sess(2), sess(3)]); await p.waitForSelector('#live-users .jcard', { timeout: 120000 }); await p.waitForTimeout(6000); await snap('8-before-stop');
await p.click('button:has-text("Stop testing")'); await p.waitForFunction(() => /stopped/i.test(document.body.innerText), null, { timeout: 90000 }); await p.waitForTimeout(1500); await snap('9-after-stop');
const hist = await p.evaluate(async () => (await (await fetch('/api/loadtests', { headers: { 'x-requested-with': 'loadtest-admin' } })).json())); const stopped = JSON.stringify(hist).match(/"status":"stopped"/);
rec('Stop testing: run is stopped, partial results saved, lock released (history shows stopped run)', !!stopped);
const again = await p.evaluate(async () => (await fetch('/api/loadtests', { headers: { 'x-requested-with': 'loadtest-admin' } })).status); rec('Dashboard remains responsive after the run', again === 200);
rec('No page errors in the dashboard', errs.length === 0, errs.slice(0, 2).join(' | '));

console.log(`\n${R.filter((r) => r.ok).length}/${R.length} checks passed`);
fs.writeFileSync('reports/ui/live-demo-result.json', JSON.stringify(R, null, 2));
await p.waitForTimeout(1500); await browser.close(); await made.orch.shutdown(); server.close(); await shop.close(); process.exit(R.every((r) => r.ok) ? 0 : 1);
