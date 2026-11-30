// Gradual scale validation of the TOOL's shopping journey against the local TEST-HARNESS shop (not a load test of any real site).
// Usage: node scripts/scale-check-shop.mjs 3 6 10
import { loadConfig } from '../server/config.js';
import { Orchestrator } from '../server/orchestrator.js';
import { openDb } from '../server/db.js';
import { startFixtureShop, SHOP_CFG } from '../test/fixture-shop.js';

const steps = process.argv.slice(2).map(Number);
const shop = await startFixtureShop({ delayMs: 50 });
const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:' });
const orch = new Orchestrator(cfg, openDb(':memory:'));
for (const n of steps) {
  const d = { journey: 'shopping', scenario: 'custom', targetUrl: shop.url, users: n, mode: 'headless', rampUpMinutes: 0.25, durationMinutes: 0.25, timeoutSeconds: 30, accounts: [], sandboxConfirmed: true, shop: { ...SHOP_CFG, quantityMin: 1, quantityMax: 3, customer: {}, emailDomain: 'example.test', requireLogin: false, totalTolerancePct: 0 } };
  const pf = await orch.preflight(d);
  console.log(`\n== ${n} customers: safe capacity ${pf.totalCapacity}, ok=${pf.ok} ${pf.issues.join('; ')}`);
  if (!pf.ok) { console.log('Capacity gate refused this step (as designed). Stopping.'); break; }
  const before = shop.orders.length;
  const { id } = await orch.start(d);
  let peakCpu = 0, peakMem = 0, peakActive = 0;
  while (orch.active) { await new Promise((r) => setTimeout(r, 1000)); const s = orch.status(id); if (s) { peakActive = Math.max(peakActive, s.counts.active); (s.workers || []).forEach((w) => { peakCpu = Math.max(peakCpu, w.cpuPct || 0); peakMem = Math.max(peakMem, w.memPct || 0); }); } }
  const s = orch.status(id);
  console.log(`status=${s.status} result=${s.result} journeysOk=${s.counts.successful} failed=${s.counts.failed} crashes=${s.counts.crashes} timeouts=${s.counts.timeouts} orders=${shop.orders.length - before} (expected ${n}) duplicates=${shop.duplicates} peakActive=${peakActive} pageLoadP95=${s.pageLoad.p95}ms journeyP95=${s.login.p95}ms peakCPU=${peakCpu}% peakMem=${peakMem}%`);
  if (s.counts.failed || s.counts.crashes || shop.orders.length - before !== n) { console.log('STOP: problems at this step; not scaling further'); console.log(s.errorSummary); break; }
}
await orch.shutdown(); await shop.close(); process.exit(0);
