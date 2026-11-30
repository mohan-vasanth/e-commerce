// Live control room backend: real Playwright browsers run the COD journey on the local harness shop while the live endpoints are polled.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
describe.skipIf(!browserInstalled())('live control room endpoints (real browsers)', () => {
  let A, orch, made, shop;
  beforeAll(async () => {
    made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-livectl', EVIDENCE_DIR: './data/test-evidence' }));
    orch = made.orch; A = request.agent(made.app); await A.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
    shop = await startCodShop({ delayMs: 400, mode: 'asure,brokenAsset' });
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await shop?.close(); });

  it('streams the 15-step journey, per-user requests (no query strings/secrets), a labelled screenshot, and keeps requests after the run', async () => {
    expect((await request(made.app).get('/api/loadtests/x/requests')).status).toBe(401);                    // admin only
    const sid = shop.sessionFor('tester@t.test');
    const res = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'custom', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off',
      accounts: [{ username: 'tester@t.test', storageState: { cookies: [{ name: 'sid', value: sid, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } }], cod: { navLabel: 'Electrical', stagingApproved: true } });
    expect(res.status, JSON.stringify(res.body)).toBe(202); const id = res.body.id;
    const seenRunning = new Set(), urls = new Set(); let snap = null, live = null, journeyLen = 0, reqsDuring = 0, status = '';
    for (let i = 0; i < 160 && !['completed', 'failed', 'stopped'].includes(status); i++) {
      await new Promise((r) => setTimeout(r, 500));
      status = (await A.get(`/api/loadtests/${id}/status`)).body.status;
      const s = (await A.get(`/api/loadtests/${id}/sessions`)).body.sessions?.[0];
      if (s && s.cod && s.cod.journey) { journeyLen = s.cod.journey.length; const r = s.cod.journey.find((x) => x.status === 'RUNNING'); if (r) seenRunning.add(r.label); if (s.url) urls.add(s.url); expect(s.lastActivity).toBeGreaterThan(0); live = s; }
      if (!snap && s && s.url && status === 'running') { const r = await A.get(`/api/loadtests/${id}/snapshot/u0001`).buffer(true).parse((rs, cb) => { const c = []; rs.on('data', (d) => c.push(d)); rs.on('end', () => cb(null, Buffer.concat(c))); }); if (r.status === 200) snap = r; }
      const rq = await A.get(`/api/loadtests/${id}/requests`); if (rq.status === 200) reqsDuring = Math.max(reqsDuring, rq.body.total);
    }
    expect(status).toBe('completed'); expect(journeyLen).toBe(15); expect(seenRunning.size).toBeGreaterThanOrEqual(8); expect(urls.size).toBeGreaterThanOrEqual(4);
    expect(snap, 'a live screenshot was served while the browser was open').not.toBeNull(); expect(snap.headers['content-type']).toContain('image/jpeg'); expect(Number(snap.headers['x-captured-at'])).toBeGreaterThan(Date.now() - 120000); expect(snap.body.length).toBeGreaterThan(1500);
    expect(reqsDuring).toBeGreaterThan(10);
    const all = (await A.get(`/api/loadtests/${id}/requests?limit=500`)).body;                                // still available after the run
    expect(all.requests.length).toBeGreaterThan(10); expect(all.requests.every((r) => !String(r.path).includes('?') && r.user === 'u0001')).toBe(true);
    expect(JSON.stringify(all)).not.toContain(sid);                                                          // no cookie / session value ever exposed
    expect(all.requests.some((r) => r.method === 'POST' && /orders/.test(r.path) && r.status === 200)).toBe(true);
    const bad = (await A.get(`/api/loadtests/${id}/requests?failed=1`)).body; expect(bad.requests.length).toBeGreaterThan(0); expect(bad.requests.every((r) => !r.ok && r.status === 404)).toBe(true);   // real 404s from the broken image
    expect((await A.get(`/api/loadtests/${id}/requests?status=404`)).body.requests.every((r) => r.status === 404)).toBe(true);
    expect((await A.get(`/api/loadtests/${id}/requests?user=nobody`)).body.requests).toEqual([]);
    expect((await A.get(`/api/loadtests/${id}/requests?q=orders`)).body.requests.every((r) => /orders/.test(r.path))).toBe(true);
    const st = (await A.get(`/api/loadtests/${id}/status`)).body; expect(st.procs).toBeTruthy(); expect(st.workers[0].state).toBeTruthy();
    expect(live.cod.journey.filter((x) => x.status === 'PASS').length).toBe(15); expect(live.cod.journeyDone).toBe('COMPLETED');
    expect((await A.get(`/api/loadtests/${id}/snapshot/u0001`)).status).toBe(404);                          // no screenshots once the run is over
  }, 240000);
});
