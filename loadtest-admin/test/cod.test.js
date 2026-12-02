// COD order + cancellation journey, verified with REAL Chromium sessions against a local TEST-HARNESS shop.
// (The harness enforces the business rule itself and seeds an unrelated order per account that must never be touched.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import request from 'supertest';
import { unzipSync } from 'fflate';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const RES = './data/test-results-cod';
const mkApp = async (extra = {}) => {
  const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: RES, EVIDENCE_DIR: './data/test-evidence', ...extra }));
  const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  return { made, agent };
};

describe.skipIf(!browserInstalled())('COD order + cancellation (real browsers)', () => {
  let A, orch; const shops = []; const extraOrchs = [];
  const wait = async (agent, id) => { for (let i = 0; i < 240; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const accountsOf = (n) => { const map = {}, list = []; for (let i = 1; i <= n; i++) { map[`u${i}@t.test`] = `pw${i}`; list.push({ username: `u${i}@t.test`, password: `pw${i}` }); } return { map, list }; };
  const body = (url, o = {}) => ({ journey: 'cod', scenario: 'low', targetUrl: url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off', loginMode: 'password', cod: { navLabel: 'Electrical', stagingApproved: true }, ...o });
  const go = async (agent, shopOpts = {}, n = 1, over = {}) => {
    const { map, list } = accountsOf(shopOpts.noAccounts ? 0 : n); const shop = await startCodShop({ delayMs: 30, accounts: accountsOf(n).map, ...shopOpts }); shops.push(shop);
    const res = await agent.post('/api/loadtests').set(H).send({ ...body(shop.url, { users: n, accounts: shopOpts.noAccounts ? [] : list }), ...over });
    if (res.status !== 202) return { shop, res };
    const st = await wait(agent, res.body.id); const ev = (await agent.get(`/api/loadtests/${res.body.id}/evidence`)).body.users;
    return { shop, res, id: res.body.id, st, ev, m: ev && ev[0], step: (m, id) => m.steps.find((s) => s.id === id), shot: (m, nm) => m.screenshots.find((x) => x.name === nm) };
  };
  beforeAll(async () => { ({ made: { orch }, agent: A } = await (async () => { const r = await mkApp({ ORDER_ALLOWED_HOSTS: '127.0.0.1' }); return { made: r.made, agent: r.agent }; })()); extraOrchs.push(orch); }, 60000);
  afterAll(async () => { for (const o of extraOrchs) await o.shutdown(); for (const s of shops) await s.close(); });

  it('SUCCESS: eligible product (₹9,999 is below the limit), COD only, order verified in My Orders, cancelled, status Cancelled; real evidence on disk', async () => {
    const t = await go(A, {}, 1);
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202); const m = t.m;
    expect(m.verdict, JSON.stringify(m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(m.steps.map((s) => s.status)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);   // login + the 9 journey steps
    // price rules
    expect(m.product).toMatchObject({ id: 'prd_9999', priceInr: 9999 });                          // ₹9,999 < ₹10,000: eligible
    const opened = t.shop.log.productViews; for (const bad of ['prd_big25k', 'prd_exact10k', 'prd_over10k']) expect(opened).not.toContain(bad);   // ≥ ₹10,000 products were never even opened
    expect(t.shop.log.adds.map((a) => a.productId)).toEqual(['prd_9999']);
    // payment + order
    expect(t.shop.log.nonCod).toBe(0); expect(t.shop.log.codOver10k).toBe(0);
    expect(t.shop.log.orders).toHaveLength(1); const orderId = t.shop.log.orders[0].orderId; expect(orderId).toMatch(/^ORD-\d+$/);
    expect(m.order.id).toBe(orderId); expect(m.paymentMethod).toBe('COD');
    const place = t.step(m, 'place_order'); expect(place.api).toMatchObject({ method: 'POST', status: 200 }); expect(place.api.url).toContain('/customer/v1/orders'); expect(place.api.ms).toBeGreaterThan(0);
    expect(place.checks.map((c) => `${c.name}:${c.status}`)).toEqual(expect.arrayContaining(['A real order ID was returned:PASS', 'Order creation API successful:PASS']));
    expect(t.step(m, 'verify_order').orderStatus).toMatch(/placed/i);
    const cancel = t.step(m, 'cancel_order'); expect(cancel.api).toMatchObject({ method: 'POST', status: 200 }); expect(cancel.api.url).toContain(`/customer/v1/orders/${orderId}/cancel`);
    expect(m.orderStatus).toMatch(/cancel/i); expect(t.step(m, 'verify_cancel').status).toBe('PASS');
    // only OUR order was cancelled: the seeded unrelated order is untouched, ours really is Cancelled in the shop
    expect(t.shop.log.cancels).toEqual([{ email: 'u1@t.test', orderId }]);
    const orders = t.shop.users.get('u1@t.test').orders; expect(orders.find((o) => o.id.startsWith('ORD-OLD')).status).toBe('Placed'); expect(orders.find((o) => o.id === orderId).status).toBe('Cancelled');
    // screenshots: required names, real PNGs, in test-results/run-<id>/user-<id>/ with full metadata
    const dir = `${RES}/run-${t.id}/user-u0001`;
    for (const f of ['product-details', 'cart-added', 'cod-checkout', 'order-placed', 'my-orders', 'order-cancelled']) { const b = fs.readFileSync(`${dir}/${f}.png`); expect(b.subarray(0, 4).toString('hex'), f).toBe('89504e47'); expect(b.length).toBeGreaterThan(3000);
      const rec = t.shot(m, f); expect(rec).toMatchObject({ runId: t.id, userId: 'u0001', productId: 'prd_9999', productName: 'Copper Cable 90m' }); expect(rec.at).toBeTruthy();
      if (['order-placed', 'my-orders', 'order-cancelled'].includes(f)) expect(rec.orderId).toBe(orderId); }
    expect(fs.existsSync(`${dir}/evidence.json`)).toBe(true);
    // metrics + verdict
    expect(t.st.result, JSON.stringify(t.st.checks.filter((c) => c.status !== 'pass'))).toBe('PASS');
    expect(t.st.cod.counts).toMatchObject({ ordersOk: 1, ordersFailed: 0, cancelOk: 1, cancelFailed: 0, eligibilityFailures: 0 }); expect(t.st.cod.orderCreate.n).toBe(1); expect(t.st.cod.cancel.n).toBe(1); expect(t.st.counts.successful).toBe(1);
    // report + serving + one zip organised exactly like test-results/
    const rep = (await A.get(`/api/loadtests/${t.id}/report?format=json`)).body; expect(rep.codSummary.counts.ordersOk).toBe(1); expect(rep.evidence[0].screenshots[0].path).toBe(`test-results/run-${t.id}/user-u0001/product-details.png`);
    const html = (await A.get(`/api/loadtests/${t.id}/report?format=html`)).text; expect(html).toContain('COD Order &amp; Cancellation Evidence'); expect(html).toContain(orderId); expect(html).toContain('data:image/png;base64'); expect(html).toContain('/customer/v1/orders');
    const img = await A.get(`/api/loadtests/${t.id}/evidence/u0001/order-cancelled.png`).expect(200); expect(img.headers['content-type']).toBe('image/png'); await request(A.app ?? undefined);
    const z = await A.get(`/api/loadtests/${t.id}/evidence.zip`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    const names = Object.keys(unzipSync(new Uint8Array(z.body))); for (const f of ['product-details', 'cart-added', 'cod-checkout', 'order-placed', 'my-orders', 'order-cancelled']) expect(names).toContain(`test-results/run-${t.id}/user-u0001/${f}.png`);
    expect(names).toContain(`test-results/run-${t.id}/report.json`);
  }, 300000);

  it('price rules: a catalogue with only ₹10,000 or only above-limit products is BLOCKED; nothing is opened, added or ordered', async () => {
    for (const catalog of ['only10000', 'onlyAbove']) {
      const t = await go(A, { catalog }, 1);
      expect(t.m.verdict, catalog).toBe('BLOCKED'); expect(t.step(t.m, 'eligibility').status).toBe('BLOCKED'); expect(t.step(t.m, 'eligibility').reason).toMatch(/priced at or above ₹10000/);
      expect(t.shop.log.productViews).toEqual([]); expect(t.shop.log.adds).toEqual([]); expect(t.shop.log.orders).toEqual([]);
      expect(t.step(t.m, 'add_to_cart').status).toBe('SKIPPED'); expect(t.st.result).toBe('BLOCKED'); expect(t.st.cod.counts.eligibilityFailures).toBe(1); expect(t.shot(t.m, 'eligibility-blocked')).toBeTruthy();
    }
  }, 300000);

  it('price rules: if the product PAGE shows a price at/above the limit the listing hid, it is rejected before any cart action', async () => {
    const t = await go(A, { catalog: 'mixed', mode: 'priceJump' }, 1);
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.step(t.m, 'eligibility').reason).toMatch(/displayed price ₹\d+ is not below ₹10000/); expect(t.shop.log.adds).toEqual([]);
  }, 300000);

  it('BLOCKED: COD unavailable (absent or disabled) -> no order, no other payment method, the test product is removed from the cart', async () => {
    for (const mode of ['noCod', 'codDisabled']) {
      const t = await go(A, { mode }, 1);
      expect(t.m.verdict, mode).toBe('BLOCKED'); expect(t.step(t.m, 'cod_available').status).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/Cash on Delivery/);
      expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.nonCod).toBe(0); expect(t.step(t.m, 'place_order').status).toBe('SKIPPED');
      expect(t.shop.log.removes).toHaveLength(1); expect(t.m.cleanup.status).toBe('PASS'); expect(t.shop.users.get('u1@t.test').cart).toHaveLength(0);
      expect(t.st.result).toBe('BLOCKED'); expect(t.shot(t.m, 'cod-unavailable')).toBeTruthy();
    }
  }, 300000);

  it('FAIL: Add to Cart fails -> nothing downstream is attempted', async () => {
    const t = await go(A, { mode: 'addFails' }, 1); const add = t.step(t.m, 'add_to_cart');
    expect(add.status).toBe('FAIL'); expect(add.api.status).toBe(500); expect(t.shot(t.m, 'error-add-to-cart')).toBeTruthy();
    for (const id of ['cod_available', 'place_order', 'verify_order', 'cancel_order', 'verify_cancel']) expect(t.step(t.m, id).status).toBe('SKIPPED');
    expect(t.shop.log.orders).toEqual([]); expect(t.st.result).toBe('FAIL');
  }, 300000);

  it('FAIL: COD order creation fails -> no cancel attempted, cart cleaned up, no non-COD payment used', async () => {
    const t = await go(A, { mode: 'orderFails' }, 1); const pl = t.step(t.m, 'place_order');
    expect(pl.status).toBe('FAIL'); expect(pl.api.status).toBe(500); expect(t.shot(t.m, 'error-place-order')).toBeTruthy();
    expect(t.step(t.m, 'cancel_order').status).toBe('SKIPPED'); expect(t.shop.log.cancels).toEqual([]); expect(t.shop.log.nonCod).toBe(0);
    expect(t.m.cleanup.status).toBe('PASS'); expect(t.shop.users.get('u1@t.test').cart).toHaveLength(0); expect(t.st.result).toBe('FAIL'); expect(t.st.cod.counts.ordersFailed).toBe(1);
  }, 300000);

  it('FAIL: cancellation API fails -> order reported as possibly STILL ACTIVE with its id, evidence captured', async () => {
    const t = await go(A, { mode: 'cancelFails' }, 1); const c = t.step(t.m, 'cancel_order'); const oid = t.m.order.id;
    expect(c.status).toBe('FAIL'); expect(c.api.status).toBe(500); expect(t.m.cleanup.status).toBe('FAILED'); expect(t.m.cleanup.note).toContain(oid); expect(t.m.cleanup.note).toMatch(/still be ACTIVE/);
    expect(t.shot(t.m, 'error-cancel-order')).toBeTruthy(); expect(t.step(t.m, 'verify_cancel').status).toBe('SKIPPED');
    expect(t.shop.users.get('u1@t.test').orders.find((o) => o.id === oid).status).toBe('Placed');         // truly still active
    expect(t.st.result).toBe('FAIL'); expect(t.st.cod.counts.cancelFailed).toBe(1); expect(t.st.counts.successful).toBe(0);                     // order placed but not cancelled is NOT a successful journey
  }, 300000);

  it('FAIL: incorrect final order status (API says cancelled, page still shows Placed / shows Processing)', async () => {
    for (const [mode, shown] of [['cancelLies', 'Placed'], ['wrongStatus', 'Processing']]) {
      const t = await go(A, { mode }, 1); const v = t.step(t.m, 'verify_cancel');
      expect(t.step(t.m, 'cancel_order').api.status, mode).toBe(200); expect(v.status, mode).toBe('FAIL'); expect(v.error).toContain('Incorrect final order status'); expect(v.error).toContain(shown);
      expect(t.m.verdict).toBe('FAIL'); expect(t.st.result).toBe('FAIL'); expect(t.m.cleanup.note).toContain(t.m.order.id);
    }
  }, 300000);

  it('UNVERIFIED (never PASS): My Orders cannot be read, or the order response has no order id -> INCONCLUSIVE and the possible order is flagged', async () => {
    const t1 = await go(A, { mode: 'ordersUnreadable' }, 1);
    expect(t1.step(t1.m, 'verify_order').status).toBe('UNVERIFIED'); expect(t1.m.verdict).toBe('UNVERIFIED'); expect(t1.st.result).toBe('INCONCLUSIVE'); expect(t1.st.counts.successful).toBe(0);
    expect(t1.step(t1.m, 'cancel_order').status).toBe('SKIPPED'); expect(t1.m.cleanup.note).toContain(t1.m.order.id);
    const t2 = await go(A, { mode: 'noOrderId' }, 1);
    expect(t2.step(t2.m, 'place_order').status).toBe('UNVERIFIED'); expect(t2.m.order).toBeNull(); expect(t2.m.notes.join(' ')).toMatch(/order may have been created/i); expect(t2.st.result).toBe('INCONCLUSIVE');
    expect(t2.shop.log.cancels).toEqual([]);                                                       // never cancels something it cannot identify
  }, 300000);

  it('missing account: no approved test account -> read-only readiness check, nothing is signed into, carted or ordered', async () => {
    const t = await go(A, { noAccounts: true }, 1);
    expect(t.res.status).toBe(202); expect(t.m.mode).toBe('readiness'); expect(t.m.verdict).toBe('BLOCKED');
    for (const id of ['discovery', 'eligibility', 'details']) expect(t.step(t.m, id).status).toBe('PASS');
    for (const id of ['add_to_cart', 'cod_available', 'place_order', 'verify_order', 'cancel_order', 'verify_cancel']) expect(t.step(t.m, id).status).toBe('SKIPPED');
    expect(t.m.blockedReason).toMatch(/No approved staging test account/); expect(t.m.blockedReason).toMatch(/normal Chrome\/Edge does not count/); expect(t.m.blockedReason).toMatch(/never copied from your normal browser/); expect(t.m.blockedReason).toMatch(/save-session\.mjs/); expect(t.shop.log.adds).toEqual([]); expect(t.shop.log.logins).toEqual([]); expect(t.shop.log.orders).toEqual([]);
    expect(t.shot(t.m, 'product-details')).toBeTruthy(); expect(t.st.result).toBe('BLOCKED'); expect(t.st.resultReasons ?? t.st.findings).toBeTruthy();
    const rep = (await A.get(`/api/loadtests/${t.id}/report?format=json`)).body; expect(rep.resultReasons.join(' ')).toMatch(/READINESS CHECK ONLY/);
  }, 300000);

  it('missing permissions: refused before any browser starts (accounts, staging approval, order host, user limit)', async () => {
    const shop = await startCodShop({ accounts: accountsOf(2).map }); shops.push(shop);
    const post = (agent, o) => agent.post('/api/loadtests').set(H).send(body(shop.url, o));
    const two = accountsOf(2).list, one = accountsOf(1).list;
    let r = await post(A, { users: 2, accounts: one }); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).toMatch(/not enough approved test accounts/);
    r = await post(A, { users: 1, accounts: one, cod: { navLabel: 'Electrical', stagingApproved: false } }); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).toMatch(/stagingApproved/);
    r = await post(A, { users: 6, accounts: accountsOf(6).list }); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).toMatch(/limited to 5 users/);
    r = await post(A, { users: 1, accounts: one, cod: { navLabel: 'Electrical', stagingApproved: true, maxPriceInr: 10001 } }); expect(r.status).toBe(400);            // the ₹10,000 limit can never be raised
    const noOrders = await mkApp({}); extraOrchs.push(noOrders.made.orch);                                                                                       // host NOT in ORDER_ALLOWED_HOSTS
    r = await post(noOrders.agent, { users: 1, accounts: one }); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).toMatch(/Order placement is not enabled/);
    expect(shop.log.logins).toEqual([]); void two;
  }, 120000);

  it('multi-user stays LOCKED until a single-user run passes; then 2 users run with isolated accounts, carts and orders (each cancels only its own)', async () => {
    const fresh = await mkApp({ ORDER_ALLOWED_HOSTS: '127.0.0.1' }); extraOrchs.push(fresh.made.orch);
    const shop = await startCodShop({ delayMs: 30, accounts: accountsOf(2).map }); shops.push(shop);
    const two = body(shop.url, { users: 2, accounts: accountsOf(2).list });
    let r = await fresh.agent.post('/api/loadtests').set(H).send(two); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).toMatch(/Multi-user COD testing is locked/);
    const pf = await fresh.agent.post('/api/loadtests/preflight').set(H).send(two); expect(JSON.stringify(pf.body)).toMatch(/locked/);                 // the UI sees the lock before starting
    r = await fresh.agent.post('/api/loadtests').set(H).send(body(shop.url, { users: 1, accounts: accountsOf(1).list })).expect(202);
    expect((await wait(fresh.agent, r.body.id)).result).toBe('PASS');                                                                                          // single-user PASS unlocks this website
    const shop2 = await startCodShop({ delayMs: 30, accounts: accountsOf(2).map }); shops.push(shop2);
    const ok = await fresh.agent.post('/api/loadtests').set(H).send(body(shop2.url, { users: 2, accounts: accountsOf(2).list }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(202); const st = await wait(fresh.agent, ok.body.id); const ev = (await fresh.agent.get(`/api/loadtests/${ok.body.id}/evidence`)).body.users;
    expect(st.result).toBe('PASS'); expect(ev).toHaveLength(2); expect(ev.every((m) => m.verdict === 'PASS')).toBe(true);
    expect(new Set(ev.map((m) => m.order.id)).size).toBe(2); expect(new Set(ev.map((m) => m.account)).size).toBe(2);                                         // different accounts, different orders
    expect(shop2.log.cancels.map((c) => c.email).sort()).toEqual(['u1@t.test', 'u2@t.test']);
    for (const m of ev) { const c = shop2.log.cancels.find((x) => x.orderId === m.order.id); expect(c, m.sessionId).toBeTruthy(); }                             // each user cancelled exactly its own order
    for (const e of ['u1@t.test', 'u2@t.test']) { const o = shop2.users.get(e).orders; expect(o.find((x) => x.id.startsWith('ORD-OLD')).status).toBe('Placed'); expect(o.filter((x) => x.placedBy === e && x.status === 'Cancelled')).toHaveLength(1); }
    const f = ev.flatMap((m) => m.screenshots.map((x) => `${m.sessionId}/${x.file}`)); expect(new Set(f).size).toBe(f.length);
  }, 600000);
});
