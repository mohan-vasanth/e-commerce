import { describe, it, expect } from 'vitest';
import { loadConfig } from '../server/config.js';
import { validateRequest, checkTarget, parseAccountsCsv } from '../server/validate.js';
import { Aggregator } from '../server/aggregator.js';
import { evaluate, buildReport } from '../server/report.js';

const cfg = loadConfig({ ALLOWED_TARGET_HOSTS: 'staging.shop.test,*.qa.shop.test', PRODUCTION_HOSTS: 'www.shop.test', JWT_SECRET: 'x'.repeat(20) });
const accounts = (n) => Array.from({ length: n }, (_, i) => ({ username: `u${i}@t.test`, password: 'pw' + i }));
const base = (o = {}) => ({ targetUrl: 'https://staging.shop.test', users: 3, mode: 'headless', rampUpMinutes: 1, durationMinutes: 1, timeoutSeconds: 30, accounts: accounts(3), authorized: true, ...o });

describe('target allow-list', () => {
  it('rejects unapproved, production, credentialed and non-http targets', () => {
    expect(checkTarget('https://evil.com', cfg).ok).toBe(false);
    expect(checkTarget('https://www.shop.test', cfg).ok).toBe(false);
    expect(checkTarget('https://u:p@staging.shop.test', cfg).ok).toBe(false);
    expect(checkTarget('file:///etc/passwd', cfg).ok).toBe(false);
    expect(checkTarget('https://staging.shop.test.evil.com', cfg).ok).toBe(false);
  });
  it('accepts approved hosts and wildcard subdomains', () => {
    expect(checkTarget('https://staging.shop.test/login', cfg).ok).toBe(true);
    expect(checkTarget('https://a.qa.shop.test', cfg).ok).toBe(true);
  });
  it('fails closed with an empty allow-list', () => {
    expect(checkTarget('https://staging.shop.test', loadConfig({})).ok).toBe(false);
  });
});

describe('request validation', () => {
  it('accepts a valid request', () => expect(validateRequest(base(), cfg).ok).toBe(true));
  it('requires authorization confirmation', () => expect(validateRequest(base({ authorized: false }), cfg).ok).toBe(false));
  it('requires one unique account per user', () => {
    expect(validateRequest(base({ users: 5 }), cfg).ok).toBe(false);
    const dup = base({ accounts: [accounts(1)[0], accounts(1)[0], accounts(1)[0]] });
    expect(validateRequest(dup, cfg).errors.join()).toMatch(/unique/);
  });
  it('requires typed confirmation above 100 users', () => {
    const big = base({ users: 500, accounts: accounts(500) });
    expect(validateRequest(big, cfg).ok).toBe(false);
    expect(validateRequest({ ...big, confirmText: 'START 500' }, cfg).ok).toBe(true);
  });
  it('rejects malformed paths/selectors and unknown fields (injection)', () => {
    expect(validateRequest(base({ loginPath: 'http://evil.com' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ loginPath: '//evil.com' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ usernameSelector: 'a\nb' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ shell: 'rm -rf /' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ users: 5000, accounts: accounts(5) }), cfg).ok).toBe(false);
  });
  it('parses CSV with or without header', () => {
    expect(parseAccountsCsv('username,password\na@x.com,p,w\nb@x.com,q')).toEqual([{ username: 'a@x.com', password: 'p,w' }, { username: 'b@x.com', password: 'q' }]);
  });
});

function feed(agg, n, { fail = 0, crash = 0, timeout = 0 } = {}) {
  for (let i = 0; i < n; i++) {
    const id = `u${i}`;
    agg.ingest({ type: 'started', sessionId: id });
    agg.ingest({ type: 'page_loaded', sessionId: id, pageLoadMs: 400 + i });
    if (i < fail) agg.ingest({ type: 'failed', sessionId: id, category: 'auth_failure', step: 'verify_auth', message: 'Invalid email or password' });
    else if (i < fail + timeout) agg.ingest({ type: 'failed', sessionId: id, category: 'timeout', step: 'verify_auth', message: 'timeout' });
    else agg.ingest({ type: 'login_ok', sessionId: id, loginResponseMs: 200, loginTotalMs: 800 + i });
    if (i >= n - crash) agg.ingest({ type: 'failed', sessionId: id, category: 'browser_crash', step: 'hold', message: 'Page crashed' });
  }
}

