import { z } from 'zod';
import { SCENARIOS } from './scenarios.js';
import { codScenarioAllowed, codMaxUsers, COD_SCENARIO_ERROR } from '../lib/cod-policy.js';

const ctl = /[\u0000-\u001f\u007f]/;
const relPath = z.string().max(200).regex(/^\/[A-Za-z0-9\-._~\/%?=&]*$/, 'must be a relative path starting with /').refine((p) => !p.startsWith('//'), 'invalid path');
const sel = z.string().max(300).refine((s) => !ctl.test(s), 'invalid characters');

// A Playwright storage state saved after the approved tester signed in by hand (emailed code). Cookies/local storage only; never persisted or logged.
const storageStateSchema = z.object({
  cookies: z.array(z.object({ name: z.string().max(300), value: z.string().max(8000), domain: z.string().max(300).optional(), url: z.string().max(500).optional(), path: z.string().max(500).optional() }).passthrough()).max(200),
  origins: z.array(z.object({ origin: z.string().max(300), localStorage: z.array(z.object({ name: z.string().max(300), value: z.string().max(20000) })).max(200) }).passthrough()).max(20).default([]),
}).passthrough();

export const accountSchema = z.object({
  username: z.string().min(1).max(254).refine((s) => !ctl.test(s)),
  password: z.string().max(256).default(''),
  storageState: storageStateSchema.optional(),
  sessionFile: z.string().regex(/^[A-Za-z0-9][\w.-]{0,80}\.json$/).optional(),   // the name of the saved session this account came from (shown in the dashboard and report; never a path)
}).refine((a) => a.storageState || a.password.length > 0, { message: 'password is required unless a saved sign-in session (storageState) is provided', path: ['password'] });

const evidenceSchema = z.object({
  navLabel: z.string().min(1).max(60).refine((x) => !ctl.test(x), 'invalid characters').default('Electrical'),
  cartPath: relPath.default('/cart'),
  requireLogin: z.boolean().default(false),
  productLinkSelector: z.string().max(300).refine((x) => !ctl.test(x)).optional().or(z.literal('')),
  addToCartSelector: z.string().max(300).refine((x) => !ctl.test(x)).optional().or(z.literal('')),
}).strict();
const codSchema = z.object({
  navLabel: z.string().min(1).max(60).refine((x) => !ctl.test(x), 'invalid characters').default('Electrical'),
  maxPriceInr: z.number().int().min(1).max(10000).default(10000),   // the limit can be lowered, never raised above ₹10,000
  stagingApproved: z.boolean().default(false),
  cartPath: relPath.default('/cart'),
  testData: z.object({ name: z.string().max(80), phone: z.string().max(20), address: z.string().max(120), city: z.string().max(60), state: z.string().max(60), pin: z.string().max(12) }).partial().optional(),
}).strict();
const field = z.object({ selector: sel.refine((x) => x.length > 0), value: z.string().max(200) }).strict();
const opt = sel.optional().or(z.literal(''));
const shopSchema = z.object({
  depth: z.enum(['browse', 'cart', 'checkout', 'order']),
  categorySelector: opt,
  productLinkSelector: sel.refine((x) => x.length > 0, 'required'),
  productDetailSelector: opt, variantSelector: opt, quantitySelector: opt,
  quantityMin: z.number().int().min(1).max(20).default(1),
  quantityMax: z.number().int().min(1).max(20).default(1),
  priceSelector: opt,
  productsPerJourney: z.number().int().min(1).max(5).default(1),
  addToCartSelector: opt, addToCartSuccessSelector: opt,
  cartPath: relPath.optional().or(z.literal('')),
  cartLinkSelector: opt, cartItemSelector: opt, cartTotalSelector: opt,
  totalTolerancePct: z.number().min(0).max(50).default(0),
  checkoutSelector: opt, guestCheckoutSelector: opt,
  shippingFields: z.array(field).max(20).default([]),
  orderSummarySelector: opt,
  paymentFields: z.array(field).max(20).default([]),
  placeOrderSelector: opt, orderConfirmationSelector: opt,
  emailDomain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).default('example.test'),
  customer: z.record(z.enum(['firstName', 'lastName', 'phone', 'address', 'city', 'state', 'zip', 'country']), z.string().max(100)).default({}),
  requireLogin: z.boolean().default(false),
}).strict().refine((x) => x.quantityMax >= x.quantityMin, 'quantityMax must be >= quantityMin');

