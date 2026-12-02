// Real Chromium sessions run the real shopping journey against a local TEST HARNESS shop (plumbing validation only).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';

describe.skipIf(!browserInstalled())('shopping journey (real browsers)', () => {
  let shop, agent, orch;
  const H = { 'x-requested-with': 'loadtest-admin' };
  const body = (o = {}, shop2 = {}) => ({ journey: 'shopping', targetUrl: shop.url, users: 3, scenario: 'smoke', mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.15, timeoutSeconds: 15, authorized: true, sandboxConfirmed: true, shop: { ...SHOP_CFG, ...shop2 }, ...o });
  const waitDone = async (id) => { for (let i = 0; i < 150; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((r2) => setTimeout(r2, 1000)); } throw new Error('timeout'); };

  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 20 });
    const cfg = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:' });
    const made = createApp(cfg); orch = made.orch;
    agent = request.agent(made.app);
    await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await shop?.close(); });

  it('requires real selectors and refuses orders without sandbox confirmation or an approved order host', async () => {
    let r = await agent.post('/api/loadtests').set(H).send(body({ sandboxConfirmed: false })).expect(400);
    expect(JSON.stringify(r.body)).toMatch(/sandbox/i);
    r = await agent.post('/api/loadtests').set(H).send(body({}, { addToCartSelector: '' })).expect(400);
    expect(JSON.stringify(r.body)).toMatch(/addToCartSelector/);
    const cfg2 = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' }); // no ORDER_ALLOWED_HOSTS
    const m2 = createApp(cfg2); const a2 = request.agent(m2.app);
    await a2.post('/api/auth/login').set(H).send({ username: 'a', password: 'p' }).expect(200);
    r = await a2.post('/api/loadtests').set(H).send(body()).expect(400);
    expect(JSON.stringify(r.body)).toMatch(/Order placement is not enabled/);
    await m2.orch.shutdown();
  }, 60000);

  it('3 customers browse, add to cart, verify cart totals, checkout and place exactly one sandbox order each', async () => {
    const r = await agent.post('/api/loadtests').set(H).send(body()); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await waitDone(r.body.id);
    expect(st.status).toBe('completed');
    expect(st.counts.failed).toBe(0); expect(st.counts.crashes).toBe(0);
    expect(st.counts.successful).toBeGreaterThanOrEqual(3);
    for (const k of ['homepage', 'category', 'product', 'add_to_cart', 'cart', 'checkout', 'order']) expect(st.steps[k].ok, k).toBeGreaterThanOrEqual(3);
    expect(st.funnel.orders).toBe(3);
    expect(shop.orders.length).toBe(3);
    expect(shop.duplicates).toBe(0);
    expect(shop.orders[0].email).toMatch(/^loadtest\+.*@example\.test$/);
    expect(['PASS', 'FAIL']).toContain(st.result);
    const rep = await agent.get(`/api/loadtests/${r.body.id}/report?format=json`).expect(200);
    expect(rep.body.funnel.orders).toBe(3);
    const nd = rep.body.navigationDiagnostics; expect(nd.total).toBeGreaterThanOrEqual(3); expect(nd.pages.find((p) => p.path === '/')).toMatchObject({ failed: 0, statuses: { 200: expect.any(Number) } }); expect(nd.pages.find((p) => p.path === '/').avgMs).toBeGreaterThan(0);   // real per-page timings and status codes from the browsers
    expect(JSON.stringify(rep.body)).not.toContain('4242424242424242');
    const html = await agent.get(`/api/loadtests/${r.body.id}/report?format=html`).expect(200);
    expect(html.text).toContain('Shopping funnel');
  }, 150000);

  it('a wrong selector is reported as a failed journey (not success)', async () => {
    const r = await agent.post('/api/loadtests').set(H).send(body({ durationMinutes: 0.1 }, { depth: 'cart', cartItemSelector: '.does-not-exist' })).expect(202);
    const st = await waitDone(r.body.id);
    expect(st.counts.successful).toBe(0); expect(st.counts.failed).toBeGreaterThanOrEqual(3);
    expect(st.result).toBe('FAIL');
  }, 150000);
});