describe('aggregator', () => {
  it('computes real stats and null when empty', () => {
    const a = new Aggregator();
    expect(a.snapshot().login.avg).toBeNull();
    expect(a.snapshot().successPct).toBeNull();
    feed(a, 10, { fail: 2 });
    const s = a.snapshot();
    expect(s.counts.successful).toBe(8); expect(s.counts.failed).toBe(2); expect(s.successPct).toBe(80);
    expect(s.login.n).toBe(8); expect(s.errorSummary[0].count).toBe(2);
  });
  it('counts post-login crashes separately from failed logins', () => {
    const a = new Aggregator(); feed(a, 5, { crash: 1 });
    const c = a.snapshot().counts;
    expect(c.failed).toBe(0); expect(c.crashes).toBe(1); expect(c.postLoginFailures).toBe(1);
  });
});

const mkRun = (agg, o = {}) => ({ id: 'T1', status: 'completed', users: 10, config: {}, workers: [], startedAt: 'a', endedAt: 'b', durationS: 1, snapshot: { ...agg.snapshot(), series: [] }, ...o });

describe('report evaluation', () => {
  it('PASS only when everything is accounted for and within thresholds', () => {
    const a = new Aggregator(); feed(a, 10);
    expect(evaluate(mkRun(a), cfg.thresholds).result).toBe('PASS');
  });
  it('FAIL when thresholds are breached', () => {
    const a = new Aggregator(); feed(a, 10, { fail: 2 });
    expect(evaluate(mkRun(a), cfg.thresholds).result).toBe('FAIL');
  });
  it('INCONCLUSIVE (never PASS) when stopped, incomplete, or without data', () => {
    const a = new Aggregator(); feed(a, 10);
    expect(evaluate(mkRun(a, { status: 'stopped' }), cfg.thresholds).result).toBe('INCONCLUSIVE');
    expect(evaluate(mkRun(a, { users: 12 }), cfg.thresholds).result).toBe('INCONCLUSIVE');
    expect(evaluate(mkRun(new Aggregator()), cfg.thresholds).result).toBe('INCONCLUSIVE');
  });
  it('escapes HTML in reports', () => {
    const a = new Aggregator(); a.ingest({ type: 'started', sessionId: 'x' });
    a.ingest({ type: 'failed', sessionId: 'x', category: 'auth_failure', step: 's', message: '<script>alert(1)</script>' });
    const html = buildReport(mkRun(a, { users: 1 }), cfg.thresholds).html;
    expect(html).not.toContain('<script>alert(1)</script>'); expect(html).toContain('&lt;script&gt;');
  });
});

import { startOffsets, SCENARIOS } from '../server/scenarios.js';
describe('scenarios', () => {
  it('linear ramp spreads sessions evenly', () => {
    const o = startOffsets('low', 10, 10000);
    expect(o[0]).toBe(0); expect(o[9]).toBe(9000); expect(o).toEqual([...o].sort((a, b) => a - b));
  });
  it('gradual releases users in 10 steps', () => {
    const o = startOffsets('gradual', 100, 100000);
    expect(new Set(o).size).toBe(10); expect(o.filter((x) => x === 0).length).toBe(10); expect(Math.max(...o)).toBe(90000);
  });
  it('spike holds 10% baseline then surges at the end of ramp-up', () => {
    const o = startOffsets('spike', 100, 60000);
    expect(o.filter((x) => x < 30000).length).toBe(10);
    expect(o.filter((x) => x >= 60000 && x <= 65000).length).toBe(90);
  });
  it('enforces scenario user ranges and login URL allow-list', () => {
    expect(validateRequest(base({ scenario: 'smoke', users: 4, accounts: accounts(4) }), cfg).ok).toBe(false);
    expect(validateRequest(base({ scenario: 'smoke' }), cfg).ok).toBe(true);
    expect(validateRequest(base({ scenario: 'gradual' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ loginUrl: 'https://evil.com/login' }), cfg).ok).toBe(false);
    expect(validateRequest(base({ loginUrl: 'https://staging.shop.test/login' }), cfg).ok).toBe(true);
    expect(Object.keys(SCENARIOS)).toEqual(expect.arrayContaining(['smoke', 'low', 'gradual', 'spike', 'stability']));
  });
});