export function buildSchema(cfg) {
  return z.object({
    targetUrl: z.string().url().max(500),
    discoveryId: z.string().max(60).optional(),
    evidence: evidenceSchema.default({}),
    cod: codSchema.default({}),
    recording: z.enum(['off', 'sample', 'all']).default('off'),
    recordSample: z.number().int().min(1).max(50).default(3),
    liveView: z.boolean().default(true),
    thresholdLimits: z.object({ failurePct: z.number().min(0.1).max(50), p95Ms: z.number().min(500).max(60000), stepSize: z.number().int().min(1).max(100), minResults: z.number().int().min(1).max(100) }).partial().optional(),
    journey: z.enum(['login', 'shopping', 'evidence', 'cod']).default('login'),
    shop: shopSchema.optional(),
    sandboxConfirmed: z.boolean().optional(),
    scenario: z.enum(Object.keys(SCENARIOS)).default('custom'),
    loginMode: z.enum(['password', 'otp']).default('password'),
    otpSelector: sel.optional().or(z.literal('')),
    otpSubmitSelector: sel.optional().or(z.literal('')),
    signedOutSelector: sel.optional().or(z.literal('')),
    loginUrl: z.string().url().max(500).optional().or(z.literal('')),
    users: z.number().int().min(1).max(cfg.maxUsers),
    mode: z.enum(['headed', 'headless', 'distributed']),
    rampUpMinutes: z.number().min(0).max(120),
    durationMinutes: z.number().min(0.1).max(240),
    timeoutSeconds: z.number().min(5).max(120),
    loginPath: relPath.optional().or(z.literal('')),
    authenticatedPath: relPath.optional().or(z.literal('')),
    usernameSelector: sel.optional().or(z.literal('')),
    passwordSelector: sel.optional().or(z.literal('')),
    submitSelector: sel.optional().or(z.literal('')),
    successSelector: sel.optional().or(z.literal('')),
    failureSelector: sel.optional().or(z.literal('')),
    accounts: z.array(accountSchema).max(5000).default([]),
    authorized: z.literal(true, { errorMap: () => ({ message: 'You must confirm you are authorized to load test this site' }) }),
    confirmText: z.string().optional(),
  }).strict();
}

