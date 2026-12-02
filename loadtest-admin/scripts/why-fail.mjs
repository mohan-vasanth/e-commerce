// Runs one small shopping test against the local harness shop and prints the verdict checks, to see exactly why a run is graded FAIL.
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startFixtureShop, SHOP_CFG } from '../test/fixture-shop.js';
const shop = await startFixtureShop({ delayMs: 250 });
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' }));
const server = await new Promise((r) => { const s = made.app.listen(0, '127.0.0.1', () => r(s)); }); const base = `http://127.0.0.1:${server.address().port}`;
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const ck = (await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'a', password: 'p' }) })).headers.get('set-cookie').split(';')[0];
const api = async (m, u, b) => (await fetch(base + u, { method: m, headers: { ...H, cookie: ck }, body: b ? JSON.stringify(b) : undefined })).json();
const r = await api('POST', '/api/loadtests', { journey: 'shopping', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.15, durationMinutes: 0.2, timeoutSeconds: 15, authorized: true, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' } });
for (;;) { await new Promise((x) => setTimeout(x, 2000)); const s = await api('GET', `/api/loadtests/${r.id}/status`); if (['completed', 'failed', 'stopped'].includes(s.status)) break; }
const rep = await api('GET', `/api/loadtests/${r.id}/report?format=json`);
console.log('result:', rep.result, '| reasons:', JSON.stringify(rep.resultReasons)); for (const c of rep.checks || []) console.log('  ', JSON.stringify(c).slice(0, 260));
await made.orch.shutdown(); server.close(); await shop.close(); process.exit(0);