describe('shopping journey aggregation and evaluation', () => {
  const shopRun = (agg, depth = 'order', o = {}) => ({ id: 'T2', status: 'completed', users: 2, config: { journey: 'shopping', shop: { depth } }, workers: [], startedAt: 'a', endedAt: 'b', durationS: 1, snapshot: { ...agg.snapshot(), series: [] }, ...o });
  const journeyFor = (agg, id, steps, ordered) => {
    agg.ingest({ type: 'started', sessionId: id });
    for (const [step, ms] of steps) agg.ingest({ type: 'step', sessionId: id, step, ms, ok: true, nav: ['homepage', 'product', 'cart', 'checkout', 'category'].includes(step) });
    agg.ingest({ type: 'journey_ok', sessionId: id, journeyMs: 5000, ordered });
  };
  const ALL = [['homepage', 800], ['category', 600], ['product', 700], ['add_to_cart', 300], ['cart', 500], ['checkout', 900], ['order', 1500]];

  it('counts journeys, funnel and per-step stats from real step events', () => {
    const a = new Aggregator('shopping'); journeyFor(a, 'u1', ALL, true); journeyFor(a, 'u2', ALL, true);
    const s = a.snapshot();
    expect(s.counts.successful).toBe(2); expect(s.funnel).toEqual({ productSelections: 2, addToCart: 2, checkouts: 2, orders: 2 });
    expect(s.steps.order.p95).toBe(1500); expect(s.successPct).toBe(100);
  });
  it('PASS only when all steps for the configured depth were measured and within thresholds', () => {
    const a = new Aggregator('shopping'); journeyFor(a, 'u1', ALL, true); journeyFor(a, 'u2', ALL, true);
    expect(evaluate(shopRun(a), cfg.thresholds).result).toBe('PASS');
  });
  it('INCONCLUSIVE when a required step (order) has no data', () => {
    const a = new Aggregator('shopping'); const noOrder = ALL.slice(0, 6); journeyFor(a, 'u1', noOrder, false); journeyFor(a, 'u2', noOrder, false);
    expect(evaluate(shopRun(a, 'order'), cfg.thresholds).result).toBe('INCONCLUSIVE');
    expect(evaluate(shopRun(a, 'checkout'), cfg.thresholds).result).toBe('PASS');
  });
  it('FAIL when journeys fail and slow steps breach thresholds', () => {
    const a = new Aggregator('shopping'); journeyFor(a, 'u1', ALL.map(([k, v]) => [k, k === 'checkout' ? 9000 : v]), true);
    a.ingest({ type: 'started', sessionId: 'u2' }); a.ingest({ type: 'step', sessionId: 'u2', step: 'add_to_cart', ms: 100, ok: false });
    a.ingest({ type: 'journey_failed', sessionId: 'u2', category: 'functional_failure', step: 'add_to_cart', message: 'No add-to-cart request observed' });
    const r = evaluate(shopRun(a), cfg.thresholds);
    expect(r.result).toBe('FAIL'); expect(r.checks.find((c) => c.name === 'Checkout load P95').status).toBe('fail');
  });
});

describe('shopping request validation', () => {
  const shop = { depth: 'cart', productLinkSelector: 'a.p', addToCartSelector: '#add', cartPath: '/cart', cartItemSelector: '.item' };
  const sb = (o = {}, s = {}) => ({ journey: 'shopping', targetUrl: 'https://staging.shop.test', users: 3, mode: 'headless', rampUpMinutes: 1, durationMinutes: 1, timeoutSeconds: 30, authorized: true, shop: { ...shop, ...s }, ...o });
  it('guest shopping needs no accounts but needs the real selectors', () => {
    expect(validateRequest(sb(), cfg).ok).toBe(true);
    expect(validateRequest(sb({}, { addToCartSelector: '' }), cfg).ok).toBe(false);
    expect(validateRequest(sb({}, { cartPath: '' }), cfg).ok).toBe(false);
    expect(validateRequest(sb({}, { requireLogin: true }), cfg).ok).toBe(false); // login required => accounts needed
  });
  it('order placement needs sandbox confirmation AND an approved order host', () => {
    const ord = { depth: 'order', checkoutSelector: '#co', placeOrderSelector: '#place', orderConfirmationSelector: '#ok' };
    expect(validateRequest(sb({ sandboxConfirmed: true }, ord), cfg).ok).toBe(false); // host not in ORDER_ALLOWED_HOSTS
    const cfgO = loadConfig({ ALLOWED_TARGET_HOSTS: 'staging.shop.test', ORDER_ALLOWED_HOSTS: 'staging.shop.test' });
    expect(validateRequest(sb({ sandboxConfirmed: true }, ord), cfgO).ok).toBe(true);
    expect(validateRequest(sb({ sandboxConfirmed: false }, ord), cfgO).ok).toBe(false);
    expect(validateRequest(sb({ sandboxConfirmed: true }, { ...ord, placeOrderSelector: '' }), cfgO).ok).toBe(false);
  });
});

