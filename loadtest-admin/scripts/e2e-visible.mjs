// VISIBLE-browser end-to-end walkthrough of the dashboard against a LOCAL harness shop that mimics the AsureMart flow (never the real site).
// A separate dashboard instance (port 3002) is used so the real-site instance on 3001 keeps ORDER_ALLOWED_HOSTS unset.
import fs from 'node:fs';
import { chromium } from 'playwright';
import { unzipSync } from 'fflate';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startCodShop } from '../test/fixture-cod-shop.js';

const R = []; const rec = (name, ok, note = '') => { R.push({ name, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  -> ' + note : ''}`); };
const shop = await startCodShop({ delayMs: 40, mode: 'asure' });
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-e2e', EVIDENCE_DIR: './data/test-evidence-e2e' }));
const server = await new Promise((r) => { const s = made.app.listen(3002, '127.0.0.1', () => r(s)); }); const base = 'http://localhost:3002';
const session = (i) => ({ name: `session-${i}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ username: `tester${i}@t.test`, storageState: { cookies: [{ name: 'sid', value: shop.sessionFor(`tester${i}@t.test`), domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } })) });

const browser = await chromium.launch({ headless: false, slowMo: 250 });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const p = await ctx.newPage();
const consoleErrors = []; p.on('pageerror', (e) => consoleErrors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/401 \(Unauthorized\)/.test(m.text())) consoleErrors.push(m.text()); });
const step = async (name, fn) => { try { await fn(); rec(name, true); } catch (e) { rec(name, false, String(e.message).split('\n')[0].slice(0, 200)); await p.screenshot({ path: `reports/ui/e2e-fail-${R.length}.png` }).catch(() => {}); } };
const login = async (pw = 'pass-1234') => { await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', pw); await p.click('button:has-text("Sign in")'); };
const openCod = async () => { await p.click('.tabs button:has-text("Quick")').catch(() => {}); await p.fill('input[type=url]', shop.url); if (!(await p.locator('label:has-text("COD Order") input').isChecked())) await p.check('label:has-text("COD Order") input'); const perm = p.locator('label:has-text("explicit permission") input').first(); if (!(await perm.isChecked())) await perm.check(); };
const startCod = async (users, files, { approve = true } = {}) => {
  await p.fill('input[type=number] >> nth=0', String(users)); await p.setInputFiles('input[type=file] >> nth=0', files);
  await p.waitForSelector(`text=${files.length} account(s) loaded for ${users} user(s)`);
  if (approve && !(await p.locator('label:has-text("approved staging environment") input').isChecked())) await p.check('label:has-text("approved staging environment") input');
  await p.click('button:has-text("Start Load Testing")'); await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
  await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=All checks passed', { timeout: 30000 });
  await p.fill('label:has-text("PLACE TEST ORDERS") input', 'PLACE TEST ORDERS'); await p.click('button:has-text("Start test")');
};

await p.goto(base);
await step('1a Login page: wrong password shows an error and does not sign in', async () => { await login('wrong-pass'); await p.waitForSelector('text=/invalid|incorrect|failed/i', { timeout: 8000 }); if (await p.locator('text=Test your website').count()) throw new Error('signed in with a wrong password'); });
await step('1b Admin login with the right password', async () => { await p.fill('input[type=password]', ''); await login(); await p.waitForSelector('text=Test your website'); });
await step('1c Sign out returns to the login page, then sign in again', async () => { await p.click('button:has-text("Sign out")'); await p.waitForSelector('input[type=password]'); await login(); await p.waitForSelector('text=Test your website'); });
await step('1d Navigation: Reports, Advanced, Quick test tabs open', async () => { for (const t of ['Reports', 'Advanced', 'Quick']) { await p.click(`.tabs button:has-text("${t}")`); await p.waitForTimeout(500); } });
await step('1e Form validation: bad URL, URL not on allow-list, user ranges per mode', async () => {
  await p.fill('input[type=url]', 'not a url'); await p.waitForSelector('text=Enter the full address');
  await p.fill('input[type=url]', 'https://evil.example.org'); await p.waitForSelector('text=not on the approved list');
  await p.fill('input[type=url]', shop.url);
  await p.click('button:has-text("Low load test")'); await p.fill('input[type=number] >> nth=0', '5'); await p.waitForSelector('text=Low testing needs 10 to 100 users');
  await p.click('button:has-text("Threshold test")'); await p.fill('input[type=number] >> nth=0', '5'); await p.waitForSelector('text=Threshold testing needs a maximum of 10 to 1,000');
  await p.click('button:has-text("Smoke test")');
});
await step('1f Responsive layout: phone width has no horizontal scrolling', async () => { await p.setViewportSize({ width: 390, height: 800 }); await p.waitForTimeout(500); const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); await p.screenshot({ path: 'reports/ui/e2e-mobile.png' }); await p.setViewportSize({ width: 1280, height: 900 }); if (over > 2) throw new Error(`page overflows by ${over}px`); });
await step('1g Light/dark theme toggle works', async () => { const b = p.locator('.hdr-right button').first(); const before = await p.evaluate(() => document.documentElement.dataset.theme || getComputedStyle(document.body).backgroundColor); await b.click(); await p.waitForTimeout(400); const after = await p.evaluate(() => document.documentElement.dataset.theme || getComputedStyle(document.body).backgroundColor); if (before === after) throw new Error('theme did not change'); await b.click(); });

await openCod();
await step('1h COD option replaces test modes; user count limited to 1-5', async () => { if (await p.locator('button:has-text("Smoke test")').count()) throw new Error('normal modes still visible'); await p.fill('input[type=number] >> nth=0', '6'); await p.waitForSelector('text=COD order testing uses 1 to 5 users'); await p.fill('input[type=number] >> nth=0', '1'); });
await step('1i Upload: CSV, single JSON session, and multiple JSON sessions are all counted', async () => {
  await p.setInputFiles('input[type=file] >> nth=0', { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('email,password\nu1@t.test,pw1\n') }); await p.waitForSelector('text=1 account(s) loaded for 1 user(s)');
  await p.setInputFiles('input[type=file] >> nth=0', [session(1)]); await p.waitForSelector('text=1 account(s) loaded for 1 user(s)');
  await p.fill('input[type=number] >> nth=0', '3'); await p.setInputFiles('input[type=file] >> nth=0', [session(1), session(2), session(3)]); await p.waitForSelector('text=3 account(s) loaded for 3 user(s)'); await p.fill('input[type=number] >> nth=0', '1');
});
await step('1j Without the approval box the run is refused with a clear message', async () => { await p.setInputFiles('input[type=file] >> nth=0', [session(1)]); await p.click('button:has-text("Start Load Testing")'); await p.waitForSelector('text=Here is what was found', { timeout: 120000 }); await p.waitForSelector('text=Tick the approval box'); await p.click('button:has-text("Change settings")'); });

// ---- full 1-user COD flow, watched live ----
let runId = null;
await step('2 One user: COD order + cancellation starts, live progress is real, run completes PASS', async () => {
  await p.setInputFiles('input[type=file] >> nth=0', [session(1)]); await p.check('label:has-text("approved staging environment") input'); await p.click('button:has-text("Start Load Testing")'); await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
  await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=All checks passed', { timeout: 30000 }); await p.fill('label:has-text("PLACE TEST ORDERS") input', 'PLACE TEST ORDERS'); await p.click('button:has-text("Start test")');
  await p.waitForSelector('text=COD order & cancellation: live progress per user', { timeout: 120000 });
  await p.waitForFunction(() => /PASS|RUNNING/.test(document.querySelector('table.codlive')?.innerText || ''), null, { timeout: 120000 }); await p.screenshot({ path: 'reports/ui/e2e-visible-live.png' });
  await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 240000 });
  const card = p.locator('#cod-evidence .evcard').first(); const text = await card.innerText();
  if (!/PASS/.test(text) || !/ORD-\d+/.test(text) || !/Cancelled/.test(text)) throw new Error('card does not show PASS/order id/Cancelled: ' + text.slice(0, 200));
  await p.waitForFunction(() => { const im = [...document.querySelectorAll('#cod-evidence .evcard .evshots img')]; return im.length >= 6 && im.every((x) => x.complete && x.naturalWidth > 200); });
  runId = (await p.locator('a:has-text("Download all evidence")').first().getAttribute('href')).match(/loadtests\/([^/]+)\//)[1]; await p.locator('#cod-evidence').screenshot({ path: 'reports/ui/e2e-visible-evidence.png' });
});
await step('2b Harness verification: exactly 1 order, COD only, only its own order cancelled, no Pay/partial-cancel click, unrelated order untouched', async () => {
  const L = shop.log; if (L.orders.length !== 1 || L.cancels.length !== 1 || L.nonCod || (L.partialCancels || 0)) throw new Error(JSON.stringify({ o: L.orders.length, c: L.cancels.length, nonCod: L.nonCod, partial: L.partialCancels }));
  if (L.cancels[0].orderId !== L.orders[0].orderId) throw new Error('cancelled a different order'); if (shop.users.get('tester1@t.test').orders.find((o) => o.product === 'Unrelated earlier order').status !== 'Placed') throw new Error('unrelated order changed');
});
await step('3 Downloads: ZIP has screenshots + evidence.json with API details; HTML and JSON reports contain the COD evidence', async () => {
  const get = (u) => p.evaluate(async (u) => { const r = await fetch(u, { headers: { 'x-requested-with': 'loadtest-admin' } }); const b = new Uint8Array(await r.arrayBuffer()); return { s: r.status, b: Array.from(b) }; }, u);
  const z = await get(`/api/loadtests/${runId}/evidence.zip`); const files = unzipSync(Uint8Array.from(z.b)); const names = Object.keys(files);
  for (const f of ['product-details.png', 'cart-added.png', 'cod-checkout.png', 'order-placed.png', 'my-orders.png', 'order-cancelled.png', 'evidence.json']) if (!names.some((n) => n.endsWith('/' + f))) throw new Error('zip missing ' + f);
  if (!names.some((n) => /^test-results\/run-[^/]+\/user-[^/]+\//.test(n))) throw new Error('zip layout wrong: ' + names[0]);
  const ev = JSON.parse(Buffer.from(files[names.find((n) => n.endsWith('evidence.json'))]).toString()); const api = JSON.stringify(ev);
  for (const k of ['priceInr', 'order', 'apis']) if (!api.includes(k)) throw new Error('evidence.json missing ' + k);
  const png = files[names.find((n) => n.endsWith('order-placed.png'))]; if (png.length < 3000) throw new Error('screenshot looks blank/tiny');
  const h = await get(`/api/loadtests/${runId}/report?format=html`); const html = Buffer.from(h.b).toString(); if (h.s !== 200 || !/COD Order/.test(html) || !/ORD-\d+/.test(html)) throw new Error('html report lacks COD evidence');
  const j = await get(`/api/loadtests/${runId}/report?format=json`); const js = JSON.parse(Buffer.from(j.b).toString()); if (!js.codSummary) throw new Error('json report lacks codSummary');
});
await step('3b Report history lists the run and View results opens it', async () => { await p.evaluate(() => window.scrollTo(0, 0)); console.log('   [diag] tabs:', await p.locator('.tabs button').allInnerTexts(), 'h2:', await p.locator('h2:visible').allInnerTexts()); await p.click('.tabs button:has-text("Reports")'); const back = p.locator('button:has-text("Back to all tests")'); if (await back.count()) await back.click(); console.log('   [diag] after Reports click h2:', await p.locator('h2:visible, h3:visible').allInnerTexts().catch(() => [])); await p.waitForSelector('h2:has-text("Past tests") >> visible=true'); if (!(await p.locator('table >> visible=true >> tbody tr').count())) throw new Error('no history rows'); await p.locator('button:has-text("View results") >> visible=true').first().click(); await p.waitForSelector('text=Download report (HTML) >> visible=true'); await p.click('.tabs button:has-text("Quick")'); });

// ---- Stop Testing during execution ----
await step('4 Stop Testing mid-run: run stops, partial result saved, lock released', async () => {
  await p.reload(); await p.waitForSelector('text=Test your website').catch(async () => { await login(); await p.waitForSelector('text=Test your website'); });
  await openCod(); await startCod(2, [session(1), session(2)]); await p.waitForSelector('text=COD order & cancellation: live progress per user', { timeout: 120000 }); await p.waitForTimeout(2500);
  await p.click('button:has-text("Stop test")'); await p.waitForFunction(() => /stopped/i.test(document.body.innerText), null, { timeout: 60000 });
  const st = await p.evaluate(async () => (await (await fetch('/api/loadtests', { headers: { 'x-requested-with': 'loadtest-admin' } })).json())); const rows = st.tests || st.runs || st; const s = JSON.stringify(rows); if (!/stopped/i.test(s)) throw new Error('history does not show a stopped run');
});
// ---- 3-user smoke ----
await step('5 Three users: separate contexts/accounts/carts/orders, each cancels only its own', async () => {
  const before = { o: shop.log.orders.length, c: shop.log.cancels.length };
  await p.goto(base); await p.waitForSelector('text=Test your website'); await openCod(); await startCod(3, [session(1), session(2), session(3)]);
  await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 420000 });
  await p.waitForFunction(() => document.querySelectorAll('#cod-evidence .evcard').length === 3, null, { timeout: 60000 }); await p.locator('#cod-evidence').screenshot({ path: 'reports/ui/e2e-visible-3users.png' });
  const cards = await p.locator('#cod-evidence .evcard').allInnerTexts(); if (!cards.every((t) => /PASS/.test(t))) throw new Error('not every user passed');
  const newOrders = shop.log.orders.slice(before.o), newCancels = shop.log.cancels.slice(before.c);
  const owners = new Set(newOrders.map((o) => o.email)); if (owners.size !== 3) throw new Error('orders were not from 3 separate accounts');
  for (const o of newOrders) if (!newCancels.some((c) => c.orderId === o.orderId && c.email === o.email)) throw new Error('an order was not cancelled by its own account');
  for (const c of newCancels) if (!newOrders.some((o) => o.orderId === c.orderId && o.email === c.email)) throw new Error('cancelled something that is not its own order');
  for (const u of ['tester1@t.test', 'tester2@t.test', 'tester3@t.test']) if (shop.users.get(u).orders.find((o) => o.product === 'Unrelated earlier order').status !== 'Placed') throw new Error('unrelated order touched');
});
await step('6 No unexpected browser console/page errors during the whole walkthrough', async () => { if (consoleErrors.length) throw new Error(consoleErrors.slice(0, 3).join(' | ')); });

console.log(`\n${R.filter((r) => r.ok).length}/${R.length} checks passed`);
fs.writeFileSync('reports/ui/e2e-visible-result.json', JSON.stringify(R, null, 2));
await p.waitForTimeout(2000); await browser.close(); await made.orch.shutdown(); server.close(); await shop.close(); process.exit(R.every((r) => r.ok) ? 0 : 1);
