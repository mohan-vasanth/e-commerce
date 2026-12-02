// Visible walk-through of the whole Quick Test load-testing flow on an APPROVED website:
//   website -> automatic analysis -> approve -> safety checks -> start -> live monitor (video) -> results -> report.
// Browse-only Smoke test (3 users): no sign-in, no cart, no orders. Uses its own dashboard copy on port 3002 with throwaway
// credentials and an in-memory database; it never touches the dashboard on port 3001.
//   node scripts/flow-visible.mjs https://pp.asuremart.com
import crypto from 'node:crypto';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';

const target = process.argv[2];
if (!/^https?:\/\//.test(target || '')) { console.error('Usage: node scripts/flow-visible.mjs <approved-site-url>'); process.exit(2); }
const host = new URL(target).hostname, pass = crypto.randomBytes(12).toString('hex'), PORT = Number(process.env.FLOW_PORT || 3002);
const made = createApp(loadConfig({ JWT_SECRET: crypto.randomBytes(24).toString('hex'), ADMIN_USER: 'flow', ADMIN_PASSWORD: pass, ALLOWED_TARGET_HOSTS: host, DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings-flow' }));   // no ORDER_ALLOWED_HOSTS: orders impossible
const server = await new Promise((r) => { const s = made.app.listen(PORT, '127.0.0.1', () => r(s)); }); const base = `http://localhost:${PORT}`;
fs.mkdirSync('reports/ui', { recursive: true });
const t0 = Date.now(), log = (m) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);
const shot = async (p, n) => { await p.screenshot({ path: `reports/ui/flow-${n}.png` }).catch(() => {}); log(`screenshot reports/ui/flow-${n}.png`); };
const browser = await chromium.launch({ headless: false, slowMo: 200 });
const p = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
let exitCode = 0;
try {
  log(`dashboard copy at ${base} (target ${target})`);
  await p.goto(base); await p.fill('input[autocomplete=username]', 'flow'); await p.fill('input[type=password]', pass); await p.click('button:has-text("Sign in")');
  await p.waitForSelector('text=Test your website'); log('1. signed in to the dashboard');
  await p.fill('input[type=url]', target); await p.click('button:has-text("Smoke test")');
  await p.locator('label:has-text("explicit permission") input').first().check(); await shot(p, '1-form');
  await p.click('button:has-text("Start Load Testing")'); log('2. analyzing the website (real browser, nothing is bought or submitted)...');
  await p.locator('text=Here is what was found').or(p.locator('text=could not be analyzed')).first().waitFor({ timeout: 240000 });
  await shot(p, '2-analysis');
  const found = (await p.locator('.tiles').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
  log(`   analysis: ${found || 'no results (see screenshot)'}`);
  const approve = p.locator('button:has-text("Approve and run the test")');
  if (!(await approve.count()) || await approve.isDisabled()) throw new Error('The analysis found nothing that can be tested (see reports/ui/flow-2-analysis.png)');
  await approve.click(); await p.waitForSelector('text=Ready to start?');
  await p.waitForSelector('text=All checks passed', { timeout: 45000 }).catch(() => {});
  await shot(p, '3-safety-checks');
  const dialog = (await p.locator('.dialog').innerText()).replace(/\s+/g, ' ');
  log(`3. safety checks: ${dialog.slice(dialog.indexOf('Safety checks'), dialog.indexOf('Safety checks') + 260)}`);
  if (!(await p.locator('text=All checks passed').count())) throw new Error('Safety checks did not pass, nothing was started (see reports/ui/flow-3-safety-checks.png)');
  await p.click('button:has-text("Start test")'); await p.waitForSelector('text=Test running', { timeout: 60000 }); log('4. test started: 3 real browsers are browsing the site');
  const watch = p.locator('button:has-text("Watch")').first();
  if (await watch.waitFor({ timeout: 60000 }).then(() => true, () => false)) { await watch.click(); log('   watching one user live'); await p.waitForTimeout(12000); await shot(p, '4-live'); }
  await p.waitForSelector('text=Download report (HTML)', { timeout: 900000 }); await p.waitForTimeout(1500); log('5. test finished');
  await shot(p, '5-results');
  const hero = (await p.locator('.card.hero, .card:has-text("Download report")').first().innerText()).replace(/\s+/g, ' ').slice(0, 300); log(`   ${hero}`);
  const runId = (hero.match(/T-\d{14}-[0-9a-f]{4}/) || [])[0];
  if (runId) {
    const rep = await p.evaluate(async (id) => (await fetch(`/api/loadtests/${id}/report?format=json`)).json(), runId);
    const s = rep.summary || {}, nd = rep.navigationDiagnostics || {};
    log(`   result=${rep.evaluation?.result || rep.result || '-'} journeys ok=${s.successful} failed=${s.failed} timeouts=${s.timeouts} crashes=${s.crashes} pageLoad avg=${s.pageLoad?.avg}ms p95=${s.pageLoad?.p95}ms max=${s.pageLoad?.max}ms`);
    log(`   page loads: ${nd.total ?? '-'} (failed ${nd.failed ?? '-'}${nd.failed ? `: ${JSON.stringify(nd.kinds)}` : ''})`);
    for (const pg of (nd.pages || []).slice(0, 6)) log(`     ${pg.path.padEnd(40).slice(0, 40)} loads=${pg.n} avg=${pg.avgMs}ms max=${pg.maxMs}ms status=${JSON.stringify(pg.statuses)}`);
    for (const c of (rep.evaluation?.checks || rep.checks || [])) log(`   check: ${c.name || c.label}: ${c.status || (c.pass ? 'PASS' : 'FAIL')}${c.detail ? ` (${c.detail})` : ''}`);
    fs.writeFileSync('reports/ui/flow-report.json', JSON.stringify(rep, null, 2)); log('   full report saved: reports/ui/flow-report.json');
  }
  await p.mouse.wheel(0, 900); await p.waitForTimeout(1200); await shot(p, '6-details');
} catch (e) { exitCode = 1; log(`STOPPED: ${String(e.message).split('\n')[0]}`); await shot(p, 'error'); }
log(`dashboard page errors: ${errs.length ? errs.slice(0, 3).join(' | ') : 'none'}`);
log('leaving the window open for 20 seconds...'); await p.waitForTimeout(20000);
await browser.close(); await made.orch.shutdown(); server.close(); process.exit(exitCode);