import { deriveJourneys } from '../server/discovery.js';
describe('automatic journey derivation', () => {
  const sel = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { selector: v }]));
  const base = { products: [{ name: 'x' }], selectors: sel({ productLinkSelector: 'a[href*="/p/"]' }), auth: { guestCartAvailable: 'unknown' }, cart: { inspected: false }, checkout: { inspected: false } };
  it('read-only discovery: browse is ready, cart is "not checked yet", nothing risky is offered', () => {
    const r = deriveJourneys(base), j = (id) => r.journeys.find((x) => x.id === id);
    expect(j('browse').available).toBe(true); expect(j('cart').available).toBe('unknown'); expect(r.recommended).toBe('browse');
    expect(r.journeys.map((x) => x.id)).not.toContain('order');
  });
  it('sign-in wall: cart and checkout are unavailable with a reason, browse still runs', () => {
    const r = deriveJourneys({ ...base, auth: { guestCartAvailable: false, method: 'email-otp' } });
    expect(r.journeys.find((x) => x.id === 'cart').available).toBe(false); expect(r.journeys.find((x) => x.id === 'cart').reason).toMatch(/e-mail code/);
    expect(r.journeys.find((x) => x.id === 'checkout').available).toBe(false); expect(r.recommended).toBe('browse');
  });
  it('inspected cart and checkout raise the recommended journey; no products means nothing can run', () => {
    const full = { ...base, selectors: sel({ productLinkSelector: 'a', addToCartSelector: '#add', cartItemSelector: '.i', cartPath: '/cart', checkoutSelector: '#co' }), cart: { inspected: true }, checkout: { inspected: true, fields: [1, 2] } };
    expect(deriveJourneys(full).recommended).toBe('checkout');
    expect(deriveJourneys({ ...base, products: [] }).recommended).toBeNull();
  });
});

describe('HTTP error rate is part of the verdict', () => {
  const run = (rate) => { const a = new Aggregator(); for (let i = 0; i < 10; i++) { a.ingest({ type: 'started', sessionId: `u${i}` }); a.ingest({ type: 'page_loaded', sessionId: `u${i}`, pageLoadMs: 400 }); a.ingest({ type: 'login_ok', sessionId: `u${i}`, loginResponseMs: 100, loginTotalMs: 800 }); }
    return { id: 'T', status: 'completed', users: 10, config: {}, workers: [], startedAt: 'a', endedAt: 'b', durationS: 1, snapshot: { ...a.snapshot(), series: [], http: { target: { requests: 100, errorRate: rate, status: {} } } } }; };
  it('PASS with a low error rate, FAIL (not PASS) with a high one, no check without request data', () => {
    expect(evaluate(run(1), cfg.thresholds).result).toBe('PASS');
    const bad = evaluate(run(21.2), cfg.thresholds); expect(bad.result).toBe('FAIL'); expect(bad.checks.find((c) => c.name === 'HTTP request error rate').status).toBe('fail');
    const none = run(1); none.snapshot.http = null; expect(evaluate(none, cfg.thresholds).checks.some((c) => c.name === 'HTTP request error rate')).toBe(false);
  });
});

import { parsePrice, eligiblePrice, PRICE_LIMIT_INR } from '../lib/price.js';
describe('COD price eligibility (strictly below ₹10,000)', () => {
  it('parses displayed prices in common formats', () => {
    expect(parsePrice('₹9,999')).toBe(9999); expect(parsePrice('₹10,000')).toBe(10000); expect(parsePrice('Price: ₹12.25')).toBe(12.25); expect(parsePrice('Rs. 1,499.50')).toBe(1499.5);
    expect(parsePrice('₹1471')).toBe(1471); expect(parsePrice('INR 25,000')).toBe(25000);
    expect(parsePrice('Free')).toBeNull(); expect(parsePrice('')).toBeNull(); expect(parsePrice(null)).toBeNull();
  });
  it('below ₹10,000 is eligible; exactly ₹10,000 and anything above is NOT', () => {
    expect(PRICE_LIMIT_INR).toBe(10000);
    for (const p of [1, 12.25, 1499, 9999, 9999.99]) expect(eligiblePrice(p), String(p)).toBe(true);
    for (const p of [10000, 10000.01, 10001, 25000, 1e6]) expect(eligiblePrice(p), String(p)).toBe(false);
  });
  it('an unreadable, zero, negative or non-numeric price is never eligible', () => {
    for (const p of [null, undefined, NaN, 0, -5, '9999', Infinity]) expect(eligiblePrice(p), String(p)).toBe(false);
  });
  it('the limit can be lowered but never raised above ₹10,000', () => {
    expect(eligiblePrice(4999, 5000)).toBe(true); expect(eligiblePrice(5000, 5000)).toBe(false);
    expect(eligiblePrice(10001, 20000)).toBe(false); expect(eligiblePrice(10000, 99999)).toBe(false); expect(eligiblePrice(9999, 99999)).toBe(true);
  });
});
