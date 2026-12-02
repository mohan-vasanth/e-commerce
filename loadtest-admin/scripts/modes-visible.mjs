// Visible-browser check of EVERY test mode against the local TEST-HARNESS shop (never a real site).
// Quick test modes are driven through the UI; Advanced scenarios are started with the same payload the wizard sends.
// A mode that needs more browsers than this machine can safely host must be REFUSED with a clear message (that is reported, not hidden).
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { computeCapacity } from '../worker/capacity.js';
import { startOffsets } from '../server/scenarios.js';
import { startFixtureShop, SHOP_CFG } from '../test/fixture-shop.js';
import { startCodShop } from '../test/fixture-cod-shop.js';

const R = []; const rec = (mode, outcome, note = '') => { R.push({ mode, outcome, note }); console.log(`${outcome.padEnd(22)} ${mode}${note ? '  -> ' + note : ''}`); };
const shop = await startFixtureShop({ delayMs: 250 });
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings-modes' }));   // orders only on the LOCAL test-harness shop
const server = await new Promise((r) => { const s = made.app.listen(3002, '127.0.0.1', () => r(s)); }); const base = 'http://localhost:3002';
const cap = computeCapacity('headless', 1.5); console.log(`this machine can safely host ${cap.max} shopping browsers right now (free memory ${cap.freeMb} MB)\n`);
const browser = await chromium.launch({ headless: false, slowMo: 150 });
const p = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
await p.goto(base); await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', 'pass-1234'); await p.click('button:has-text("Sign in")'); await p.waitForSelector('text=Test your website');

// ---------- Quick test modes through the UI ----------
async function quick(label, button, users) {
  if (process.env.ONLY && !label.includes(process.env.ONLY)) return;
  try {
    await p.goto(base); await p.waitForSelector('text=Test your website'); await p.fill('input[type=url]', shop.url); await p.click(`button:has-text("${button}")`);
    if (button !== 'Smoke test') await p.fill('input[type=number] >> nth=0', String(users)); await p.locator('label:has-text("explicit permission") input').first().check();
    await p.click('button:has-text("Start Load Testing")'); await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
    await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=Ready to start?');
    await p.waitForSelector('text=All checks passed, text=/needs|cannot|not enough|capacity|Insufficient/i', { timeout: 30000 }).catch(() => {});
    const ok = await p.locator('text=All checks passed').count();
    if (!ok) { const msg = (await p.locator('.card:has-text("Ready to start?")').innerText()).replace(/\s+/g, ' ').slice(0, 260); await p.screenshot({ path: `reports/ui/mode-${label}-refused.png` }); return rec(`Quick: ${label} (${users} users)`, 'REFUSED (safe)', msg); }
    await p.click('button:has-text("Start test")'); await p.waitForSelector('text=Test running', { timeout: 60000 }); await p.waitForTimeout(8000); await p.screenshot({ path: `reports/ui/mode-${label}-running.png` });
    const active = await p.evaluate(() => [...document.querySelectorAll('.metric')].find((m) => /Active users/.test(m.innerText))?.querySelector('strong')?.innerText);
    await p.waitForSelector('text=Download report (HTML)', { timeout: 420000 }); await p.screenshot({ path: `reports/ui/mode-${label}-done.png` });
    const head = (await p.locator('.card.hero, .card:has-text("Download report")').first().innerText()).replace(/\s+/g, ' ').slice(0, 140);
    rec(`Quick: ${label} (${users} users)`, 'RAN + REPORT', `active seen=${active}; ${head}`);
  } catch (e) { await p.screenshot({ path: `reports/ui/mode-${label}-error.png` }).catch(() => {}); rec(`Quick: ${label} (${users} users)`, 'ERROR', String(e.message).split('\n')[0].slice(0, 200)); }
}
await quick('smoke', 'Smoke test', 3);
await quick('low', 'Low load test', 10);
await quick('threshold', 'Threshold test', 10);