export function hostMatches(host, patterns) {
  const h = host.toLowerCase();
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** Returns {ok, url?, error?}. Only approved staging/test hosts are allowed. */
export function checkTarget(rawUrl, cfg) {
  let u;
  try { u = new URL(rawUrl); } catch { return { ok: false, error: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, error: 'Only http/https URLs are allowed' };
  if (u.username || u.password) return { ok: false, error: 'URL must not contain credentials' };
  if (!cfg.allowedHosts.length) return { ok: false, error: 'No approved target hosts configured (set ALLOWED_TARGET_HOSTS)' };
  if (!hostMatches(u.hostname, cfg.allowedHosts)) return { ok: false, error: `Host "${u.hostname}" is not in the approved staging/test host list` };
  if (hostMatches(u.hostname, cfg.productionHosts) && !cfg.allowProduction) return { ok: false, error: 'Host is marked as production; production testing is disabled' };
  return { ok: true, url: u };
}

/** COD order testing: approved staging + approved test accounts only, orders only on an explicitly enabled host, and never more users than the account list covers. */
function checkCod(d, cfg) {
  const e = [];
  if (!codScenarioAllowed(d.scenario)) e.push(`scenario: ${COD_SCENARIO_ERROR}`);
  const maxCod = codMaxUsers(cfg.maxCodUsers);
  if (d.users > maxCod) e.push(`users: COD order testing is limited to ${maxCod} users at a time (inventory and rate limits). Use fewer users.`);
  if (d.accounts.length === 0) return e;                       // no accounts: read-only readiness check, nothing can be ordered
  if (d.accounts.length < d.users) e.push(`accounts: not enough approved test accounts: ${d.users} users need ${d.users} different accounts but ${d.accounts.length} were provided. Stopped safely; add accounts or reduce the users.`);
  if (d.cod.stagingApproved !== true) e.push('cod.stagingApproved: confirm this is an approved STAGING environment with approved test accounts and test products before any order is placed');
  let h = ''; try { h = new URL(d.targetUrl).hostname; } catch { /* validated elsewhere */ }
  if (!hostMatches(h, cfg.orderHosts)) e.push(`Order placement is not enabled for host "${h}" (set ORDER_ALLOWED_HOSTS to the approved staging host)`);
  d.accounts.forEach((a, i) => {   // a saved session may only carry cookies / storage for the target site itself
    if (!a.storageState) return;
    const bad = (a.storageState.cookies || []).find((c) => { const dom = String(c.domain || '').replace(/^\./, '').toLowerCase(); if (!dom) { try { return new URL(c.url).hostname !== h; } catch { return true; } } return !(h === dom || h.endsWith('.' + dom)); });
    if (bad) e.push(`accounts[${i}].storageState: contains a cookie for "${bad.domain || bad.url}", which is not the target site "${h}". Save a session for the target site only.`);
    const badO = (a.storageState.origins || []).find((o) => { try { return new URL(o.origin).hostname !== h; } catch { return true; } });
    if (badO) e.push(`accounts[${i}].storageState: contains stored data for "${badO.origin}", which is not the target site "${h}".`);
  });
  return e;
}

const lvl = { browse: 0, cart: 1, checkout: 2, order: 3 };
/** The journey must be configured from the target site's real selectors; orders are gated twice (host list + explicit sandbox confirmation). */
function checkShop(d, cfg) {
  const e = [], sh = d.shop;
  if (!sh) return ['shop: journey configuration is required for the shopping journey'];
  const L = lvl[sh.depth];
  if (L >= 1) {
    if (!sh.addToCartSelector) e.push('shop.addToCartSelector is required to add products to the cart');
    if (!sh.cartItemSelector) e.push('shop.cartItemSelector is required to verify cart contents');
    if (!sh.cartPath && !sh.cartLinkSelector) e.push('shop: set cartPath or cartLinkSelector to open the cart');
  }
  if (L >= 2 && !sh.checkoutSelector) e.push('shop.checkoutSelector is required to reach checkout');
  if (L >= 3) {
    if (!sh.placeOrderSelector) e.push('shop.placeOrderSelector is required to place sandbox orders');
    if (!sh.orderConfirmationSelector) e.push('shop.orderConfirmationSelector is required to verify order confirmation');
    if (d.sandboxConfirmed !== true) e.push('sandboxConfirmed: confirm the target uses an approved test/sandbox payment environment before placing orders');
    let h = ''; try { h = new URL(d.targetUrl).hostname; } catch { /* validated elsewhere */ }
    if (!hostMatches(h, cfg.orderHosts)) e.push(`Order placement is not enabled for host "${h}" (set ORDER_ALLOWED_HOSTS to the sandbox staging host)`);
  }
  return e;
}

export function validateRequest(body, cfg) {
  // COD scenario rule first, so ANY scenario name (including ones that do not exist yet, e.g. penetration) gets the same clear refusal
  if (body && body.journey === 'cod' && !codScenarioAllowed(body.scenario)) return { ok: false, errors: [`scenario: ${COD_SCENARIO_ERROR}`] };
  const parsed = buildSchema(cfg).safeParse(body);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`) };
  const d = parsed.data;
  const errors = [];
  const t = checkTarget(d.targetUrl, cfg);
  if (!t.ok) errors.push(`targetUrl: ${t.error}`);
  const sc = SCENARIOS[d.scenario];
  // COD runs use their own 1-5 user range (checked in checkCod); every other journey keeps the scenario's normal limits
  if (d.journey !== 'cod' && (d.users < sc.min || d.users > sc.max)) errors.push(`users: scenario "${d.scenario}" requires ${sc.min === sc.max ? sc.min : `${sc.min}-${sc.max}`} users`);
  if (d.loginUrl) { const lu = checkTarget(d.loginUrl, cfg); if (!lu.ok) errors.push(`loginUrl: ${lu.error}`); }
  const needsAccounts = d.journey === 'login' || d.shop?.requireLogin || (d.journey === 'evidence' && d.evidence.requireLogin);
  if (needsAccounts && d.accounts.length < d.users) errors.push(`accounts: ${d.users} users need ${d.users} unique test accounts (got ${d.accounts.length})`);
  if (d.journey === 'shopping') errors.push(...checkShop(d, cfg));
  if (d.journey === 'cod') errors.push(...checkCod(d, cfg));
  if (d.recording !== 'off' && d.journey === 'shopping' && d.shop?.depth === 'order') errors.push('recording: disabled for sandbox-order runs (typed payment test details would be stored in the video)');
  const names = new Set(d.accounts.map((a) => a.username));
  if (names.size !== d.accounts.length) errors.push('accounts: usernames must be unique');
  if (d.users > 100 && d.confirmText !== `START ${d.users}`) errors.push(`confirmText: type "START ${d.users}" to confirm a run above 100 users`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, data: d };
}

/** Parse "username,password" CSV text (header optional). */
export function parseAccountsCsv(text) {
  const rows = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rows.length && /^username\s*,\s*password$/i.test(rows[0])) rows.shift();
  return rows.map((l) => { const i = l.indexOf(','); return { username: l.slice(0, i).trim(), password: l.slice(i + 1).trim() }; }).filter((a) => a.username && a.password);
}

export function buildDiscoverySchema() {
  return z.object({
    targetUrl: z.string().url().max(500),
    authorized: z.literal(true, { errorMap: () => ({ message: 'You must confirm you are authorized to inspect this site' }) }),
    maxCategories: z.number().int().min(1).max(60).default(12),
    maxProducts: z.number().int().min(1).max(20).default(6),
    maxPages: z.number().int().min(5).max(200).default(60),
    pageDelayMs: z.number().int().min(300).max(5000).default(800),
    timeoutSeconds: z.number().min(5).max(120).default(30),
    inspectCart: z.boolean().default(false),
    cartMutations: z.boolean().default(false),
    inspectCheckout: z.boolean().default(false),
    headed: z.boolean().default(false),
    authMode: z.enum(['none', 'otp', 'storageState']).default('none'),
    account: accountSchema.optional(),
    storageState: z.object({ cookies: z.array(z.record(z.any())).max(200).default([]), origins: z.array(z.record(z.any())).max(20).default([]) }).strict().optional(),
    login: z.object({ loginPath: relPath.optional().or(z.literal('')), usernameSelector: sel.optional().or(z.literal('')), submitSelector: sel.optional().or(z.literal('')), otpSelector: sel.optional().or(z.literal('')),
      otpSubmitSelector: sel.optional().or(z.literal('')), successSelector: sel.optional().or(z.literal('')), signedOutSelector: sel.optional().or(z.literal('')), authenticatedPath: relPath.optional().or(z.literal('')) }).strict().default({}),
  }).strict();
}

export function validateDiscovery(body, cfg) {
  const p = buildDiscoverySchema().safeParse(body);
  if (!p.success) return { ok: false, errors: p.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`) };
  const d = p.data, errors = [];
  const t = checkTarget(d.targetUrl, cfg); if (!t.ok) errors.push(`targetUrl: ${t.error}`);
  if ((d.cartMutations || d.inspectCheckout) && !d.inspectCart) errors.push('inspectCart must be enabled to inspect checkout or test cart controls');
  if (d.authMode === 'otp' && !d.account) errors.push('account: a staging test account (code in the password field) is required for authMode "otp"');
  if (d.authMode === 'storageState' && !d.storageState) errors.push('storageState: a saved browser session is required for authMode "storageState"');
  if (d.storageState) for (const c of d.storageState.cookies) { const dom = String(c.domain || '').replace(/^\./, ''); if (dom && t.ok && !(t.url.hostname === dom || t.url.hostname.endsWith('.' + dom))) errors.push(`storageState: cookie for foreign domain "${dom}" rejected`); }
  return errors.length ? { ok: false, errors } : { ok: true, data: d };
}
