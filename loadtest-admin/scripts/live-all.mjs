// LIVE run of every load-test mode on an APPROVED staging site, watched in a visible dashboard window, then (only with --cod) ONE COD order + cancellation.
//   node scripts/live-all.mjs https://pp.asuremart.com            -> load-test modes only (browse-only: no sign-in, no cart, no orders)
//   node scripts/live-all.mjs https://pp.asuremart.com --cod      -> then 1 user, Low scenario, saved session sessions/session-1.json:
//                                                                    places ONE Cash-on-Delivery test order (< Rs 10,000) and cancels that same order
// Uses its own dashboard copy (port 3002, throwaway login, in-memory DB). ORDER_ALLOWED_HOSTS is set ONLY in this copy and ONLY with --cod.
// Every safety rule still applies: capacity limits, Cloudflare never bypassed, COD only, price limit, clean cart, cancel only our own order.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { loadSession } from '../server/sessions.js';

const target = process.argv[2], withCod = process.argv.includes('--cod'), onlyCod = process.argv.includes('--cod-only');
if (!/^https?:\/\//.test(target || '')) { console.error('Usage: node scripts/live-all.mjs <approved-site-url> [--cod] [--cod-only]'); process.exit(2); }
const host = new URL(target).hostname, pass = crypto.randomBytes(12).toString('hex'), PORT = Number(process.env.FLOW_PORT || 3002);
const made = createApp(loadConfig({ JWT_SECRET: crypto.randomBytes(24).toString('hex'), ADMIN_USER: 'live', ADMIN_PASSWORD: pass, ALLOWED_TARGET_HOSTS: host, ...(withCod || onlyCod ? { ORDER_ALLOWED_HOSTS: host } : {}), DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings-live' }));
const server = await new Promise((r) => { const s = made.app.listen(PORT, '127.0.0.1', () => r(s)); }); const base = `http://localhost:${PORT}`;
fs.mkdirSync('reports/ui', { recursive: true });
const t0 = Date.now(), log = (m) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);
const browser = await chromium.launch({ headless: false });
const p = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const api = (m, u, b) => p.evaluate(async ({ m, u, b, H }) => { const r = await fetch(u, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; }, { m, u, b, H });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const showLive = async () => { await p.goto(base); await p.waitForSelector('text=Test running', { timeout: 30000 }).catch(() => {}); };
const waitRun = async (id, maxMin) => { for (let i = 0; i < maxMin * 30; i++) { const r = await api('GET', `/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.j.status)) return r.j; await sleep(2000); } return { status: 'timeout' }; };

await p.goto(base); await p.fill('input[autocomplete=username]', 'live'); await p.fill('input[type=password]', pass); await p.click('button:has-text("Sign in")'); await p.waitForSelector('text=Test your website');
log(`dashboard copy at ${base}, target ${target}${withCod || onlyCod ? ' (COD enabled for this copy only)' : ''}`);

if (!onlyCod) {
  // ---- 1. analyze the site once (same settings as Quick Test) and approve the reliable selectors ----
  log('analyzing the website...');
  const d = await api('POST', '/api/discovery', { targetUrl: target, authorized: true, inspectCart: false, cartMutations: false, maxCategories: 8, maxProducts: 4, pageDelayMs: 600 });
  if (d.s !== 202 && d.s !== 200) { log(`analysis refused: HTTP ${d.s} ${JSON.stringify(d.j).slice(0, 200)}`); process.exit(1); }
  let disc; for (let i = 0; i < 150; i++) { disc = (await api('GET', `/api/discovery/${d.j.id}`)).j; if (disc.status !== 'running') break; await sleep(2000); }
  if (!disc.report) { log(`analysis failed: ${disc.error || disc.status}`); process.exit(1); }
  const KEYS = ['categorySelector', 'productLinkSelector', 'productDetailSelector', 'priceSelector', 'quantitySelector', 'addToCartSelector', 'cartPath', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector'];
  const sel = {}; for (const k of KEYS) { const x = disc.report.selectors[k]; if (x && x.selector && x.stability !== 'low') sel[k] = x.selector; }
  const ap = await api('POST', `/api/discovery/${d.j.id}/approve`, { selectors: sel });
  const shop = { ...ap.j.config.shop, depth: 'browse', productsPerJourney: 1 };
  log(`analysis: ${disc.report.categories.filter((c) => !c.error).length} categories, ${disc.report.products.length} products; product links: ${shop.productLinkSelector}`);

  // ---- 2. every load-test mode, one after another (browse-only) ----
  const MODES = [
    ['Smoke', 'smoke', 3, { rampUpMinutes: 0.5, durationMinutes: 1 }],
    ['Custom', 'custom', 3, { rampUpMinutes: 0.25, durationMinutes: 1 }],
    ['Steady load (stability)', 'stability', 3, { rampUpMinutes: 0.5, durationMinutes: 2 }],
    ['Threshold (steps of 2)', 'threshold', 6, { rampUpMinutes: 1.5, durationMinutes: 1, thresholdLimits: { failurePct: 5, p95Ms: 5000, stepSize: 2, minResults: 2 } }],
    ['Low', 'low', 10, { rampUpMinutes: 1, durationMinutes: 1 }],
    ['Spike', 'spike', 10, { rampUpMinutes: 1, durationMinutes: 1 }],
    ['Gradual', 'gradual', 100, { rampUpMinutes: 10, durationMinutes: 10 }],
  ];
  for (const [name, scenario, users, timing] of MODES) {
    const body = { journey: 'shopping', scenario, targetUrl: target, users, mode: 'headless', timeoutSeconds: 30, authorized: true, discoveryId: d.j.id, recording: 'off', liveView: true, shop, ...timing };
    const r = await api('POST', '/api/loadtests', body);
    if (r.s !== 202) { const why = (r.j.issues || [r.j.error]).join(' | ').slice(0, 220); results.push({ name, users, outcome: 'NOT STARTED (safety check)', note: why }); log(`${name} (${users} users): NOT STARTED - ${why}`); continue; }
    log(`${name} (${users} users): running... watch it in the dashboard window`); await showLive();
    const st = await waitRun(r.j.id, 20);
    const rep = (await api('GET', `/api/loadtests/${r.j.id}/report?format=json`)).j; const s = rep.summary || {}, nd = rep.navigationDiagnostics || {};
    await p.goto(base); await p.waitForTimeout(1500); await p.screenshot({ path: `reports/ui/live-${scenario}.png` }).catch(() => {});
    const note = `result=${rep.evaluation?.result || st.result} journeys ok=${s.successful} failed=${s.failed} timeouts=${s.timeouts} crashes=${s.crashes} pageLoad avg=${s.pageLoad?.avg}ms p95=${s.pageLoad?.p95}ms max=${s.pageLoad?.max}ms page loads=${nd.total} failed=${nd.failed}${nd.failed ? ` ${JSON.stringify(nd.kinds)}` : ''}${rep.threshold ? ` threshold: ${rep.threshold.summary || ''}` : ''}`;
    results.push({ name, users, outcome: st.status === 'completed' ? `RAN: ${rep.evaluation?.result || st.result}` : `ENDED ${st.status}`, note, id: r.j.id });
    log(`${name}: ${note}`);
    for (const f of (nd.recent || []).slice(0, 5)) log(`   failure: ${f.sessionId} ${f.path} ${f.label} - ${f.evidence.join('; ')}`);
    fs.writeFileSync(`reports/ui/live-${scenario}-report.json`, JSON.stringify(rep, null, 2));
    await sleep(5000);   // a short pause between runs
  }
}

// ---- 3. COD order + cancellation: 1 user, Low scenario, the saved session (only with --cod) ----
if (withCod || onlyCod) {
  let sess; try { sess = loadSession(made.orch.cfg.sessionsDir, 'session-1.json'); } catch (e) { log(`COD not started: ${e.message}`); sess = null; }
  if (sess) {
    const body = { journey: 'cod', scenario: 'low', targetUrl: target, users: 1, mode: 'headed', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 45, authorized: true, recording: 'off', liveView: true,
      accounts: [{ username: 'session-1', storageState: sess.storageState }], cod: { navLabel: 'Electrical', stagingApproved: true } };
    const pf = await api('POST', '/api/loadtests/preflight', body);
    for (const x of pf.j.sessions || []) log(`COD sign-in check: ${x.status} - ${x.reason || (x.evidence || []).join('; ')}`);
    if (pf.s !== 200 || !pf.j.ok) { const why = (pf.j.issues || pf.j.errors || [pf.j.error]).join(' | '); results.push({ name: 'COD order + cancel', users: 1, outcome: 'NOT STARTED (safety check)', note: why }); log(`COD not started: ${why}`); }
    else {
      const r = await api('POST', '/api/loadtests', body);
      if (r.s !== 202) { const why = (r.j.issues || [r.j.error]).join(' | '); results.push({ name: 'COD order + cancel', users: 1, outcome: 'NOT STARTED', note: why }); log(`COD not started: ${why}`); }
      else {
        log('COD: running (a visible test browser opens; the dashboard shows live per-step progress)'); await showLive();
        const st = await waitRun(r.j.id, 15); const m = ((await api('GET', `/api/loadtests/${r.j.id}/evidence`)).j.users || [])[0] || {};
        await p.goto(base); await p.waitForTimeout(1500); await p.screenshot({ path: 'reports/ui/live-cod.png', fullPage: true }).catch(() => {});
        log(`COD verdict: ${m.verdict} | product: ${m.product ? `${m.product.name} Rs ${m.product.priceInr}` : '-'} | order: ${m.order ? m.order.id : '-'} | payment: ${m.paymentMethod || '-'} | final status: ${m.orderStatus || '-'}`);
        for (const s of m.steps || []) log(`   ${String(s.status).padEnd(10)} ${s.label}${s.error ? ` | ${s.error}` : s.reason ? ` | ${String(s.reason).slice(0, 220)}` : ''}`);
        const pd = (m.steps || []).find((s) => s.paymentDiagnostics); if (pd) { log('   payment controls seen (diagnostics):'); for (const x of pd.paymentDiagnostics) log(`     ${x.tag}${x.role ? `[role=${x.role}]` : ''} "${x.text}" checked=${x.input ? x.input.checked : '-'} aria-checked=${x.ariaChecked} markedCod=${x.markedCod} class="${x.className}"`); }
        if (m.cleanup) log(`   cleanup: ${m.cleanup.status} - ${m.cleanup.note}`);
        log(`   evidence: test-results/run-${r.j.id}/user-u0001/ (${(m.screenshots || []).map((x) => x.file).join(', ')})`);
        results.push({ name: 'COD order + cancel', users: 1, outcome: `COD ${m.verdict || st.status}`, note: `order=${m.order ? m.order.id : '-'} final status=${m.orderStatus || '-'}`, id: r.j.id });
        fs.writeFileSync('reports/ui/live-cod-evidence.json', JSON.stringify(m, null, 2));
      }
    }
  }
}

await p.goto(base); await p.click('.tabs button:has-text("Reports")').catch(() => {}); await p.waitForTimeout(2000); await p.screenshot({ path: 'reports/ui/live-history.png' }).catch(() => {});
console.log('\nSUMMARY'); for (const r of results) console.log(`  ${r.outcome.padEnd(28)} ${r.name} (${r.users} users)${r.id ? `  [${r.id}]` : ''}\n      ${r.note}`);
console.log(`dashboard page errors: ${errs.length ? errs.slice(0, 3).join(' | ') : 'none'}`);
fs.writeFileSync('reports/ui/live-all-result.json', JSON.stringify(results, null, 2));
log('leaving the window open for 20 seconds...'); await p.waitForTimeout(20000);
await browser.close(); await made.orch.shutdown(); server.close(); process.exit(0);