// ---------- Advanced scenarios: same payload as the wizard ----------
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const api = (m, u, b) => p.evaluate(async ({ m, u, b, H }) => { const r = await fetch(u, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; }, { m, u, b, H });
const wait = async (id) => { for (let i = 0; i < 360; i++) { const r = await api('GET', `/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.j.status)) return r.j; await new Promise((x) => setTimeout(x, 1000)); } return { status: 'timeout' }; };
const adv = async (name, scenario, users, extra = {}) => {
  if (process.env.ONLY) return;
  const body = { journey: 'shopping', scenario, targetUrl: shop.url, users, mode: 'headless', rampUpMinutes: 0.15, durationMinutes: 0.2, timeoutSeconds: 15, authorized: true, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' }, ...extra };
  const r = await api('POST', '/api/loadtests', body);
  if (r.s !== 202) return rec(`Advanced: ${name} (${users} users)`, [400, 409, 413, 422].includes(r.s) ? 'REFUSED (safe)' : 'ERROR', `HTTP ${r.s}: ${(r.j.issues || [r.j.error]).join(' | ').slice(0, 230)}`);
  const st = await wait(r.j.id); const c = st.counts || {};
  rec(`Advanced: ${name} (${users} users)`, st.status === 'completed' ? 'RAN + REPORT' : `ENDED ${st.status}`, `result=${st.result} journeys ok=${c.successful} failed=${c.failed} crashes=${c.crashes} timeouts=${c.timeouts}${st.threshold ? ` threshold.hit=${st.threshold.hit}` : ''}`);
};
await adv('Quick check (smoke)', 'smoke', 3);
await adv('Custom', 'custom', 3);
await adv('Steady load (stability)', 'stability', 3, { rampUpMinutes: 0.1, durationMinutes: 0.4 });
await adv('Light load (low)', 'low', 10);
await adv('Sudden surge (spike)', 'spike', 10);
await adv('Step-by-step growth (gradual)', 'gradual', 100);
await adv('Threshold (steps of 2, finds the limit)', 'threshold', Math.min(6, Math.max(4, cap.max)), { thresholdLimits: { stepSize: 2, minResults: 2 } });

// ---------- journeys other than browse ----------
for (const depth of ['cart', 'checkout']) await adv(`Journey: ${depth}`, 'smoke', 3, { shop: { ...SHOP_CFG, depth } });

// ---------- COD order + cancellation: allowed ONLY in Low and Threshold (local COD test-harness shop, visible windows) ----------
if (!process.env.ONLY || process.env.ONLY === 'cod') {
  const codShop = await startCodShop({ delayMs: 120, accounts: { 'u1@t.test': 'pw1' } });
  const codBody = (scenario) => ({ journey: 'cod', scenario, targetUrl: codShop.url, users: 1, mode: 'headed', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off', loginMode: 'password',
    accounts: [{ username: 'u1@t.test', password: 'pw1' }], cod: { navLabel: 'Electrical', stagingApproved: true } });
  for (const scenario of ['low', 'threshold']) {
    const r = await api('POST', '/api/loadtests', codBody(scenario));
    if (r.s !== 202) { rec(`COD: ${scenario} (1 user)`, 'ERROR', `HTTP ${r.s}: ${(r.j.issues || [r.j.error]).join(' | ').slice(0, 230)}`); continue; }
    const st = await wait(r.j.id); const ev = (await api('GET', `/api/loadtests/${r.j.id}/evidence`)).j.users || []; const m = ev[0] || {};
    rec(`COD: ${scenario} (1 user)`, m.verdict === 'PASS' ? 'ORDER PLACED + CANCELLED' : `COD ${m.verdict || st.status}`, `order=${m.order ? m.order.id : '-'} final status=${m.orderStatus || '-'} screenshots=${(m.screenshots || []).length} (local test shop only)`);
  }
  for (const scenario of ['smoke', 'custom', 'gradual', 'spike', 'stability', 'penetration']) {
    const r = await api('POST', '/api/loadtests', codBody(scenario));
    rec(`COD: ${scenario}`, r.s === 400 && JSON.stringify(r.j).includes('only in Low and Threshold') ? 'COD REFUSED (correct)' : `UNEXPECTED HTTP ${r.s}`, (r.j.issues || [r.j.error]).join(' | ').slice(0, 120));
  }
  console.log(`COD test shop: orders placed ${codShop.log.orders.length}, cancelled ${codShop.log.cancels.length}, non-COD payments ${codShop.log.nonCod}`);
  await codShop.close();
}

// ---------- the ramp shapes the scheduler produces (pure scheduling, no browsers) ----------
const shape = (sc, n) => { const o = startOffsets(sc, n, 60000, { stepSize: 10 }); return { first: o[0], last: o[n - 1], distinctStarts: new Set(o).size }; };
for (const [sc, n] of [['smoke', 3], ['low', 20], ['gradual', 100], ['spike', 50], ['threshold', 30], ['stability', 20], ['custom', 10]]) console.log(`ramp shape ${sc.padEnd(9)} ${n} users:`, JSON.stringify(shape(sc, n)));

// ---------- history shows everything that ran ----------
await p.goto(base); await p.waitForSelector('text=Test your website'); await p.click('.tabs button:has-text("Reports")'); const back = p.locator('button:has-text("Back to all tests")'); if (await back.count()) await back.click();
await p.waitForSelector('h2:has-text("Past tests") >> visible=true'); await p.waitForTimeout(800); await p.screenshot({ path: 'reports/ui/mode-history.png' });
const rows = await p.locator('table >> visible=true >> tbody tr').count(); console.log(`\nReports history rows: ${rows}`);
console.log(`dashboard page errors: ${errs.length ? errs.slice(0, 3).join(' | ') : 'none'}`);
console.log('\nSUMMARY'); for (const r of R) console.log(`  ${r.outcome.padEnd(22)} ${r.mode}`);
fs.writeFileSync('reports/ui/modes-result.json', JSON.stringify({ capacity: cap, results: R, historyRows: rows }, null, 2));
await p.waitForTimeout(1500); await browser.close(); await made.orch.shutdown(); server.close(); await shop.close(); process.exit(0);
