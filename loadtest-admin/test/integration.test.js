// Integration tests drive REAL Chromium browsers through the REAL worker agent against a local TEST HARNESS site.
// They validate the tool's plumbing (they are not load-test results for any real site).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureSite } from './fixture-site.js';
import { spawn } from 'node:child_process';

const haveChromium = browserInstalled();
const N = 3;
const users = Object.fromEntries(Array.from({ length: N }, (_, i) => [`user${i}@t.test`, `pw${i}`]));
const accounts = Array.from({ length: N }, (_, i) => ({ username: `user${i}@t.test`, password: `pw${i}` }));

describe.skipIf(!haveChromium)('admin API + real browser workers', () => {
  let site, agent, app, orch, H = { 'x-requested-with': 'loadtest-admin' };
  const body = (o = {}) => ({ targetUrl: site.url, users: N, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.1, timeoutSeconds: 15, authorized: true, accounts, successSelector: 'a[href="/logout"]', authenticatedPath: '/account', ...o });

  beforeAll(async () => {
    site = await startFixtureSite({ users });
    const cfg = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' });
    ({ app, orch } = createApp(cfg));
    agent = request.agent(app);
    await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await site?.close(); });

  const waitDone = async (id) => { for (let i = 0; i < 120; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((r) => setTimeout(r, 1000)); } throw new Error('timeout waiting for run'); };

  it('rejects unauthenticated, CSRF-less and unapproved-target requests', async () => {
    await request(app).get('/api/loadtests').expect(401);
    await agent.post('/api/loadtests').send(body()).expect(403);
    const r = await agent.post('/api/loadtests').set(H).send(body({ targetUrl: 'https://example.org' })).expect(400);
    expect(JSON.stringify(r.body)).toMatch(/approved/);
  });

  it('runs 3 real browser sessions end to end, verifies authentication, and builds reports + history', async () => {
    const pf = await agent.post('/api/loadtests/preflight').set(H).send(body()).expect(200);
    expect(pf.body.ok).toBe(true);
    const start = await agent.post('/api/loadtests').set(H).send(body()).expect(202);
    // a second start while running must be refused
    await agent.post('/api/loadtests').set(H).send(body()).expect(409);
    const st = await waitDone(start.body.id);
    expect(st.status).toBe('completed');
    expect(st.counts.successful).toBe(N); expect(st.counts.failed).toBe(0); expect(st.counts.crashes).toBe(0);
    expect(st.login.n).toBe(N); expect(st.pageLoad.n).toBeGreaterThanOrEqual(N);
    const hist = await agent.get('/api/loadtests').expect(200);
    expect(hist.body.runs[0].successful).toBe(N);
    const rep = await agent.get(`/api/loadtests/${start.body.id}/report?format=json`).expect(200);
    expect(rep.body.testId).toBe(start.body.id);
    expect(JSON.stringify(rep.body)).not.toMatch(/pw0|pw1|pw2/); // credentials never in reports
    const html = await agent.get(`/api/loadtests/${start.body.id}/report?format=html`).expect(200);
    expect(html.text).toContain('Low Load Test Report');
  }, 120000);

  it('counts wrong passwords as authentication failures (a 200 page is not a login)', async () => {
    const bad = accounts.map((a, i) => (i === 0 ? { ...a, password: 'WRONG' } : a));
    const start = await agent.post('/api/loadtests').set(H).send(body({ accounts: bad })).expect(202);
    const st = await waitDone(start.body.id);
    expect(st.counts.successful).toBe(N - 1); expect(st.counts.authFailures).toBe(1);
    expect(st.result).toBe('FAIL');
    expect(JSON.stringify(st)).not.toContain('WRONG');
  }, 120000);

  it('stop terminates browsers, saves partial results and frees the lock', async () => {
    const start = await agent.post('/api/loadtests').set(H).send(body({ durationMinutes: 3 })).expect(202);
    await new Promise((r) => setTimeout(r, 8000));
    await agent.post(`/api/loadtests/${start.body.id}/stop`).set(H).expect(200);
    const st = await waitDone(start.body.id);
    expect(st.status).toBe('stopped'); expect(st.result).toBe('INCONCLUSIVE');
    const again = await agent.post('/api/loadtests').set(H).send(body()).expect(202); // lock released
    await agent.post(`/api/loadtests/${again.body.id}/stop`).set(H).expect(200);
    await waitDone(again.body.id);
  }, 120000);


  it('distributed mode dispatches to a separate remote worker process (token-authenticated) and rejects bad tokens', async () => {
    const port = 4177, token = 'remote-token-xyz';
    const proc = spawn(process.execPath, ['worker/agent.js'], { env: { ...process.env, WORKER_TOKEN: token, WORKER_PORT: String(port) }, stdio: 'ignore' });
    try {
      for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'x-worker-token': token } })).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
      expect((await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'x-worker-token': 'wrong' } })).status).toBe(401);
      const cfgD = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', WORKER_URLS: `http://127.0.0.1:${port}`, WORKER_TOKEN: token });
      const { orch: o3 } = createApp(cfgD);
      const { id } = await o3.start({ ...body(), mode: 'distributed' });
      while (o3.active) await new Promise((r) => setTimeout(r, 1000));
      const st = o3.status(id);
      expect(st.status).toBe('completed'); expect(st.counts.successful).toBe(N); expect(st.workers[0].kind).toBe('remote');
    } finally { proc.kill(); }
  }, 120000);


  it('passwordless e-mail-code sign-in (fixed staging test code) is verified against the protected page; a wrong code fails', async () => {
    const otpBody = (accts) => body({ loginMode: 'otp', loginPath: '/otp', usernameSelector: 'input[name=email]', submitSelector: '#send', otpSelector: 'input[name=code]', otpSubmitSelector: '#verify', successSelector: 'a[href="/logout"]', authenticatedPath: '/account', signedOutSelector: 'input[name=email]', accounts: accts });
    // fixture users map email -> code; here the account "password" column carries the code
    const codes = accounts.map((a, i) => ({ username: a.username, password: a.password }));
    const good = await agent.post('/api/loadtests').set(H).send(otpBody(codes)).expect(202);
    const st = await waitDone(good.body.id);
    expect(st.counts.successful).toBe(N); expect(st.counts.failed).toBe(0);
    const bad = await agent.post('/api/loadtests').set(H).send(otpBody(codes.map((a, i) => (i === 0 ? { ...a, password: '000000' } : a)))).expect(202);
    const st2 = await waitDone(bad.body.id);
    expect(st2.counts.successful).toBe(N - 1); expect(st2.counts.failed).toBe(1);
    expect(JSON.stringify(st2)).not.toContain('000000');
  }, 150000);

  it('refuses runs beyond worker capacity', async () => {
    const cfg2 = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', WORKER_MAX_SESSIONS: '1' });
    const { orch: o2 } = createApp(cfg2);
    const pf = await o2.preflight({ targetUrl: site.url, users: 3, mode: 'headless' });
    await o2.shutdown();
    expect(pf.ok).toBe(false); expect(pf.issues.join()).toMatch(/capacity/i);
  }, 60000);
});
