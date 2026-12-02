// COD order + cancellation check against an authorized STAGING site, through the same API the dashboard uses.
//   node scripts/staging-cod-check.mjs https://staging.example.com                       -> READ-ONLY readiness check (no account: nothing is signed into, carted or ordered)
//   node scripts/staging-cod-check.mjs https://staging.example.com accounts.csv --approve [--users=1]
//   node scripts/staging-cod-check.mjs https://staging.example.com session-1.json --approve      (a saved session from scripts/save-session.mjs; the sign-in is verified first)
//        -> FULL COD test. Requires: approved test accounts (CSV email,password-or-test-code), --approve (approved staging + test products,
//           orders will be placed with Cash on Delivery and cancelled) and ORDER_ALLOWED_HOSTS=<host>. Multi-user stays locked until 1 user passes.
import fs from 'node:fs';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import path from 'node:path';
import { loadSession } from '../server/sessions.js';

const args = process.argv.slice(2), target = args.find((a) => /^https?:/.test(a)), csv = args.find((a) => /\.csv$/i.test(a)), approve = args.includes('--approve');
const users = Number((args.find((a) => a.startsWith('--users=')) || '--users=1').split('=')[1]);
if (!target) { console.error('Usage: node scripts/staging-cod-check.mjs <url> [accounts.csv --approve] [--users=N]'); process.exit(2); }
const host = new URL(target).hostname;
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: host, ORDER_ALLOWED_HOSTS: process.env.ORDER_ALLOWED_HOSTS || '', DB_FILE: process.env.DB_FILE || ':memory:' }));
const server = await new Promise((r) => { const s = made.app.listen(0, '127.0.0.1', () => r(s)); }); const base = `http://127.0.0.1:${server.address().port}`;
const cookie = (await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'a', password: 'p' }) })).headers.get('set-cookie').split(';')[0];
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { ...H, cookie }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const sessionArgs = args.filter((a) => /\.json$/i.test(a)), sessDir = path.resolve(process.env.SESSIONS_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'sessions'));
const sessionAccounts = sessionArgs.map((a) => { try { const s2 = loadSession(sessDir, path.basename(a)); return { username: path.basename(a, '.json'), storageState: s2.storageState }; } catch (e) { console.error(`Session file problem: ${e.message}`); process.exit(2); } });
const csvAccounts = csv ? fs.readFileSync(csv, 'utf8').split(/\r?\n/).filter(Boolean).filter((l) => !/^(email|username|user|login)\s*,/i.test(l)).map((l) => { const i = l.indexOf(','); return { username: l.slice(0, i).trim(), password: l.slice(i + 1).trim() }; }) : [];
const accounts = [...csvAccounts, ...sessionAccounts];
const body = { journey: 'cod', scenario: 'low', targetUrl: target, users, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 45, authorized: true, recording: 'off', accounts,
  cod: { navLabel: 'Electrical', stagingApproved: approve }, ...(csvAccounts.length ? { loginMode: 'otp', loginPath: '/account/sign-in', usernameSelector: 'input[name="email"]', submitSelector: 'button[type="submit"]', authenticatedPath: '/cart', signedOutSelector: 'main a[href*="sign-in" i]' } : {}) };
if (sessionAccounts.length) { const pf = await api('POST', '/api/loadtests/preflight', body); for (const x of pf.body.sessions || []) console.log(`${x.state === 'valid' ? 'PASS' : 'BLOCKED'}  sign-in check for "${x.account}" (${x.state}): ${x.reason}`); }
const st = await api('POST', '/api/loadtests', body);
if (st.status !== 202) { console.log(`REFUSED (HTTP ${st.status}): ${st.body.error || ''}`); for (const i of st.body.issues || []) console.log('  -', i); await made.orch.shutdown(); server.close(); process.exit(1); }
const id = st.body.id; console.log(`test ${id}: ${accounts.length ? 'FULL COD test' : 'READ-ONLY readiness check (no approved account)'}, ${users} user(s)`);
let fin; for (;;) { await new Promise((r) => setTimeout(r, 3000)); fin = (await api('GET', `/api/loadtests/${id}/status`)).body; if (['completed', 'failed', 'stopped'].includes(fin.status)) break; }
const ev = (await api('GET', `/api/loadtests/${id}/evidence`)).body.users || [];
console.log(`RESULT ${fin.result}`);
for (const m of ev) {
  console.log(`\n== ${m.sessionId} (${m.verdict}) mode=${m.mode} product: ${m.product ? `${m.product.name} [${m.product.id}] displayed ₹${m.product.priceInr} (listing ₹${m.product.listingPrice})` : '-'}${m.order ? ' order: ' + m.order.id : ''}`);
  for (const s of m.steps) console.log(`   ${s.status.padEnd(10)} ${s.label}${s.api ? `  ${s.api.method} ${s.api.url.replace(/^https?:\/\/[^/]+/, '')} -> HTTP ${s.api.status} ${s.api.ms}ms` : ''}${s.error ? ' | ' + s.error : s.reason ? ' | ' + String(s.reason).slice(0, 160) : s.details ? ' | ' + String(s.details).slice(0, 200) : ''}`);
  console.log('   screenshots:', m.screenshots.map((x) => x.file).join(', '));
  if (m.cleanup) console.log('   cleanup:', m.cleanup.status, '-', m.cleanup.note);
  if (m.blockedReason) console.log('   BLOCKED:', m.blockedReason);
}
console.log(`\nevidence: test-results/run-${id}/user-<id>/`);
await made.orch.shutdown(); server.close(); process.exit(0);
