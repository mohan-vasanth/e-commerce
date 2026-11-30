// Runs the screenshot-evidence journey against an authorized staging site through the same API the Quick screen uses (3 users).
// Without test accounts a site that rejects guests will FAIL at Add to cart: that failure evidence is the expected, honest result.
// Usage: node scripts/staging-evidence-check.mjs https://pp.asuremart.com [accounts.csv]
import fs from 'node:fs';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';

const target = process.argv[2], csv = process.argv[3]; if (!target) { console.error('Usage: node scripts/staging-evidence-check.mjs <url> [accounts.csv]'); process.exit(2); }
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: new URL(target).hostname, DB_FILE: ':memory:', EVIDENCE_DIR: './data/staging-evidence' }));
const server = await new Promise((r) => { const s = made.app.listen(0, '127.0.0.1', () => r(s)); }); const base = `http://127.0.0.1:${server.address().port}`;
const cookie = (await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'a', password: 'p' }) })).headers.get('set-cookie').split(';')[0];
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { ...H, cookie }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const accounts = csv ? fs.readFileSync(csv, 'utf8').split(/\r?\n/).slice(1).filter(Boolean).map((l) => { const i = l.indexOf(','); return { username: l.slice(0, i).trim(), password: l.slice(i + 1).trim() }; }) : [];
const body = { journey: 'evidence', scenario: 'smoke', targetUrl: target, users: 3, mode: 'headless', rampUpMinutes: 0.4, durationMinutes: 0.2, timeoutSeconds: 45, authorized: true, recording: 'off', accounts,
  evidence: { navLabel: 'Electrical', requireLogin: accounts.length > 0 }, ...(accounts.length ? { loginMode: 'otp', loginPath: '/account/sign-in', usernameSelector: 'input[name="email"]', submitSelector: 'button[type="submit"]', authenticatedPath: '/cart', signedOutSelector: 'main a[href*="sign-in" i]' } : {}) };
const st = await api('POST', '/api/loadtests', body); if (st.status !== 202) { console.error('refused', JSON.stringify(st.body)); process.exit(1); }
const id = st.body.id; console.log('test', id, accounts.length ? `(with ${accounts.length} test accounts)` : '(guests: no test accounts)');
let fin; for (;;) { await new Promise((r) => setTimeout(r, 3000)); fin = (await api('GET', `/api/loadtests/${id}/status`)).body; if (['completed', 'failed', 'stopped'].includes(fin.status)) break; }
const ev = (await api('GET', `/api/loadtests/${id}/evidence`)).body.users;
console.log(`RESULT ${fin.result} | verdicts: ${ev.map((m) => `${m.sessionId}=${m.verdict}`).join(' ')}`);
for (const m of ev) {
  console.log(`\n== ${m.sessionId} (${m.verdict}) product: ${m.product ? m.product.name + ' [' + m.product.id + ']' : '-'}`);
  for (const s of m.steps) console.log(`   ${s.status.padEnd(10)} ${s.label}${s.api ? `  ${s.api.method} ${s.api.url.replace(/^https?:\/\/[^/]+/, '')} -> HTTP ${s.api.status} ${s.api.ms}ms` : ''}${s.error ? '  | ' + s.error : s.details ? '  | ' + s.details : ''}`);
  console.log('   screenshots:', m.screenshots.map((x) => x.name).join(', '));
  if (m.cleanup) console.log('   cleanup:', m.cleanup.status, '-', m.cleanup.note);
}
const rep = (await api('GET', `/api/loadtests/${id}/report?format=json`)).body;
fs.mkdirSync('reports', { recursive: true }); fs.writeFileSync(`reports/${id}-evidence.json`, JSON.stringify(rep, null, 2));
console.log(`\nevidence images: data/staging-evidence/${id}/<user>/ | report reports/${id}-evidence.json`);
await made.orch.shutdown(); server.close(); process.exit(0);
