// Real Chromium discovery runs against the local TEST HARNESS shop (plumbing validation only).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { validateDiscovery } from '../server/validate.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop } from './fixture-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const cfgFor = (extra = {}) => loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', ...extra });

describe('discovery request validation', () => {
  const cfg = cfgFor();
  const base = (o = {}) => ({ targetUrl: 'http://127.0.0.1:9', authorized: true, ...o });
  it('requires authorization, an approved host, and inspectCart for deeper steps', () => {
    expect(validateDiscovery(base(), cfg).ok).toBe(true);
    expect(validateDiscovery(base({ authorized: false }), cfg).ok).toBe(false);
    expect(validateDiscovery(base({ targetUrl: 'https://evil.com' }), cfg).ok).toBe(false);
    expect(validateDiscovery(base({ inspectCheckout: true }), cfg).ok).toBe(false);
    expect(validateDiscovery(base({ inspectCart: true, inspectCheckout: true }), cfg).ok).toBe(true);
    expect(validateDiscovery(base({ authMode: 'otp' }), cfg).ok).toBe(false);
    expect(validateDiscovery(base({ shell: 'x' }), cfg).ok).toBe(false);
  });
  it('rejects saved sessions carrying cookies for other domains', () => {
    const ss = { cookies: [{ name: 'a', value: 'b', domain: 'evil.com', path: '/' }], origins: [] };
    expect(validateDiscovery(base({ authMode: 'storageState', storageState: ss }), cfg).ok).toBe(false);
  });
});

