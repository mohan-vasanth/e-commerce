import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startOffsets, SCENARIOS } from '../server/scenarios.js';
import { validateRequest } from '../server/validate.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';

describe('test modes: user-count validation and threshold steps', () => {
  const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: 'staging.shop.test', JWT_SECRET: 'x'.repeat(20) });
  const req = (scenario, users) => ({ journey: 'shopping', targetUrl: 'https://staging.shop.test', scenario, users, mode: 'headless', rampUpMinutes: 1, durationMinutes: 1, timeoutSeconds: 30, authorized: true, shop: { depth: 'browse', productLinkSelector: 'a.p' }, ...(users > 100 ? { confirmText: `START ${users}` } : {}) });
  it('Smoke needs exactly 3 users', () => { expect(validateRequest(req('smoke', 3), cfg).ok).toBe(true); for (const n of [1, 2, 4, 10]) expect(validateRequest(req('smoke', n), cfg).ok, `smoke ${n}`).toBe(false); });
  it('Low needs 10-100 users', () => { for (const n of [10, 50, 100]) expect(validateRequest(req('low', n), cfg).ok).toBe(true); for (const n of [3, 9, 101]) expect(validateRequest(req('low', n), cfg).ok, `low ${n}`).toBe(false); });
  it('Threshold takes a maximum of up to 1000 users and rejects absurd values', () => { for (const n of [20, 500, 1000]) expect(validateRequest(req('threshold', n), cfg).ok).toBe(true); for (const n of [2, 1001]) expect(validateRequest(req('threshold', n), cfg).ok).toBe(false); expect(SCENARIOS.threshold).toBeTruthy(); });
  it('Threshold releases users in equal steps', () => {
    const o = startOffsets('threshold', 25, 6000, { stepSize: 10 });
    expect(o.filter((x) => x === 0).length).toBe(10); expect(o.filter((x) => x === 2000).length).toBe(10); expect(o.filter((x) => x === 4000).length).toBe(5);
  });
});

describe.skipIf(!browserInstalled())('threshold engine with real browsers', () => {
  let shopBad, shopGood, agent, orch; const H = { 'x-requested-with': 'loadtest-admin' };
  const wait = async (id) => { for (let i = 0; i < 200; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const body = (url, o = {}) => ({ journey: 'shopping', scenario: 'threshold', targetUrl: url, users: 6, mode: 'headless', rampUpMinutes: 0.5, durationMinutes: 0.3, timeoutSeconds: 15, authorized: true, shop: { ...SHOP_CFG, depth: 'cart' }, thresholdLimits: { stepSize: 2, minResults: 4 }, ...o });
  beforeAll(async () => {
    shopBad = await startFixtureShop({ delayMs: 100, failAfterProductRequests: 5 }); shopGood = await startFixtureShop({ delayMs: 100 });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' }));
    orch = made.orch; agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await shopBad?.close(); await shopGood?.close(); });

  it('stops adding users when the site starts failing, ends the test, and reports the last stable level', async () => {
    const r = await agent.post('/api/loadtests').set(H).send(body(shopBad.url, { users: 4 })).expect(202);
    const st = await wait(r.body.id);
    expect(st.status).toBe('completed');                       // a capacity finding, not a user stop
    expect(st.threshold.hit).toBe(true); expect(st.threshold.reason).toMatch(/failed/);
    expect(st.threshold.launchedUsers).toBeLessThan(4);        // later steps never launched
    expect(st.threshold.stableUsers).toBeLessThan(st.threshold.launchedUsers);
    expect(st.threshold.summary).toMatch(/handled about|already reached/);
    expect(st.result).toBe('FAIL');
    const rep = (await agent.get(`/api/loadtests/${r.body.id}/report?format=json`).expect(200)).body;
    expect(rep.threshold.hit).toBe(true);
    expect((await agent.get(`/api/loadtests/${r.body.id}/report?format=html`)).text).toContain('Capacity (Threshold test)');
  }, 240000);

  it('completes all steps and says so when no limit is crossed', async () => {
    const r = await agent.post('/api/loadtests').set(H).send(body(shopGood.url, { users: 4, rampUpMinutes: 0.15, durationMinutes: 0.2, thresholdLimits: { stepSize: 2, minResults: 4, failurePct: 50 } })).expect(202);
    const st = await wait(r.body.id);
    expect(st.status).toBe('completed'); expect(st.threshold.hit, st.threshold.reason).toBe(false); expect(st.threshold.summary).toMatch(/No limit found up to 4 users/);
    expect(st.counts.started).toBe(4);
  }, 240000);
});
