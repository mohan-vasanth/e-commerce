// Runs a small real-browser shopping journey against an authorized staging site through the same orchestrator the dashboard uses,
// then writes the generated HTML/JSON reports to ./reports.
// Usage: node scripts/staging-smoke.mjs <baseUrl> [users=3] [depth=browse] [headed|headless]
import fs from 'node:fs';
import { loadConfig } from '../server/config.js';
import { Orchestrator } from '../server/orchestrator.js';
import { validateRequest } from '../server/validate.js';
import { openDb } from '../server/db.js';

const [base, usersArg = '3', depth = 'browse', mode = 'headed'] = process.argv.slice(2);
if (!base) { console.error('Usage: node scripts/staging-smoke.mjs <baseUrl> [users] [depth] [headed|headless]'); process.exit(2); }
const host = new URL(base).hostname;
const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: host, DB_FILE: ':memory:' });
const db = openDb(':memory:');
const orch = new Orchestrator(cfg, db);
const users = Number(usersArg);

// Selectors discovered on https://pp.asuremart.com with scripts/probe-shop.mjs + DevTools inspection
const shop = {
  depth, categorySelector: 'a[href*="/c/"]', productLinkSelector: 'a[href*="/p/"]', productDetailSelector: 'h1',
  quantitySelector: 'input[aria-label^="Quantity of"]', quantityMin: 1, quantityMax: 1, productsPerJourney: 1,
  addToCartSelector: 'button:visible:has-text("Add to cart")', cartPath: '/cart', cartItemSelector: '', emailDomain: 'example.test',
};
const v = validateRequest({ journey: 'shopping', scenario: users === 3 ? 'smoke' : 'custom', targetUrl: base, users, mode, rampUpMinutes: 0.3, durationMinutes: 0.5, timeoutSeconds: 45, authorized: true, shop }, cfg);
if (!v.ok) { console.error('Validation failed:', v.errors); process.exit(1); }

const { id } = await orch.start(v.data);
console.log(`Started ${id}: ${users} real ${mode} browser session(s), depth=${depth}`);
let last = '';
while (orch.active) {
  await new Promise((r) => setTimeout(r, 2000));
  const s = orch.status(id); if (!s) continue;
  const line = `active=${s.counts.active} journeysOk=${s.counts.successful} failed=${s.counts.failed} crashes=${s.counts.crashes} timeouts=${s.counts.timeouts}`;
  if (line !== last) { console.log(`[${s.elapsedS}s] ${line}`); last = line; }
}
const s = orch.status(id), row = db.prepare('SELECT report_json, report_html FROM test_runs WHERE id=?').get(id);
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync(`reports/${id}.json`, row.report_json); fs.writeFileSync(`reports/${id}.html`, row.report_html);
console.log(`\nstatus=${s.status} RESULT=${s.result}`);
console.log('steps:', Object.entries(s.steps).map(([k, x]) => `${k}: ok=${x.ok} fail=${x.fail} avg=${x.avg}ms p95=${x.p95}ms`).join(' | '));
console.log('errors:', JSON.stringify(s.errorSummary));
console.log(`reports/${id}.json and .html written`);
await orch.shutdown(); process.exit(0);
