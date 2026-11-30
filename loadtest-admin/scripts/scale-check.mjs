// Gradual scale validation of the TOOL against a local test-harness site (not a load test of any real site).
// Usage: node scripts/scale-check.mjs 3 10 50 100
import { loadConfig } from '../server/config.js';
import { Orchestrator } from '../server/orchestrator.js';
import { openDb } from '../server/db.js';
import { startFixtureSite } from '../test/fixture-site.js';

const steps = process.argv.slice(2).map(Number);
const max = Math.max(...steps);
const users = Object.fromEntries(Array.from({ length: max }, (_, i) => [`u${i}@t.test`, `p${i}`]));
const accounts = Array.from({ length: max }, (_, i) => ({ username: `u${i}@t.test`, password: `p${i}` }));
const site = await startFixtureSite({ users, delayMs: 50 });
const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' });
const orch = new Orchestrator(cfg, openDb(':memory:'));
for (const n of steps) {
  const pf = await orch.preflight({ targetUrl: site.url, users: n, mode: process.env.MODE || 'headless' });
  console.log(`\n== ${n} sessions: capacity ${pf.totalCapacity}, ok=${pf.ok} ${pf.issues.join('; ')}`);
  if (!pf.ok) continue;
  const { id } = await orch.start({ targetUrl: site.url, users: n, mode: process.env.MODE || 'headless', rampUpMinutes: 0.25, durationMinutes: 0.25, timeoutSeconds: 30,
    accounts: accounts.slice(0, n), successSelector: 'a[href="/logout"]', authenticatedPath: '/account' });
  let peakCpu = 0, peakMem = 0, peakActive = 0;
  while (orch.active) { await new Promise((r) => setTimeout(r, 1000)); const s = orch.status(id); if (s) { peakActive = Math.max(peakActive, s.counts.active); (s.workers || []).forEach((w) => { peakCpu = Math.max(peakCpu, w.cpuPct || 0); peakMem = Math.max(peakMem, w.memPct || 0); }); } }
  const s = orch.status(id);
  console.log(`status=${s.status} result=${s.result} ok=${s.counts.successful} failed=${s.counts.failed} crashes=${s.counts.crashes} timeouts=${s.counts.timeouts} peakActive=${peakActive} pageLoadAvg=${s.pageLoad.avg}ms loginAvg=${s.login.avg}ms loginP95=${s.login.p95}ms peakCPU=${peakCpu}% peakMem=${peakMem}%`);
  if (s.counts.failed || s.counts.crashes) { console.log('STOP: failures at this step; not scaling further'); console.log(s.errorSummary); break; }
}
await orch.shutdown(); await site.close(); process.exit(0);
