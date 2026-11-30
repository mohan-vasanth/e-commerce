// CLI for the same Discovery the dashboard uses. Writes reports/<id>-discovery.json.
// Usage: node scripts/discover-site.mjs <baseUrl> [--cart] [--checkout] [--mutations] [--headed] [--categories=N] [--products=N]
import fs from 'node:fs';
import { loadConfig } from '../server/config.js';
import { Orchestrator } from '../server/orchestrator.js';
import { Discovery } from '../server/discovery.js';
import { validateDiscovery } from '../server/validate.js';
import { openDb } from '../server/db.js';

const args = process.argv.slice(2), base = args.find((a) => !a.startsWith('--'));
if (!base) { console.error('Usage: node scripts/discover-site.mjs <baseUrl> [--cart] [--checkout] [--mutations] [--headed]'); process.exit(2); }
const flag = (n) => args.includes(`--${n}`), val = (n, d) => Number((args.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1] || d);
const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: new URL(base).hostname, DB_FILE: ':memory:' });
const db = openDb(':memory:'), orch = new Orchestrator(cfg, db), disc = new Discovery(orch, db);
const v = validateDiscovery({ targetUrl: base, authorized: true, inspectCart: flag('cart') || flag('checkout') || flag('mutations'), inspectCheckout: flag('checkout'), cartMutations: flag('mutations'), headed: flag('headed'), maxCategories: val('categories', 12), maxProducts: val('products', 6), pageDelayMs: 800 }, cfg);
if (!v.ok) { console.error(v.errors); process.exit(1); }
const { id } = await disc.start(v.data);
console.log(`Discovery ${id} started (cart=${v.data.inspectCart} checkout=${v.data.inspectCheckout})`);
let seen = '';
for (;;) {
  await new Promise((r) => setTimeout(r, 2000));
  const s = disc.status(id);
  const line = (s.progress || []).map((p) => `${p.section}:${p.status}`).join(' ');
  if (line !== seen) { console.log(line); seen = line; }
  if (s.status !== 'running') {
    fs.mkdirSync('reports', { recursive: true }); fs.writeFileSync(`reports/${id}-discovery.json`, JSON.stringify(s.report, null, 2));
    const r = s.report;
    console.log(`\nstatus=${s.status}${s.error ? ' error=' + s.error : ''} pages=${r?.pagesVisited}`);
    for (const x of r.sections) console.log(`  [${x.status}] ${x.name}${x.reason ? ' - ' + x.reason : ''}`);
    console.log('categories:', r.categories.map((c) => `${c.name}(${c.error ? 'ERR' : c.products})`).join(', '));
    console.log('products discovered:', r.products.length, '| opened:', r.products.filter((p) => p.detail).length);
    console.log('auth:', JSON.stringify({ guest: r.auth.guestCartAvailable, signIn: r.auth.signInRequired, method: r.auth.method, turnstile: r.auth.turnstile, challenge: r.auth.cloudflareChallenge }));
    console.log('selectors:'); for (const [k, x] of Object.entries(r.selectors)) console.log(`  ${k}: ${x.selector ?? JSON.stringify(x.value).slice(0, 80)}  [${x.strategy}/${x.stability}${x.matches ? ', ' + x.matches + ' match(es)' : ''}]`);
    console.log('not inspected:', r.uninspected.map((u) => `${u.section} (${u.reason.slice(0, 70)})`).join(' | '));
    console.log(`reports/${id}-discovery.json written`);
    break;
  }
}
await orch.shutdown(); process.exit(0);