describe.skipIf(!browserInstalled())('site discovery (real browser)', () => {
  let shop, authShop, agent, disc, orch;
  const wait = async (id) => { for (let i = 0; i < 120; i++) { const r = await agent.get(`/api/discovery/${id}`); if (r.body.status !== 'running') return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('discovery timeout'); };
  const run = async (url, o = {}) => { const r = await agent.post('/api/discovery').set(H).send({ targetUrl: url, authorized: true, pageDelayMs: 300, maxProducts: 3, ...o }).expect(202); return wait(r.body.id); };
  const sec = (rep, n) => rep.report.sections.find((s) => s.name === n);

  beforeAll(async () => {
    shop = await startFixtureShop(); authShop = await startFixtureShop({ requireSignIn: true });
    const made = createApp(cfgFor()); orch = made.orch; disc = made.disc;
    agent = request.agent(made.app);
    await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await shop?.close(); await authShop?.close(); });

  it('read-only discovery finds categories, products, variants and selectors, and never touches the cart', async () => {
    const rep = await run(shop.url);
    expect(rep.status).toBe('completed');
    const r = rep.report;
    expect(r.categories.map((c) => c.name)).toEqual(expect.arrayContaining(['Kitchen', 'Apparel']));
    expect(r.categories.find((c) => c.name === 'Empty shelf').empty).toBe(true);
    expect(r.products.length).toBeGreaterThanOrEqual(4);
    const p = r.products.find((x) => x.detail);
    expect(p.detail.variants[0].options).toContain('M'); expect(p.detail.addToCart.text).toBe('Add to cart'); expect(p.detail.stock).toMatch(/in stock/i);
    expect(r.selectors.addToCartSelector.selector).toBe('[data-testid="add-to-cart"]');
    expect(r.selectors.addToCartSelector.stability).toBe('high');
    expect(r.selectors.quantitySelector.selector).toBe('input[name="qty"]'); // name attribute outranks aria-label
    expect(r.selectors.quantitySelector.stability).toBe('high');
    expect(r.selectors.productLinkSelector.selector).toBe('a[href*="/p/"]');
    expect(r.selectors.priceSelector.selector).toBeTruthy();
    for (const n of ['cart', 'checkout', 'authentication']) expect(sec(rep, n).status).toBe('not-inspected');
    expect(sec(rep, 'order confirmation').status).toBe('not-inspected');
    expect(shop.hits.cartAdd).toBe(0); expect(shop.hits.placeOrder).toBe(0);
  }, 150000);

  it('with cart+checkout enabled: inspects cart totals/controls and checkout fields, tests quantity update, cleans up, never orders', async () => {
    const rep = await run(shop.url, { inspectCart: true, cartMutations: true, inspectCheckout: true });
    const r = rep.report;
    expect(sec(rep, 'cart').status).toBe('inspected'); expect(sec(rep, 'checkout').status).toBe('inspected');
    expect(shop.hits.cartAdd).toBe(1);                                   // exactly one test product added
    expect(r.auth.guestCartAvailable).toBe(true);
    expect(r.cart.items.length).toBe(1); expect(Object.keys(r.cart.totals)).toEqual(expect.arrayContaining(['subtotal', 'delivery', 'total']));
    expect(r.cart.quantityUpdate).toMatchObject({ tested: true, totalsChangedOnIncrease: true, restored: true });
    expect(r.cart.controls).toMatchObject({ quantityInput: true, increase: true, decrease: true, remove: true, checkout: true });
    expect(r.cart.testItemRemoved).toBe(true);
    const labels = r.checkout.fields.map((f) => f.label);
    expect(labels).toEqual(expect.arrayContaining(['Email *', 'Full name', 'Address', 'Country']));
    expect(r.checkout.requiredFields).toEqual(expect.arrayContaining(['Email *', 'Full name', 'Address']));
    expect(r.checkout.fields.find((f) => f.label === 'Country').options).toContain('India');
    expect(r.checkout.paymentOptions.join()).toMatch(/card/i); expect(r.checkout.paymentOptions.join()).toMatch(/cash on delivery/i);
    expect(r.checkout.deliveryMethods[0].options.join()).toMatch(/Express/);
    expect(r.checkout.orderSummary).toMatch(/Order summary/);
    expect(r.checkout.placeOrderButton).toEqual({ text: 'Place order', clicked: false });
    expect(r.selectors.checkoutSelector.selector).toBeTruthy(); expect(r.selectors.cartTotalSelector.selector).toMatch(/^xpath=/);
    const map = r.selectors.shippingFields.value;
    expect(map.find((m) => m.value === '{email}')).toBeTruthy(); expect(map.find((m) => m.value === '{address}')).toBeTruthy();
    expect(shop.hits.placeOrder).toBe(0); expect(shop.orders.length).toBe(0);   // NO order, ever
  }, 200000);

  it('stops at the authentication screen when the cart needs sign-in, and does not report cart/checkout as inspected', async () => {
    const rep = await run(authShop.url, { inspectCart: true, inspectCheckout: true });
    const r = rep.report;
    expect(r.auth.guestCartAvailable).toBe(false); expect(r.auth.signInRequired).toBe(true);
    expect(r.auth.method).toBe('email-otp'); expect(r.auth.turnstile).toBe(true);
    expect(sec(rep, 'authentication').status).toBe('blocked'); expect(sec(rep, 'cart').status).toBe('blocked');
    expect(sec(rep, 'checkout').status).toBe('not-inspected');
    expect(r.cart.inspected).toBe(false); expect(r.checkout.inspected).toBe(false);
    expect(r.selectors.usernameSelector.selector).toBe('input[name="email"]');
    expect(r.auth.notes.join(' ')).toMatch(/not bypassed/i);
    expect(authShop.hits.placeOrder).toBe(0);
  }, 150000);

  it('selectors must be reviewed and approved before a load test can use the discovery', async () => {
    const rep = await run(shop.url);
    const sel = Object.fromEntries(Object.entries(rep.report.selectors).filter(([k]) => k !== 'shippingFields').map(([k, v]) => [k, v.selector]));
    const body = { journey: 'shopping', discoveryId: rep.id, targetUrl: shop.url, users: 3, scenario: 'smoke', mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.1, timeoutSeconds: 15, authorized: true, shop: { depth: 'browse', productLinkSelector: 'a.product' } };
    const r1 = await agent.post('/api/loadtests').set(H).send(body).expect(400);
    expect(JSON.stringify(r1.body)).toMatch(/approved/);
    await agent.post('/api/discovery/' + rep.id + '/approve').set(H).send({ selectors: { ...sel, evil: 'x' } }).expect(400); // unknown keys rejected
    const ok = await agent.post('/api/discovery/' + rep.id + '/approve').set(H).send({ selectors: sel }).expect(200);
    expect(ok.body.config.shop.addToCartSelector).toBe('[data-testid="add-to-cart"]');
    const r2 = await agent.post('/api/loadtests').set(H).send({ ...body, shop: { ...body.shop, ...ok.body.config.shop, depth: 'browse' } }).expect(202);
    await agent.post(`/api/loadtests/${r2.body.id}/stop`).set(H);
    for (let i = 0; i < 60 && orch.active; i++) await new Promise((x) => setTimeout(x, 1000));
  }, 200000);
});
