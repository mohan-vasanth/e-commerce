// COD journey against a harness that mirrors the REAL AsureMart flow (radio cards with UPI preselected, "Pay ₹N" -> "Place order · ₹N",
// /order/<id>/placed, order detail page with "Cancel order" + "Cancel this shipment or items", custom reason dropdown) and saved-session sign-in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const mkApp = async () => {
  const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-asure', EVIDENCE_DIR: './data/test-evidence' }));
  const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  return { made, agent };
};
const state = (sid) => ({ cookies: [{ name: 'sid', value: sid, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] });

describe.skipIf(!browserInstalled())('COD journey on the real AsureMart flow (saved session, real browsers)', () => {
  let A, orch; const shops = [];
  const wait = async (id) => { for (let i = 0; i < 240; i++) { const r = await A.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const go = async (mode, { sid } = {}) => {
    const shop = await startCodShop({ delayMs: 20, mode: `asure,${mode}`.replace(/,$/, '') }); shops.push(shop);
    const token = sid ?? shop.sessionFor('tester@t.test');
    const res = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'custom', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off',
      accounts: [{ username: 'tester@t.test', storageState: state(token) }], cod: { navLabel: 'Electrical', stagingApproved: true } });
    if (res.status !== 202) return { shop, res };
    const st = await wait(res.body.id); const m = (await A.get(`/api/loadtests/${res.body.id}/evidence`)).body.users[0];
    return { shop, res, st, m, step: (id) => m.steps.find((s) => s.id === id) };
  };
  beforeAll(async () => { ({ made: { orch }, agent: A } = await mkApp()); }, 60000);
  afterAll(async () => { await orch?.shutdown(); for (const s of shops) await s.close(); });

  it('SUCCESS: signs in with the saved session (never types credentials), never clicks Pay or the partial cancel, order id from the API, cancelled via the reason dropdown', async () => {
    const t = await go('');
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202);
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.shop.log.logins).toEqual([]);                      // the saved session was used; no sign-in was automated
    expect(t.shop.log.nonCod).toBe(0); expect(t.shop.log.orders).toHaveLength(1); expect(t.shop.log.cancels).toHaveLength(1);
    expect(t.shop.log.partialCancels || 0).toBe(0);              // "Cancel this shipment or items" is never used
    expect(t.m.order.id).toMatch(/^ORD-\d+$/); expect(t.shop.log.cancels[0].orderId).toBe(t.m.order.id);
    expect(t.shop.users.get('tester@t.test').orders.find((o) => o.id === t.m.order.id).status).toBe('Cancelled');
    expect(t.shop.users.get('tester@t.test').orders.find((o) => o.product === 'Unrelated earlier order').status).toBe('Placed');
  }, 240000);

  it('reads the order id from the confirmation address (/order/<id>/placed) when the API does not return it', async () => {
    const t = await go('urlIdOnly');
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.m.order.source).toBe('confirmation page address'); expect(t.m.order.id).toMatch(/^ORD-\d+$/);
  }, 240000);

  it('BLOCKED when the cart already holds other items (checkout would order them too): nothing ordered, the other item untouched', async () => {
    const t = await go('dirtyCart');
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.step('place_order').status).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/holds 2 items/);
    expect(t.shop.log.orders).toEqual([]);
    expect(t.shop.users.get('tester@t.test').cart.map((l) => l.lineId)).toContain('ln_pre');
  }, 240000);

  it('BLOCKED when an SMS confirmation code is requested: the code is never entered and no order exists', async () => {
    const t = await go('smsCode');
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/SMS\/OTP/); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('BLOCKED when the Place order button stays disabled (human verification pending): never bypassed', async () => {
    const t = await go('turnstileStuck');
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/stayed disabled/); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('BLOCKED when the saved session has expired (no automated sign-in attempt)', async () => {
    const t = await go('', { sid: 'expiredsession' });
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.step('login').status).toBe('BLOCKED'); expect(t.shop.log.logins).toEqual([]); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('rejects a saved session holding cookies for another site, and accounts with neither password nor session', async () => {
    const bad = state('x'); bad.cookies[0].domain = 'evil.example.com';
    const r1 = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'custom', targetUrl: 'http://127.0.0.1:9', users: 1, mode: 'headless', rampUpMinutes: 0, timeoutSeconds: 20, durationMinutes: 0.5, authorized: true, accounts: [{ username: 'a', storageState: bad }], cod: { stagingApproved: true } });
    expect(r1.status).toBe(400); expect(JSON.stringify(r1.body)).toMatch(/not the target site/);
    const r2 = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'custom', targetUrl: 'http://127.0.0.1:9', users: 1, mode: 'headless', rampUpMinutes: 0, timeoutSeconds: 20, durationMinutes: 0.5, authorized: true, accounts: [{ username: 'a' }], cod: { stagingApproved: true } });
    expect(r2.status).toBe(400);
  });
});
