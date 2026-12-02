// COD order + cancellation journey for ONE virtual user (one isolated browser context, one approved test account).
// SAFETY: it only ever (1) selects a product whose DISPLAYED price is strictly below ₹10,000, (2) selects Cash on Delivery and verifies that
// nothing else is selected, (3) cancels only the order it created itself (matched by its real order id). It never touches another order, never
// uses card/UPI/online payment, and never bypasses sign-in, OTP, CAPTCHA or Cloudflare. Nothing is assumed: every endpoint, order id and status
// comes from what the real browser observed. Each step is PASS / FAIL / BLOCKED / UNVERIFIED / SKIPPED, decided from backend responses plus
// real page state, never from a screenshot or a click alone.
import fs from 'node:fs';
import path from 'node:path';
import { performLogin, scrub, sleep, visible } from './session.js';
import { checkSignedIn, authStatus } from './auth-check.js';
import { cloudflareGate, cfEventPayload, CF_LABEL } from './cloudflare.js';
import { esc, idFromUrl, safeUrl, watchApi, readCartState, markChildCategories } from './kit.js';
import { parsePrice, eligiblePrice, PRICE_LIMIT_INR } from '../lib/price.js';

export const COD_STEPS = [['discovery', 'Product discovery'], ['eligibility', 'Product eligibility (price below ₹10,000)'], ['details', 'Product details'], ['add_to_cart', 'Add to Cart'], ['cod_available', 'COD availability'],
  ['place_order', 'COD order placement'], ['verify_order', 'Order verification (My Orders)'], ['cancel_order', 'Order cancellation'], ['verify_cancel', 'Cancellation verification']];
const LABEL = Object.fromEntries([['login', 'Sign in'], ...COD_STEPS]);
const ONLINE_GATEWAY = /razorpay|stripe|paytm|payu|phonepe|billdesk|ccavenue|cashfree|paypal|instamojo|juspay/i;
const maskEmail = (e) => String(e || '').replace(/^(.{2}).*(@.*)$/, '$1***$2');
import { codScenarioAllowed, COD_SCENARIO_ERROR } from '../lib/cod-policy.js';
import { classifyWidgetText, HV_LABEL } from '../lib/human-check.js';
class Halt extends Error { constructor(why) { super(why); this.why = why; } }

function findOrderId(node, depth = 0) { // walk the REAL response JSON for an order identifier; keys mentioning "order" win
  if (!node || depth > 4) return null;
  if (typeof node === 'object') {
    const entries = Object.entries(node); let generic = null;
    for (const [k, v] of entries) {
      if ((typeof v === 'string' || typeof v === 'number') && /^[A-Za-z0-9._-]{4,48}$/.test(String(v))) { if (/order.?(id|no|number|ref)|^orderId$/i.test(k)) return String(v); if (/^(id|number|reference|ref)$/i.test(k) && !generic) generic = String(v); }
    }
    for (const [, v] of entries) { if (v && typeof v === 'object') { const r = findOrderId(v, depth + 1); if (r) return r; } }
    return generic && depth <= 1 ? generic : null;
  }
  return null;
}

export async function runCodSession(browser, spec, cfg, emit, run) {
  const C = cfg.cod || {}, limit = Math.min(Number(C.maxPriceInr) || PRICE_LIMIT_INR, PRICE_LIMIT_INR), navLabel = C.navLabel || 'Electrical';
  const readiness = !!C.readiness, full = !!C.fullApproved && !readiness;       // full = approved staging + approved account: the only mode that may touch a cart or an order
  const ev = (type, data = {}) => emit({ t: Date.now(), sessionId: spec.id, type, ...data });
  const track = (p) => run.track && run.track(spec.id, p);
  const dir = run.evidenceDir(spec.id), t0 = Date.now();
  const man = { journey: 'cod', sessionId: spec.id, runId: cfg.runId, userId: spec.id, account: maskEmail(spec.username), mode: readiness ? 'readiness' : 'full', startedAt: new Date().toISOString(), endedAt: null,
    product: null, order: null, paymentMethod: null, orderStatus: null, apis: {}, steps: [], screenshots: [], notes: [], verdict: 'PENDING', cleanup: null, blockedReason: null };
  try { man.browser = `Chromium ${browser.version()}`; } catch { man.browser = 'Chromium'; }
  try { man.host = new URL(cfg.targetUrl).hostname; } catch { man.host = null; }
  if (spec.storageState) {   // which saved session this user runs with, and when it stops being valid (cookie contents are never recorded)
    const dom = (c) => { const d = String(c.domain || '').replace(/^\./, '').toLowerCase(); return !!d && !!man.host && (man.host === d || man.host.endsWith('.' + d)); };
    const ends = (spec.storageState.cookies || []).filter((c) => dom(c) && c.expires > 0 && c.expires * 1000 > Date.now()).map((c) => c.expires * 1000);
    man.session = { file: spec.sessionFile || null, expiresAt: ends.length ? new Date(Math.min(...ends)).toISOString() : null };
  }
  man.workerHost = (run.workerInfo && run.workerInfo.host) || null;
  const live = { mode: man.mode, steps: Object.fromEntries([['login', 'PENDING'], ...COD_STEPS.map(([id]) => [id, 'PENDING'])]), product: null, orderId: null, paymentMethod: null, orderStatus: null, apiMs: {}, error: null, shots: 0 };
  const JOURNEY = ['Opening Homepage', 'Clicking Electrical', 'Opening Parent Category', 'Selecting Child Category', 'Selecting Product', 'Opening Product Details', 'Adding Product to Cart', 'Verifying Cart', 'Opening Checkout', 'Selecting COD', 'Placing Test Order', 'Verifying Order', 'Opening My Orders', 'Cancelling Test Order', 'Verifying Cancelled Status'];
  live.journey = JOURNEY.map((label) => ({ label, status: 'WAITING', at: null }));
  const STAGE = { discovery: [1, 2, 3, 4], eligibility: [5], details: [6], add_to_cart: [7, 8], cod_available: [9, 10], place_order: [10, 11, 12], verify_order: [13], cancel_order: [14], verify_cancel: [15] };
  const J = (n, status) => { const j = live.journey[n - 1]; if (!j) return; j.status = status; j.at = Date.now(); pushLive(); };
  const jFrom = (st) => ({ PASS: 'PASS', FAIL: 'FAILED', BLOCKED: 'BLOCKED', UNVERIFIED: 'UNVERIFIED' }[st] || 'FAILED');
  if (!full) delete live.steps.login;
  const pushLive = () => track({ cod: JSON.parse(JSON.stringify(live)) });
  const keepStatus = {}; let context, page, video = null, current = 'discovery', cartUrl = null;
  ev('started');

  const settle = async () => { await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); await sleep(400); };
  async function shot(name) {
    if (!page) return null;
    const file = `${name}.png`;                                         // fixed names: product-details.png, cart-added.png, cod-checkout.png, order-placed.png, my-orders.png, order-cancelled.png
    try {
      await page.screenshot({ path: path.join(dir, file), type: 'png', timeout: 10000 });   // viewport only, taken NOW by this user's own browser
      const size = fs.statSync(path.join(dir, file)).size;
      man.screenshots = man.screenshots.filter((x) => x.file !== file);
      man.screenshots.push({ name, file, size, at: new Date().toISOString(), url: safeUrl(page.url()), runId: cfg.runId, userId: spec.id, productId: man.product && man.product.id, productName: man.product && man.product.name, orderId: man.order ? man.order.id : null, ...(size < 6000 ? { suspectBlank: true } : {}) });
      live.shots = man.screenshots.length; pushLive(); return file;
    } catch (e) { man.notes.push(`Screenshot "${name}" could not be captured: ${String(e.message).split('\n')[0]}`); return null; }
  }
  const setStep = (id, status, extra = {}) => {
    const rec = { id, label: LABEL[id], status, at: new Date().toISOString(), ...extra };
    const i = man.steps.findIndex((s) => s.id === id); if (i >= 0) man.steps[i] = rec; else man.steps.push(rec);
    live.steps[id] = status; if (status === 'FAIL' || status === 'UNVERIFIED' || status === 'BLOCKED') live.error = extra.error || extra.reason || live.error; keepStatus[id] = status; pushLive();
    const evName = { add_to_cart: 'add_to_cart', place_order: 'place_order', cancel_order: 'cancel_order' }[id];
    if (evName && extra.ms != null) ev('step', { step: evName, ms: extra.ms, ok: status === 'PASS', unverified: status === 'UNVERIFIED' });
    return rec;
  };
  const section = (s, a) => track({ section: s, action: a });
  /** Waits for a legitimate Cloudflare verification; if it does not succeed the journey is BLOCKED here with the exact reason. Never clicks, refreshes or retries. */
  const cfStop = async (resp, stepId) => {
    const cf = await cloudflareGate(page, { resp, cfg: cfg.cloudflare, signal: run.signal, onState: (s) => section('Cloudflare', `Verification: ${s.label}${s.manualWait ? ' (waiting for the authorized tester)' : ''}`) });
    if (cf.state !== 'none') { ev('cloudflare', cfEventPayload(cf, spec.id)); man.cloudflare = { state: cf.state, label: CF_LABEL[cf.state], ok: cf.ok, reason: cf.reason, message: cf.message, waitedMs: cf.waitedMs }; }
    if (!cf.ok) { await shot('error-cloudflare'); man.blockedReason = cf.message; setStep(stepId, 'BLOCKED', { reason: cf.message, details: `Cloudflare verification: ${CF_LABEL[cf.state]}` }); throw new Halt(stepId); }
  };
  const apiView = (a) => (a ? { method: a.method, url: a.url, status: a.status, ms: a.ms, requestBody: a.requestBody, responseBody: a.responseBody } : null);

  /** Look for the payment options actually offered, marking the COD control in the page so it can be clicked and nothing else. */
  const scanPayments = () => page.evaluate(() => {
    const COD = /cash on delivery|pay on delivery|\bcod\b/i, ONLINE = /upi|card|net ?banking|wallet|emi|razorpay|paytm|phonepe|gpay|credit|debit|pay online|online payment/i;
    document.querySelectorAll('[data-lt-cod]').forEach((x) => x.removeAttribute('data-lt-cod'));
    const out = [], seen = new Set();
    const consider = (el, label, input) => {
      const t = (label || '').replace(/\s+/g, ' ').trim(); if (!t || t.length > 90 || seen.has(t)) return;
      const kind = COD.test(t) ? 'cod' : ONLINE.test(t) ? 'online' : null; if (!kind) return; seen.add(t);
      const disabled = !!(input && input.disabled) || el.getAttribute('aria-disabled') === 'true' || el.disabled === true;
      // The REAL state wins: a radio input, or aria-checked / aria-selected. Class names are only a last resort for controls that expose no state at all.
      // (On pp.asuremart.com every payment card is a button[role=radio] with the SAME utility-CSS class string containing "checked"/"active",
      // so the old class test marked UPI, card, net banking and COD all as selected even though only COD had aria-checked="true".)
      const ariaState = el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected');
      const selected = input ? !!input.checked : ariaState != null ? ariaState === 'true' : /(^|\s)(selected|active|checked|is-selected|is-active)(\s|$)/.test(String(el.className || ''));
      if (kind === 'cod') el.setAttribute('data-lt-cod', '1');
      out.push({ label: t, kind, disabled, selected });
    };
    for (const r of document.querySelectorAll('input[type=radio]')) { const lab = r.closest('label') || (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)); consider(lab || r, (lab && lab.innerText) || r.value, r); }
    for (const el of document.querySelectorAll('[role=radio], [role=tab], [role=option], button, label')) { if (el.querySelector && el.querySelector('input[type=radio]')) continue; consider(el, el.innerText || el.getAttribute('aria-label'), null); }
    return out;
  });

  /** Failure-path diagnostics only (never used to decide anything): what each payment control really looks like, so a wrong match can be seen. */
  const payDiagnostics = () => page.evaluate(() => {
    const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const els = [...document.querySelectorAll('input[type=radio], [role=radio], [role=tab], [role=option], label, button')].filter((e) => /cash on delivery|pay on delivery|\bcod\b|upi|card|net ?banking|wallet|emi|pay online|online payment/i.test(e.innerText || e.getAttribute('aria-label') || e.value || '')).slice(0, 12);
    return els.map((e) => { const inp = e.matches('input') ? e : e.querySelector('input[type=radio]'); return { tag: e.tagName.toLowerCase(), role: e.getAttribute('role'), text: clip(e.innerText || e.getAttribute('aria-label') || e.value, 60), markedCod: e.hasAttribute('data-lt-cod'),
      input: inp ? { checked: inp.checked, disabled: inp.disabled, name: inp.name, value: inp.value } : null, ariaChecked: e.getAttribute('aria-checked'), ariaSelected: e.getAttribute('aria-selected'), className: clip(e.className, 120), html: clip(e.outerHTML, 300) }; });
  }).catch(() => []);

  /** Amounts the checkout page itself shows: labelled totals (Total / Grand total / Amount payable ...) and the "Place order - Rs N" button. A currency mark is required, so "Total 3 items" is never read as an amount. */
  const readCheckoutAmounts = () => page.evaluate(() => {
    const root = document.querySelector('main') || document.body, text = root.innerText || '', num = (s) => Number(String(s).replace(/,/g, '')), out = [];
    const re = /(grand\s*total|order\s*total|total\s*amount|total\s*payable|amount\s*payable|payable\s*amount|amount\s*to\s*pay|you\s*pay|to\s*pay|total)\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/gi;
    for (const m of text.matchAll(re)) out.push({ src: m[1].replace(/\s+/g, ' ').toLowerCase(), amount: num(m[2]) });
    for (const b of document.querySelectorAll('button, [role=button]')) { const m = (b.innerText || '').match(/^\s*(?:place|confirm|complete)[^\d₹]{0,30}(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i); if (m) out.push({ src: 'place-order button', amount: num(m[1]) }); }
    const n = text.match(/order summary[\s\S]{0,60}?(\d+)\s*items?/i) || text.match(/\b(\d+)\s*items?\b/i);
    return { amounts: out.filter((x) => Number.isFinite(x.amount)), items: n ? Number(n[1]) : null };
  }).catch(() => ({ amounts: [], items: null }));

  async function readProductPage() {
    // prices load asynchronously on single-page sites ("Loading price..."): wait until one is displayed before reading
    await page.waitForFunction(() => /(?:₹|Rs\.?|INR)\s*[\d,]+/.test(((document.querySelector('main') || document.body).innerText || '')), null, { timeout: 12000 }).catch(() => {});
    await sleep(500);
    return page.evaluate(() => {
      const main = document.querySelector('main') || document.body, text = main.innerText || '';
      const PRICE_ONLY = /^\s*(?:₹|Rs\.?|INR)\s*[\d,]+(?:\.\d+)?\s*$/;
      const cands = [...main.querySelectorAll('*')].filter((e) => e.offsetParent && PRICE_ONLY.test((e.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean).join('')) )
        .map((e) => ({ text: (e.innerText || '').replace(/\s+/g, ''), size: parseFloat(getComputedStyle(e).fontSize), depth: e.querySelectorAll('*').length, struck: /line-through/.test(getComputedStyle(e).textDecorationLine) || ['S', 'DEL'].includes(e.tagName) || !!e.closest('s, del, [class*="strike" i], [class*="line-through" i]') }))
        .filter((c) => !c.struck).sort((a, b) => b.size - a.size || a.depth - b.depth);
      const lines = text.split('\n').map((x) => x.trim());                       // a price line that is NOT the M.R.P. line (fallback when no price-only element exists)
      const fallback = lines.find((l, i) => PRICE_ONLY.test(l) && !/m\.?r\.?p/i.test(lines[i - 1] || '') && !/m\.?r\.?p/i.test(l));
      const add = [...document.querySelectorAll('button')].find((b) => /add to (cart|bag|basket)/i.test(b.innerText || ''));
      return { name: (document.querySelector('h1') || {}).innerText ? document.querySelector('h1').innerText.trim() : '', priceText: cands[0] ? cands[0].text : (fallback || null), priceSeen: cands.slice(0, 4).map((c) => c.text),
        inStock: /in stock/i.test(text) && !/out of stock|sold out|currently unavailable/i.test(text), canAdd: !!add && !add.disabled };
    });
  }

  async function scanListing() {
    const cards = await page.evaluate(() => {
      const seen = new Set(), out = [];
      for (const a of document.querySelectorAll('a[href*="/p/"]')) {
        if (seen.has(a.href)) continue; seen.add(a.href);
        let box = a, txt = ''; for (let i = 0; i < 6 && box; i++, box = box.parentElement) { txt = box.innerText || ''; if (/in stock|out of stock|sold out|unavailable/i.test(txt) && /₹|Rs\.?|INR/.test(txt)) break; }
        out.push({ href: a.href, name: (a.getAttribute('aria-label') || a.innerText || '').trim().split('\n')[0].replace(/\s*\(opens.*$/i, '').slice(0, 100), text: txt.replace(/\s+/g, ' ').slice(0, 260) });
      }
      return out.slice(0, 60);
    });
    return cards.map((c) => {
      const labelled = c.text.match(/Price:\s*((?:₹|Rs\.?|INR)\s*[\d,]+(?:\.\d+)?)/i);
      const price = parsePrice(labelled ? labelled[1] : c.text);
      const known = /in stock|out of stock|sold out|unavailable/i.test(c.text);
      return { href: c.href, name: c.name, listingPrice: price, stock: known ? /in stock/i.test(c.text) && !/out of stock|sold out|unavailable/i.test(c.text) : null };
    });
  }

  // ---------- cleanup of OUR OWN cart item when the journey stops before an order exists ----------
  async function cleanupCart() {
    if (!man.product || !full) return;
    try {
      let c = await readCartState(page, { cartUrl, pid: man.product.id, name: man.product.name, settle });
      if (!c.present) { man.cleanup = { status: 'PASS', note: 'Nothing to clean up: the test product is not in the cart.' }; return; }
      if (!c.removeFound) { man.cleanup = { status: 'FAILED', note: 'The test product may remain in the test cart (no Remove control found).' }; return; }
      const w = watchApi(page, ['DELETE', 'POST', 'PATCH', 'PUT'], /cart|basket|bag/i);
      await page.locator('[data-lt-remove="1"]').first().click(); await w.first(); w.stop(); await sleep(700);
      c = await readCartState(page, { cartUrl, pid: man.product.id, name: man.product.name, settle });
      man.cleanup = c.present ? { status: 'FAILED', note: 'The test product may remain in the test cart.' } : { status: 'PASS', note: 'The test product was removed from the test cart.' };
    } catch (e) { man.cleanup = { status: 'FAILED', note: `Cart cleanup failed (${String(e.message).split('\n')[0]}). The test product may remain in the test cart.` }; }
  }

  function verdictOf() {
    const st = Object.values(keepStatus);
    if (readiness && !st.includes('FAIL') && !st.includes('UNVERIFIED')) return 'BLOCKED';   // a readiness check never claims a pass
    if (st.includes('FAIL')) return 'FAIL';
    if (st.includes('UNVERIFIED')) return 'UNVERIFIED';
    if (st.includes('BLOCKED')) return 'BLOCKED';
    return COD_STEPS.every(([id]) => keepStatus[id] === 'PASS') && (!full || keepStatus.login === 'PASS') ? 'PASS' : 'UNVERIFIED';
  }

  async function finish() {
    for (const [id] of COD_STEPS) if (!man.steps.find((s) => s.id === id)) { const why = man.blockedReason || 'Not attempted because an earlier step did not pass.'; man.steps.push({ id, label: LABEL[id], status: 'SKIPPED', at: new Date().toISOString(), reason: why }); live.steps[id] = 'SKIPPED'; }
    man.steps.sort((a, b) => ['login', ...COD_STEPS.map((s) => s[0])].indexOf(a.id) - ['login', ...COD_STEPS.map((s) => s[0])].indexOf(b.id));
    if (man.order && man.order.id && keepStatus.verify_cancel !== 'PASS') man.cleanup = { status: keepStatus.cancel_order === 'FAIL' || keepStatus.verify_cancel === 'FAIL' ? 'FAILED' : 'UNVERIFIED', note: `Test order ${man.order.id} may still be ACTIVE and must be cancelled manually.` };
    man.verdict = verdictOf(); man.endedAt = new Date().toISOString();
    man.orderStatus = live.orderStatus; man.paymentMethod = live.paymentMethod;
    const bad = man.steps.find((s) => s.status === 'FAIL') || man.steps.find((s) => s.status === 'UNVERIFIED') || man.steps.find((s) => s.status === 'BLOCKED');
    const message = bad ? scrub(`${bad.label}: ${bad.error || bad.reason || bad.details || bad.status}`, spec) : '';
    const place = keepStatus.place_order, vo = keepStatus.verify_order, canc = keepStatus.cancel_order, vc = keepStatus.verify_cancel;
    if (man.verdict === 'PASS') ev('journey_ok', { journeyMs: Date.now() - t0, ordered: true });
    else if (man.verdict === 'FAIL') ev('journey_failed', { category: 'functional_failure', step: bad ? bad.id : 'journey', message });
    else if (man.verdict === 'UNVERIFIED') ev('journey_unverified', { step: bad ? bad.id : 'journey', message });
    else ev('journey_blocked', { step: bad ? bad.id : 'journey', message: man.blockedReason || message });
    for (const n of (STAGE[current] || [])) { const j = live.journey[n - 1]; if (j && j.status === 'RUNNING') { j.status = jFrom(keepStatus[current]); j.at = Date.now(); } }
    ev('cod_done', { verdict: man.verdict, mode: man.mode, orderOk: place === 'PASS' && vo === 'PASS', orderFail: place === 'FAIL' || vo === 'FAIL', cancelOk: canc === 'PASS' && vc === 'PASS', cancelFail: canc === 'FAIL' || vc === 'FAIL',
      eligibilityBlocked: keepStatus.eligibility === 'BLOCKED', orderMs: man.apis.order ? man.apis.order.ms : null, cancelMs: man.apis.cancel ? man.apis.cancel.ms : null, addMs: man.apis.add ? man.apis.add.ms : null, journeyMs: Date.now() - t0,
      product: man.product && man.product.name, price: man.product && man.product.priceInr, orderId: man.order && man.order.id });
    run.evidenceDone && run.evidenceDone(spec.id, man);
    live.error = man.verdict === 'PASS' ? null : (message || man.blockedReason); pushLive();
    track({ status: man.verdict === 'FAIL' ? 'failed' : 'finished', action: `COD journey ${man.verdict}`, error: man.verdict === 'PASS' ? null : live.error });
  }

  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...(spec.storageState ? { storageState: spec.storageState } : {}), ...(run.contextOptions ? run.contextOptions(spec) : {}) });
    page = await context.newPage();
    if (run.register) run.register(spec.id, page, context);
    if (spec.record) video = page.video();
    page.setDefaultTimeout(cfg.timeoutMs); page.setDefaultNavigationTimeout(cfg.timeoutMs);
    cartUrl = new URL(C.cartPath || '/cart', cfg.targetUrl).toString();
    track({ status: 'running', section: 'Starting', action: 'Browser started', error: null }); pushLive();
    // the worker refuses on its own, whatever it was sent: no website page is loaded, nothing is carted, ordered or cancelled
    if (!codScenarioAllowed(C.scenario)) { man.blockedReason = `${COD_SCENARIO_ERROR} This run's scenario is "${C.scenario || 'not set'}".`; setStep('discovery', 'BLOCKED', { reason: man.blockedReason }); throw new Halt('discovery'); }
    if (readiness) { man.blockedReason = 'No approved staging test account was provided, and no saved sign-in session was selected or uploaded. Readiness check only: no cart, checkout or order action is performed. Being signed in to the website in your normal Chrome/Edge does not count: the test browser is a separate browser with its own empty cookie jar, and cookies are never copied from your normal browser. Sign in once yourself in the test browser (node scripts/save-session.mjs <site-url> session-1.json), select that saved session in the dashboard, then run again.'; man.notes.push(man.blockedReason); }

    // ---- sign-in with this user's OWN approved account (never bypassed) ----
    if (full) {
      current = 'login'; section('Login', "Signing in with this user's approved test account");
      await cfStop(await page.goto(cfg.targetUrl, { waitUntil: 'load' }), 'login'); await settle();   // sign-in starts from the homepage (the login link is found there)
      let lr;
      if (spec.storageState) {   // the approved tester signed in themselves (emailed code); automation never signs in or bypasses anything
        const tAuth = Date.now(); const auth = await checkSignedIn(page, { targetUrl: cfg.targetUrl, timeoutMs: Math.max(cfg.timeoutMs, 20000) });   // the REAL page state decides, before anything is added to a cart
        const expiredN = (spec.storageState.cookies || []).filter((c) => c.expires > 0 && c.expires * 1000 < Date.now()).length;
        const authCode = authStatus(auth, { expiredCookies: expiredN });
        man.auth = { status: authCode, state: auth.state, reason: auth.reason, evidence: auth.evidence, checkedAt: new Date().toISOString(), page: auth.finalPath, session: 'saved session (contents never logged)' };
        if (auth.state !== 'valid') {
          await shot('error-login'); man.blockedReason = `Authentication was not confirmed (${authCode}): ${auth.reason}`;
          setStep('login', auth.state === 'unverified' ? 'UNVERIFIED' : 'BLOCKED', { reason: man.blockedReason, details: `sign-in check: ${authCode}` }); throw new Halt('login');
        }
        setStep('login', 'PASS', { ms: Date.now() - tAuth, details: `SIGNED_IN: signed-in session verified from the real page state. ${auth.evidence.join('; ')}.` });
        lr = { ok: true, loginTotalMs: 0 };
      } else { lr = await performLogin(page, spec, { ...cfg }, () => {}); if (lr.cloudflare) ev('cloudflare', cfEventPayload(lr.cloudflare, spec.id)); }
      if (!lr.ok) {
        await shot('error-login');
        setStep('login', lr.category === 'bot_protection' ? 'BLOCKED' : 'FAIL', { error: scrub(lr.message, spec), category: lr.category, ...(lr.category === 'bot_protection' ? { reason: lr.message } : {}) });
        if (lr.category === 'bot_protection') man.blockedReason = 'Cloudflare/bot protection blocked sign-in. It is never bypassed: allow the test machine or use a staging setup without the challenge.';
        throw new Halt('login');
      }
      if (!spec.storageState) setStep('login', 'PASS', { ms: lr.loginTotalMs });
    }

    // ---- 1. product discovery: homepage -> Electrical -> parent -> child categories ----
    current = 'discovery'; live.steps.discovery = 'RUNNING'; pushLive(); section('Homepage', 'Opening the homepage');
    let t = Date.now(); J(1, 'RUNNING'); const r0 = await page.goto(cfg.targetUrl, { waitUntil: 'load' }); await cfStop(r0, 'discovery'); await settle();
    if (!r0 || r0.status() >= 400) { await shot('error-discovery'); setStep('discovery', 'FAIL', { error: `Homepage returned HTTP ${r0 ? r0.status() : 'no response'}` }); throw new Halt('discovery'); }
    ev('step', { step: 'homepage', ms: Date.now() - t, ok: true, nav: true }); J(1, 'PASS'); J(2, 'RUNNING');
    const menu = page.locator('nav a, header a').filter({ hasText: new RegExp(`^\\s*${esc(navLabel)}\\s*$`, 'i') }).first();
    if (!(await menu.count()) || !(await visible(menu))) { await shot('error-discovery'); setStep('discovery', 'FAIL', { error: `The "${navLabel}" menu item was not found` }); throw new Halt('discovery'); }
    section('Category', `Opening ${navLabel}`); const homeUrl = page.url(); t = Date.now(); await menu.click();
    await page.waitForURL((u) => u.toString() !== homeUrl, { timeout: cfg.timeoutMs }).catch(() => {}); await page.waitForLoadState('load'); await settle();
    await page.waitForFunction((l) => { const h = ((document.querySelector('h1') || {}).innerText || '').trim(); return new RegExp('^\\s*' + l + '\\s*$', 'i').test(h) || document.querySelectorAll('a[href*="/p/"]').length > 0; }, esc(navLabel), { timeout: Math.min(cfg.timeoutMs, 12000) }).catch(() => {});
    await settle(); const parentUrl = page.url();
    if (parentUrl === homeUrl) { await shot('error-discovery'); setStep('discovery', 'FAIL', { error: `Clicking "${navLabel}" did not open a new page` }); throw new Halt('discovery'); }
    ev('step', { step: 'category', ms: Date.now() - t, ok: true, nav: true }); J(2, 'PASS'); J(3, 'RUNNING');
    // the sidebar facet renders late on single-page sites: retry a few times before settling for ordinary category links
    let children = await markChildCategories(page, 5);
    for (let k = 0; k < 4 && children.via !== 'facet'; k++) { await sleep(1500); children = await markChildCategories(page, 5); }
    J(3, 'PASS'); J(4, 'RUNNING');
    const pool = [], explored = [];
    const tryScan = async (label) => {
      await page.locator('a[href*="/p/"]').first().waitFor({ state: 'visible', timeout: Math.min(cfg.timeoutMs, 12000) }).catch(() => {}); await settle();
      const cards = await scanListing(); const el = cards.filter((c) => c.stock !== false && eligiblePrice(c.listingPrice, limit));
      explored.push({ category: label, products: cards.length, eligible: el.length, priceAtOrAboveLimit: cards.filter((c) => c.listingPrice != null && c.listingPrice >= limit).length, outOfStock: cards.filter((c) => c.stock === false).length, priceUnreadable: cards.filter((c) => c.listingPrice == null).length });
      return { cards, el };
    };
    let chosenChild = null, scan = null;
    section('Category', 'Exploring child categories');
    if (!children.length) { scan = await tryScan(`${navLabel} (no child categories found, using the parent list)`); pool.push(...scan.cards); chosenChild = navLabel; }
    for (let ci = 0; ci < Math.min(3, children.length) && !(scan && scan.el.length); ci++) {
      if (ci > 0) { await page.goto(parentUrl, { waitUntil: 'load' }); await settle(); children = await markChildCategories(page, 5); for (let k = 0; k < 3 && children.via !== 'facet'; k++) { await sleep(1200); children = await markChildCategories(page, 5); } if (!children[ci]) break; }
      const name = children[ci].name; t = Date.now(); const before = page.url();
      await page.locator(`[data-lt-child="${ci}"]`).first().click(); await page.waitForURL((u) => u.toString() !== before, { timeout: 8000 }).catch(() => {}); await page.waitForLoadState('load'); await settle();
      scan = await tryScan(name); pool.push(...scan.cards); chosenChild = name; ev('step', { step: 'listing', ms: Date.now() - t, ok: true, nav: true });
    }
    const totalSeen = explored.reduce((n, e) => n + e.products, 0); J(4, totalSeen ? 'PASS' : 'FAILED');
    setStep('discovery', explored.length && totalSeen ? 'PASS' : 'FAIL', { details: `Explored ${explored.length} child categor${explored.length === 1 ? 'y' : 'ies'}: ${explored.map((e) => `${e.category} (${e.products} products, ${e.eligible} eligible)`).join('; ')}`, explored, ...(totalSeen ? {} : { error: 'No products were found in the explored categories' }) });
    if (!totalSeen) { await shot('error-discovery'); throw new Halt('discovery'); }

    // ---- 2. eligibility: DISPLAYED price strictly below ₹10,000 and in stock ----
    current = 'eligibility'; live.steps.eligibility = 'RUNNING'; pushLive(); section('Product list', 'Checking prices against the ₹10,000 limit'); J(5, 'RUNNING');
    const eligible = pool.filter((c) => c.stock !== false && eligiblePrice(c.listingPrice, limit));
    const rejected = []; let chosen = null, info = null;
    const excl = pool.filter((c) => c.listingPrice != null && c.listingPrice >= limit).length;
    for (let k = 0; k < Math.min(5, eligible.length) && !chosen; k++) {
      const c = eligible[(spec.index + k) % eligible.length];                       // spread users over different products
      await page.goto(c.href, { waitUntil: 'load' }); await settle();
      await page.locator('h1').first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
      const pi = await readProductPage(), price = parsePrice(pi.priceText), id = idFromUrl(c.href);
      if (price == null) { rejected.push(`${pi.name || c.name}: displayed price could not be read`); continue; }
      if (!eligiblePrice(price, limit)) { rejected.push(`${pi.name || c.name}: displayed price ₹${price} is not below ₹${limit} (listing said ₹${c.listingPrice})`); continue; }
      if (!pi.inStock || !pi.canAdd) { rejected.push(`${pi.name || c.name}: not in stock / Add to cart unavailable`); continue; }
      chosen = c; info = { ...pi, price, id };
    }
    if (!chosen) {
      const reason = `No in-stock product priced below ₹${limit} could be verified. Seen: ${pool.length} products, ${excl} priced at or above ₹${limit}, ${pool.filter((c) => c.stock === false).length} out of stock, ${pool.filter((c) => c.listingPrice == null).length} with an unreadable price${rejected.length ? `. Rejected after opening: ${rejected.join('; ')}` : ''}.`;
      man.blockedReason = reason; await shot('eligibility-blocked'); setStep('eligibility', 'BLOCKED', { reason, rejected }); throw new Halt('eligibility');
    }
    J(5, 'PASS');
    man.product = { id: info.id, name: info.name || chosen.name, priceInr: info.price, priceText: info.priceText, listingPrice: chosen.listingPrice, availability: 'In stock', url: safeUrl(chosen.href), limitInr: limit, category: chosenChild };
    live.product = { name: man.product.name, priceInr: man.product.priceInr, id: man.product.id }; pushLive();
    setStep('eligibility', 'PASS', { details: `"${man.product.name}" is displayed at ₹${info.price}, strictly below ₹${limit}${chosen.listingPrice !== info.price ? ` (listing showed ₹${chosen.listingPrice})` : ''}; ${excl} product(s) at or above the limit were never selected`, rejected,
      checks: [{ name: 'Displayed price below ₹10,000', status: 'PASS', detail: `₹${info.price}` }, { name: 'In stock', status: 'PASS' }] });

    // ---- 3. product details evidence ----
    current = 'details'; section('Product page', `Viewing "${man.product.name}"`); J(6, 'RUNNING');
    const dchecks = [{ name: 'Product name', status: man.product.name ? 'PASS' : 'FAILED', detail: man.product.name }, { name: 'Product ID', status: man.product.id ? 'PASS' : 'UNVERIFIED', detail: man.product.id || 'no id in the address' },
      { name: 'Displayed price', status: 'PASS', detail: `₹${info.price} (${info.priceText})` }, { name: 'Availability', status: 'PASS', detail: 'In stock, Add to cart enabled' }];
    const dshot = await shot('product-details');
    setStep('details', dchecks.some((c) => c.status === 'FAILED') ? 'FAIL' : dchecks.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS', { checks: dchecks, screenshots: [dshot], product: man.product });
    J(6, keepStatus.details === 'PASS' ? 'PASS' : jFrom(keepStatus.details));
    if (readiness) throw new Halt('readiness');
    if (keepStatus.details !== 'PASS') throw new Halt('details');

    // ---- 4. add to cart: real backend call + the user's real cart ----
    current = 'add_to_cart'; live.steps.add_to_cart = 'RUNNING'; pushLive(); section('Product page', 'Adding the product to the cart'); J(7, 'RUNNING');
    const wa = watchApi(page, ['POST', 'PUT', 'PATCH'], /cart|basket|bag/i);
    await page.locator('button:visible:has-text("Add to cart")').first().click(); const addApi = await wa.first(); wa.stop(); await sleep(500);
    man.apis.add = addApi ? apiView(addApi) : null; live.apiMs.add = addApi ? addApi.ms : null;
    if (!addApi) { await shot('error-add-to-cart'); setStep('add_to_cart', 'FAIL', { error: 'No cart request reached the backend after clicking Add to cart' }); throw new Halt('add_to_cart'); }
    const achecks = [{ name: 'Backend response successful', status: addApi.status >= 200 && addApi.status < 300 ? 'PASS' : 'FAILED', detail: `${addApi.method} ${addApi.path} -> HTTP ${addApi.status} in ${addApi.ms} ms` }];
    if (achecks[0].status === 'FAILED') { await shot('error-add-to-cart'); setStep('add_to_cart', 'FAIL', { api: apiView(addApi), checks: achecks, error: `Add to cart was rejected: HTTP ${addApi.status}` }); throw new Halt('add_to_cart'); }
    const payload = `${addApi.rawRequest} ${addApi.rawResponse}`;
    achecks.push(man.product.id && payload.includes(man.product.id) ? { name: 'Correct product identifier in the request/response', status: 'PASS', detail: man.product.id } : { name: 'Correct product identifier in the request/response', status: 'INFO', detail: 'not present in the API payload; identity is confirmed through the cart' });
    J(7, 'PASS'); J(8, 'RUNNING');
    section('Cart', "Checking this user's cart");
    const cart = await readCartState(page, { cartUrl, pid: man.product.id, name: man.product.name, settle }); const cshot = await shot('cart-added');
    achecks.push(cart.present ? { name: "Product visible in this user's cart", status: 'PASS', detail: `cart shows "${man.product.name}"` } : cart.recognized && !cart.signin ? { name: "Product visible in this user's cart", status: 'FAILED', detail: 'the backend said OK but the product is NOT in the cart' } : { name: "Product visible in this user's cart", status: 'UNVERIFIED', detail: cart.signin ? 'the cart asks to sign in' : 'the cart layout could not be interpreted' });
    if (cart.present) achecks.push({ name: 'Cart quantity of this product', status: 'INFO', detail: cart.qty == null ? 'not shown in a readable form (any quantity is allowed; the checkout total decides)' : "cart quantity " + cart.qty + " (any quantity is allowed; the checkout total decides)" });
    const real = achecks.filter((c) => c.status !== 'INFO'), ast = real.some((c) => c.status === 'FAILED') ? 'FAIL' : real.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS';
    setStep('add_to_cart', ast, { ms: addApi.ms, api: apiView(addApi), checks: achecks, screenshots: [cshot], ...(ast === 'FAIL' ? { error: achecks.filter((c) => c.status === 'FAILED').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
    J(8, jFrom(ast));
    if (ast !== 'PASS') { await cleanupCart(); throw new Halt('add_to_cart'); }

    // ---- 5. checkout: is Cash on Delivery offered? ----
    current = 'cod_available'; live.steps.cod_available = 'RUNNING'; pushLive(); section('Checkout', 'Opening checkout and looking for Cash on Delivery'); J(9, 'RUNNING');
    await page.goto(cartUrl, { waitUntil: 'load' }); await settle();
    const co = page.locator('a, button, [role=button]').filter({ hasText: /checkout|proceed to (checkout|pay)/i }).first();
    if (!(await co.count())) { await shot('error-checkout'); setStep('cod_available', 'UNVERIFIED', { error: 'No checkout button was found in the cart' }); await cleanupCart(); throw new Halt('cod_available'); }
    await co.click(); await page.waitForLoadState('load'); await settle(); await sleep(600);
    if (/sign-?in|log-?in/i.test(page.url())) { await shot('error-checkout'); setStep('cod_available', 'UNVERIFIED', { error: 'Checkout redirected to sign-in' }); await cleanupCart(); throw new Halt('cod_available'); }
    J(9, 'PASS'); J(10, 'RUNNING');
    const methods = await scanPayments(); const codOpt = methods.find((m) => m.kind === 'cod');
    if (!codOpt) { man.blockedReason = `Cash on Delivery is not offered at checkout (payment options seen: ${methods.map((m) => m.label).join(', ') || 'none recognised'}). No other payment method is ever used.`; await shot('cod-unavailable'); setStep('cod_available', 'BLOCKED', { reason: man.blockedReason, paymentOptions: methods }); await cleanupCart(); throw new Halt('cod_available'); }
    if (codOpt.disabled) { man.blockedReason = 'Cash on Delivery is shown but disabled for this order.'; await shot('cod-unavailable'); setStep('cod_available', 'BLOCKED', { reason: man.blockedReason, paymentOptions: methods }); await cleanupCart(); throw new Halt('cod_available'); }
    setStep('cod_available', 'PASS', { details: `COD is offered and enabled. Other options seen (never used): ${methods.filter((m) => m.kind !== 'cod').map((m) => m.label).join(', ') || 'none'}`, paymentOptions: methods });

    // ---- 6. select COD ONLY, then place the order. Hard gates: approved + price verified + COD verified ----
    current = 'place_order'; live.steps.place_order = 'RUNNING'; pushLive(); section('Checkout', 'Selecting Cash on Delivery');
    if (!full || !eligiblePrice(man.product.priceInr, limit)) throw new Error('Safety gate: order placement requires approval and a verified price below the limit');
    // fill ONLY empty required address/contact fields with test data (never payment fields)
    const td = { name: 'Test Customer', phone: '5550100000', address: '1 Test Street', city: 'Testville', state: 'Test State', pin: '000000', ...(C.testData || {}) };
    const fields = await page.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=submit]):not([type=button]), textarea')].filter((e) => e.offsetParent && !e.value)
      .map((e, i) => { e.setAttribute('data-lt-fill', String(i)); const lab = (e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) || e.closest('label'); return { i, hint: `${e.getAttribute('aria-label') || ''} ${e.name || ''} ${e.placeholder || ''} ${(lab && lab.innerText) || ''} ${e.autocomplete || ''}`.toLowerCase(), required: e.required }; }));
    for (const f of fields) {
      if (/card|cvv|cvc|expir|upi|vpa|bank|account|ifsc|otp|code|password|coupon|promo|gift/.test(f.hint)) continue;
      const v = /phone|mobile|tel/.test(f.hint) ? td.phone : /pin|zip|postal/.test(f.hint) ? td.pin : /city|town/.test(f.hint) ? td.city : /state|province/.test(f.hint) ? td.state : /address|street|line/.test(f.hint) ? td.address : /name/.test(f.hint) ? td.name : null;
      if (v) await page.locator(`[data-lt-fill="${f.i}"]`).first().fill(v);
    }
    await page.locator('[data-lt-cod="1"]').first().click(); await sleep(500);
    const after = await scanPayments(), sel = after.filter((m) => m.selected);
    const codOnly = after.some((m) => m.kind === 'cod' && m.selected) && sel.every((m) => m.kind === 'cod');
    const cshot2 = await shot('cod-checkout');
    if (!codOnly) { man.checkout = { payment: { status: 'UNVERIFIED', detail: 'COD could not be confirmed as the only selected payment method' }, verification: { status: 'NOT_REACHED' }, button: { status: 'NOT_REACHED' } }; setStep('place_order', 'UNVERIFIED', { reason: 'COD could not be confirmed as the ONLY selected payment method, so no order was placed.', checks: [{ name: 'Only COD selected', status: 'UNVERIFIED', detail: sel.map((m) => m.label).join(', ') || 'nothing appears selected' }], paymentOptions: after, paymentDiagnostics: await payDiagnostics(), screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    live.paymentMethod = 'COD'; J(10, 'PASS'); man.checkout = { payment: { status: 'PASS', detail: 'Cash on delivery is the only selected payment method (read from the real checked / aria-checked state of each option)' }, verification: { status: 'NOT_REACHED' }, button: { status: 'NOT_REACHED' } };
    // Checkout orders EVERYTHING in the cart, so the TOTAL of the whole order decides, never one product's price: several products and any quantities are fine,
    // but the order total must be strictly below the limit. If no total can be read from the checkout page, nothing is ordered.
    const sum = await readCheckoutAmounts();
    const totalInr = sum.amounts.length ? Math.max(...sum.amounts.map((x) => x.amount)) : null;   // several amounts may be shown (subtotal, total, button): the HIGHEST one is used, so doubt can only block
    man.cartSummary = { items: sum.items, totalInr, amountsSeen: sum.amounts, limitInr: limit };
    man.notes.push("Checkout summary: " + (sum.items != null ? sum.items + " item(s), " : "number of items not shown, ") + (totalInr != null ? "order total ₹" + totalInr : "no readable total") + " (amounts seen: " + (sum.amounts.map((x) => x.src + " ₹" + x.amount).join('; ') || 'none') + ").");
    if (totalInr == null) { man.blockedReason = 'The order total could not be read from the checkout page, so it cannot be verified as below ₹' + limit + '. No order was placed.'; await shot('total-unverified'); setStep('place_order', 'BLOCKED', { reason: man.blockedReason, checks: [{ name: 'Order total below ₹' + limit, status: 'BLOCKED', detail: 'no total amount found on the checkout page' }], screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    if (totalInr >= limit) { man.blockedReason = 'The checkout total ₹' + totalInr + ' is not below ₹' + limit + ', so no order was placed.'; await shot('total-too-high'); setStep('place_order', 'BLOCKED', { reason: man.blockedReason, checks: [{ name: 'Order total below ₹' + limit, status: 'BLOCKED', detail: '₹' + totalInr + (sum.items != null ? ' for ' + sum.items + ' item(s)' : '') }], screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    // the real button reads "Place order · ₹N" once COD is selected; while it says "Pay ..." it is the ONLINE payment button and is never clicked
    const btn = page.locator('button, [role=button]').filter({ hasText: /^\s*(place (your )?order|confirm (your )?order|place cod order|complete order)\b/i }).filter({ hasNotText: /^\s*pay\b/i }).first();
    if (!(await btn.count())) { setStep('place_order', 'UNVERIFIED', { reason: 'No "Place order" button was found (a "Pay" button is never used), so no order was placed.', screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    // ---- Human verification ("Verify you are human") and the Place order button ----
    // This tool NEVER clicks, solves, scripts or bypasses the check, and never force-enables the button. It only WATCHES: it reads the widget's own status text, keeps the check and the
    // button in view for the tester, and waits. Invisible browsers wait briefly (a self-completing check may finish); Visible windows wait up to the Cloudflare manual time.
    // The widget lives in a cross-origin iframe inside a CLOSED shadow root, which document.querySelector cannot see (the real site proved it): the browser's frame list is used first.
    const manualOk = !!(cfg.cloudflare && cfg.cloudflare.manual), manualMs = Number(cfg.cloudflare && cfg.cloudflare.manualMs) || 5 * 60000;
    const widgetFrame = () => page.frames().find((f) => /challenges\.cloudflare\.com/i.test(f.url())) || null;
    const widgetInDom = () => page.evaluate(() => !!document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, [data-sitekey]') || /verify you are human/i.test(document.body.innerText || '')).catch(() => false);
    const widgetShowing = async () => !!widgetFrame() || await widgetInDom();
    const widgetState = async () => {
      const f = widgetFrame(); if (!f) return { state: (await widgetInDom()) ? 'waiting' : 'none', text: '' };
      const text = (await f.locator('body').innerText({ timeout: 1500 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 120);   // reading only
      return { state: classifyWidgetText(text), text };
    };
    // what else could keep the button disabled: empty required fields, invalid fields, visible validation messages
    const inspectBlockers = () => page.evaluate(() => {
      const vis = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
      const name = (e) => { const l = (e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) || e.closest('label'); return ((l && l.innerText) || e.getAttribute('aria-label') || e.placeholder || e.name || e.id || 'unnamed field').replace(/\s+/g, ' ').trim().slice(0, 60); };
      const fields = [];
      for (const e of document.querySelectorAll('input, select, textarea')) {
        if (!vis(e) || e.disabled || e.type === 'hidden' || e.type === 'radio') continue;
        const req = e.required || e.getAttribute('aria-required') === 'true', empty = e.type === 'checkbox' ? !e.checked : !String(e.value || '').trim();
        if (req && empty) fields.push(name(e) + ' (required, empty)'); else if (e.getAttribute('aria-invalid') === 'true') fields.push(name(e) + ' (invalid)');
      }
      const messages = [...document.querySelectorAll('[role=alert], .error, [class*="error" i]')].filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 140);
      return { fields: [...new Set(fields)].slice(0, 8), messages: [...new Set(messages)].slice(0, 4) };
    }).catch(() => ({ fields: [], messages: [] }));
    const widget = await widgetShowing(), waitMs = widget && manualOk ? manualMs : 12000, tWait = Date.now();
    const hv = { seen: widget, state: widget ? 'waiting' : 'none', text: '' };
    // A prompt for the PERSON: a banner inside the checkout window (it ignores the mouse, so it can never block a click or touch the check) and an ACTION NEEDED banner with a countdown in the dashboard.
    const BANNER = '__lt_wait_banner';
    const showBanner = (secs) => page.evaluate(({ id, secs }) => { let b = document.getElementById(id); if (!b) { b = document.createElement('div'); b.id = id; b.setAttribute('style', 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#b45309;color:#fff;font:600 16px system-ui,sans-serif;padding:10px 16px;text-align:center;pointer-events:none'); document.documentElement.appendChild(b); }
      b.textContent = 'LOAD-TEST AUTOMATION IS WAITING FOR YOU: tick "Verify you are human" in the checkout (' + secs + ' s left). The tool never ticks it for you.'; }, { id: BANNER, secs }).catch(() => {});
    const hideBanner = () => page.evaluate((id) => { const b = document.getElementById(id); if (b) b.remove(); }, BANNER).catch(() => {});
    if (widget && manualOk) { section('Checkout', HV_LABEL.waiting + ' in the browser window (the tool never clicks it)'); live.needsHuman = { until: tWait + waitMs }; pushLive(); }
    // Visible windows: bring the window to the front and scroll so the person can SEE the check and the button. The order summary is its own scrolling panel: scrolling the page alone is not enough.
    // Scrolling the check's own iframe element into view and then the button scrolls every scrollable ancestor, including that panel. Nothing is clicked.
    const showToTester = async () => {
      await page.bringToFront().catch(() => {});
      const f = widgetFrame(); if (f) { const h = await f.frameElement().catch(() => null); if (h) await h.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {}); }
      await btn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    };
    let lastShown = 0, lastState = '', tick = 0;
    if (manualOk) { await showToTester(); lastShown = Date.now(); }
    while (Date.now() - tWait < waitMs && !run.signal.aborted && !(await btn.isEnabled().catch(() => false))) {
      await sleep(500); tick++;
      if (widget && manualOk) await showBanner(Math.max(0, Math.round((waitMs - (Date.now() - tWait)) / 1000)));
      if (widget && tick % 4 === 0) { const w = await widgetState(); hv.state = w.state; hv.text = w.text; if (w.state !== lastState) { lastState = w.state; if (manualOk) section('Checkout', HV_LABEL[w.state] || HV_LABEL.unknown); } }
      if (manualOk && Date.now() - lastShown > 15000) { lastShown = Date.now(); await showToTester(); }   // repeat every 15 seconds in case the page re-rendered or scrolled
    }
    await hideBanner(); if (live.needsHuman) { live.needsHuman = null; pushLive(); }   // the evidence screenshots never show our banner
    if (run.signal.aborted) { await cleanupCart(); throw new Error('Stopped by the user while waiting at checkout'); }   // Stop works during the manual wait: nothing is ordered, our cart item is removed
    if (widget) { const w = await widgetState(); hv.state = w.state; hv.text = w.text; }
    const enabledNow = await btn.isEnabled().catch(() => false);
    if (!enabledNow) {
      const waited = Math.round((Date.now() - tWait) / 1000), bl = await inspectBlockers();
      const fieldNote = (bl.fields.length ? ' Required or invalid checkout field(s): ' + bl.fields.join('; ') + '.' : '') + (bl.messages.length ? ' The page says: ' + bl.messages.join(' | ') + '.' : '');
      let vStatus, why;
      if (widget && hv.state === 'failed') { vStatus = 'FAILED'; why = 'The "Verify you are human" check FAILED (the widget says: "' + hv.text + '"). The tool never retries, clicks or bypasses it, so no order was placed. If this keeps happening, Cloudflare is rejecting this test browser: AsureMart must give this machine authorized staging access (docs/AUTHORIZED-STAGING-ACCESS.md).'; }
      else if (widget) {
        vStatus = 'BLOCKED';
        why = manualOk ? 'Human verification required: the "Verify you are human" check on the checkout page was not completed within ' + waited + ' seconds, so the Place order button stayed disabled. The tool never clicks or bypasses it, so no order was placed. Tick the box yourself in the browser window as soon as it opens, then run again.'
                       : 'Human verification required: the checkout page shows a "Verify you are human" check, so the Place order button stays disabled. It is never clicked or bypassed, so no order was placed. Run again with "Visible windows" (Advanced settings) and tick the box yourself in the browser window.';
        if (bl.fields.length) why += fieldNote;
      } else { vStatus = 'NOT_REQUIRED'; why = 'The Place order button stayed disabled for ' + waited + ' seconds and no human-verification widget was found on the page.' + (fieldNote || ' No empty required field or validation message was found either, so the reason is unknown.') + ' It is never bypassed or force-enabled, so no order was placed.'; }
      man.checkout = { ...man.checkout, verification: { status: vStatus, state: hv.state, detail: widget ? HV_LABEL[hv.state] + (hv.text ? ' ("' + hv.text + '")' : '') : HV_LABEL.none }, button: { status: 'BLOCKED', detail: 'disabled after ' + waited + ' s' + (bl.fields.length ? '; ' + bl.fields.join('; ') : '') } };
      man.blockedReason = why; await shot('place-order-disabled');
      setStep('place_order', 'BLOCKED', { reason: why, checks: [{ name: 'Human verification', status: vStatus === 'NOT_REQUIRED' ? 'INFO' : vStatus === 'FAILED' ? 'FAILED' : 'BLOCKED', detail: man.checkout.verification.detail }, { name: 'Place order button enabled', status: 'BLOCKED', detail: man.checkout.button.detail }], screenshots: [cshot2] });
      await cleanupCart(); throw new Halt('place_order');
    }
    // enabled is not enough: it must also be visible and truly clickable (not covered by anything). A TRIAL click runs those checks WITHOUT clicking.
    const visibleNow = await btn.isVisible().catch(() => false), clickable = visibleNow && await btn.click({ trial: true, timeout: 5000 }).then(() => true, () => false);
    man.checkout = { ...man.checkout, verification: { status: widget ? 'PASS' : 'NOT_REQUIRED', state: hv.state, detail: widget ? 'The check was completed by the tester (widget: ' + (hv.text || HV_LABEL[hv.state]) + '); the Place order button became enabled' : HV_LABEL.none },
      button: { status: clickable ? 'PASS' : 'BLOCKED', detail: clickable ? 'visible, enabled and clickable' : (visibleNow ? 'enabled but cannot be clicked (something covers it)' : 'enabled but not visible') } };
    if (!clickable) { man.blockedReason = 'The Place order button is ' + (visibleNow ? 'enabled but cannot be clicked (another element covers it)' : 'enabled but not visible') + ', so no order was placed.'; await shot('place-order-disabled'); setStep('place_order', 'BLOCKED', { reason: man.blockedReason, checks: [{ name: 'Place order button actionable', status: 'BLOCKED', detail: man.checkout.button.detail }], screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    section('Checkout', 'Placing the COD test order'); J(11, 'RUNNING');
    const wo = watchApi(page, ['POST', 'PUT', 'PATCH'], /order|checkout|purchase/i); const tOrder = Date.now();
    await btn.click();
    const needsCode = async () => page.evaluate(() => { const vis = (e) => e.offsetParent !== null; const inp = [...document.querySelectorAll('input[autocomplete="one-time-code"], input[name*="otp" i]')].some(vis); return inp || /enter (the )?(sms|otp|verification) code|code (we|was) sent/i.test(document.body.innerText || ''); }).catch(() => false);
    let orderApi = null;
    for (let k = 0; k < 30 && !orderApi; k++) { orderApi = await wo.first(500); if (!orderApi && await needsCode()) break; }
    wo.stop();
    if (await needsCode() && !/\/placed|confirm|success|thank/i.test(page.url())) { man.blockedReason = 'The site asks for an SMS/OTP confirmation code for this cash-on-delivery order. Codes are never entered or bypassed, so the order was not completed.'; await shot('error-sms-code'); setStep('place_order', 'BLOCKED', { reason: man.blockedReason, screenshots: [cshot2] }); await cleanupCart(); throw new Halt('place_order'); }
    await page.waitForLoadState('load').catch(() => {}); await settle();
    if (ONLINE_GATEWAY.test(page.url())) { await shot('error-online-payment'); setStep('place_order', 'FAIL', { error: 'The page moved to an online payment gateway. The journey stopped and never pays online.' }); throw new Halt('place_order'); }
    if (!orderApi) { await shot('error-place-order'); man.notes.push('No order request was observed; an order may or may not exist.'); setStep('place_order', 'UNVERIFIED', { reason: 'No order-creation request was observed after clicking Place order.', screenshots: [await shot('error-place-order')] }); await cleanupCart(); throw new Halt('place_order'); }
    man.apis.order = apiView(orderApi); live.apiMs.order = orderApi.ms; J(11, orderApi.status >= 200 && orderApi.status < 300 ? 'PASS' : 'FAILED'); J(12, 'RUNNING');
    const ochecks = [{ name: 'Order creation API successful', status: orderApi.status >= 200 && orderApi.status < 300 ? 'PASS' : 'FAILED', detail: `${orderApi.method} ${orderApi.path} -> HTTP ${orderApi.status} in ${orderApi.ms} ms` }];
    if (ochecks[0].status === 'FAILED') { const es = await shot('error-place-order'); setStep('place_order', 'FAIL', { ms: orderApi.ms, api: apiView(orderApi), checks: ochecks, screenshots: [es], error: `Order creation was rejected: HTTP ${orderApi.status}` }); await cleanupCart(); throw new Halt('place_order'); }
    let json = null; try { json = JSON.parse(orderApi.rawResponse); } catch { /* not JSON */ }
    let oid = findOrderId(json), src = 'API response';
    if (!oid) { const um = new URL(page.url()).pathname.match(/\/orders?\/([A-Za-z0-9][A-Za-z0-9_-]{3,})\/(?:placed|confirmed|confirmation|success|thank-?you)\b/i); if (um) { oid = decodeURIComponent(um[1]); src = 'confirmation page address'; } }
    if (!oid) { const q = new URL(page.url()).searchParams; oid = q.get('order') || q.get('orderId') || q.get('order_id'); src = 'confirmation page address'; }
    if (!oid) { const m = ((await page.locator('main, body').first().innerText().catch(() => '')) || '').match(/order\s*(?:#|no\.?|number|id)?\s*[:#]?\s*([A-Z0-9-]{0,20}\d[A-Z0-9-]{0,20})/i); if (m && m[1].length >= 4) { oid = m[1]; src = 'confirmation page text'; } }   // an order id must contain a digit: ordinary words are never accepted
    const payChecks = `${orderApi.rawRequest} ${orderApi.rawResponse}`;
    if (/\b(upi|card|netbanking|wallet|razorpay|stripe|online)\b/i.test(orderApi.rawRequest)) ochecks.push({ name: 'Payment method in the request is COD', status: 'FAILED', detail: 'the request mentions a non-COD payment method' });
    else ochecks.push(/\b(cod|cash)\b/i.test(payChecks) ? { name: 'Payment method in the request/response is COD', status: 'PASS' } : { name: 'Payment method in the request/response is COD', status: 'INFO', detail: 'the payload does not name the method; the verified COD-only selection applies' });
    ochecks.push(oid ? { name: 'A real order ID was returned', status: 'PASS', detail: `${oid} (from ${src})` } : { name: 'A real order ID was returned', status: 'UNVERIFIED', detail: 'the response contains no order identifier' });
    const oshot = oid ? (man.order = { id: oid, source: src, placedAt: new Date().toISOString(), payment: 'COD', priceInr: man.product.priceInr, totalInr: man.cartSummary ? man.cartSummary.totalInr : null, items: man.cartSummary ? man.cartSummary.items : null }, live.orderId = oid, await shot('order-placed')) : await shot('error-place-order');
    const rl = ochecks.filter((c) => c.status !== 'INFO'), ost = rl.some((c) => c.status === 'FAILED') ? 'FAIL' : rl.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS';
    setStep('place_order', ost, { ms: orderApi.ms, api: apiView(orderApi), checks: ochecks, screenshots: [cshot2, oshot], orderId: oid, ...(ost !== 'PASS' ? { error: rl.filter((c) => c.status !== 'PASS').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
    J(12, jFrom(ost));
    if (ost !== 'PASS') { if (!oid) man.notes.push('An order may have been created without a visible ID: check the staging orders manually.'); throw new Halt('place_order'); }
    void tOrder;

    // ---- 7. My Orders: the order must exist for THIS user ----
    current = 'verify_order'; live.steps.verify_order = 'RUNNING'; J(13, 'RUNNING'); section('My Orders', 'Opening My Orders');
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => ({ h: a.getAttribute('href'), t: (a.innerText || a.getAttribute('aria-label') || '').trim() }))
      .filter((l) => /\/orders?(\/|$|\?)/i.test(l.h || '') || /my orders|your orders|track an order|^orders$/i.test(l.t)).slice(0, 8));
    const ordersHref = (links.find((l) => /\/orders?(\/|$|\?)/i.test(l.h)) || links[0] || {}).h; let discovered = !!ordersHref; const ordersUrls = [];
    if (ordersHref) ordersUrls.push(new URL(ordersHref, cfg.targetUrl).toString()); else { ordersUrls.push(new URL('/account/orders', cfg.targetUrl).toString(), new URL('/orders', cfg.targetUrl).toString()); }
    async function findOrder() {
      for (const u of ordersUrls) {
        const r = await page.goto(u, { waitUntil: 'load' }).catch(() => null); await settle();
        const found = await page.evaluate((oid) => {
          document.querySelectorAll('[data-lt-order-row]').forEach((x) => x.removeAttribute('data-lt-order-row'));
          const body = document.body.innerText || ''; const signin = /sign in to (see|view)|please (sign|log) ?in/i.test(body);
          const hits = [...document.querySelectorAll('body *')].filter((e) => e.children.length === 0 && (e.innerText || '').includes(oid));
          let row = null; if (hits[0]) { let n = hits[0]; for (let i = 0; i < 6 && n && n !== document.body; i++, n = n.parentElement) { if (/status|placed|confirmed|processing|cancel|pending|shipped|delivered/i.test(n.innerText || '') && (n.innerText || '').length < 600) { row = n; break; } } row = row || hits[0].parentElement; }
          if (row) { row.setAttribute('data-lt-order-row', '1'); row.style.outline = '3px solid #dc2626'; row.style.outlineOffset = '2px'; }   // highlights OUR order in the evidence screenshot only
          const text = row ? (row.innerText || '').replace(/\s+/g, ' ') : '';
          const st = text.match(/status\s*[:\-]?\s*([A-Za-z ]{3,24})/i) || text.match(/\b(placed|confirmed|processing|pending|shipped|out for delivery|delivered|cancel(?:l)?ed|cancellation requested)\b/i);
          const root = document.querySelector('main') || document.body, rt = root.innerText || '';      // judge the MAIN content, not header/footer links that merely mention orders
          const recognized = !signin && /orders?/i.test(rt) && (root.querySelectorAll('li, tr, article, [class*="order" i]').length > 0 || /no orders|haven.t placed|nothing here/i.test(rt));
          return { signin, recognized, hasRow: !!row, text: text.slice(0, 300), status: st ? (st[1] || st[0]).trim() : null, count: hits.length };
        }, man.order.id);
        if (found.hasRow || found.signin || found.recognized) return { ...found, url: u, http: r ? r.status() : 0 };
      }
      return { signin: false, recognized: false, hasRow: false, text: '', status: null, count: 0, url: ordersUrls[0], http: 0 };
    }
    const vo = await findOrder(); const myShot = await shot('my-orders');
    const vchecks = [{ name: 'My Orders page opened', status: vo.signin ? 'UNVERIFIED' : vo.recognized || vo.hasRow ? 'PASS' : 'UNVERIFIED', detail: `${safeUrl(vo.url)}${discovered ? ' (link found on the site)' : ' (address assumed; no orders link found)'}` },
      { name: `Order ${man.order.id} appears in this user's My Orders`, status: vo.hasRow ? 'PASS' : vo.recognized ? 'FAILED' : 'UNVERIFIED', detail: vo.hasRow ? vo.text : vo.recognized ? 'the page lists orders but not this one' : 'the orders page could not be read' }];
    if (vo.hasRow && man.product.name) vchecks.push({ name: 'Order row shows the ordered product', status: vo.text.toLowerCase().includes(man.product.name.toLowerCase().slice(0, 20)) ? 'PASS' : 'INFO', detail: man.product.name });
    live.orderStatus = vo.status || live.orderStatus; pushLive();
    const vr = vchecks.filter((c) => c.status !== 'INFO'), vst = vr.some((c) => c.status === 'FAILED') ? 'FAIL' : vr.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS';
    setStep('verify_order', vst, { checks: vchecks, screenshots: [myShot], orderStatus: vo.status, orderId: man.order.id, ...(vst !== 'PASS' ? { error: vr.filter((c) => c.status !== 'PASS').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
    J(13, jFrom(vst));
    if (vst !== 'PASS') throw new Halt('verify_order');

    // ---- 8. cancel THIS order only ----
    current = 'cancel_order'; live.steps.cancel_order = 'RUNNING'; J(14, 'RUNNING'); section('My Orders', `Cancelling test order ${man.order.id}`);
    const scope = page.locator('[data-lt-order-row="1"]').first();
    const rowText = await scope.innerText().catch(() => '');
    if (!rowText.includes(man.order.id)) { setStep('cancel_order', 'FAIL', { error: 'Safety stop: the selected row does not contain this journey\'s own order id, so nothing was cancelled.' }); throw new Halt('cancel_order'); }
    // only the whole-order control is ever used: "Cancel order" / "Cancel" - never "Cancel this shipment or items" (partial) and never "Keep my order"
    const WHOLE = /^\s*(cancel( this)? order|cancel)\s*$/i;
    let cancelBtn = scope.locator('button, a, [role=button]').filter({ hasText: WHOLE }).first();
    if (!(await cancelBtn.count())) { // the cancel control lives on the order's own detail page (/account/orders/<id>)
      const detail = scope.locator(`a[href*="${man.order.id}"]`).first();
      if (await detail.count()) await detail.click(); else await page.goto(new URL(`/account/orders/${encodeURIComponent(man.order.id)}`, cfg.targetUrl).toString(), { waitUntil: 'load' }).catch(() => {});
      await page.waitForLoadState('load'); await settle();
      const body = await page.locator('body').innerText(); if (body.includes(man.order.id)) cancelBtn = page.locator('main button, main a, main [role=button], button, a, [role=button]').filter({ hasText: WHOLE }).first();
    }
    if (!(await cancelBtn.count())) { const es = await shot('error-cancel-order'); setStep('cancel_order', 'FAIL', { error: `No Cancel control was found for test order ${man.order.id}`, screenshots: [es] }); throw new Halt('cancel_order'); }
    page.once('dialog', (d) => d.accept().catch(() => {}));                       // a native "are you sure?" about OUR order
    const wc = watchApi(page, ['POST', 'PUT', 'PATCH', 'DELETE'], /cancel|order/i); const tc = Date.now();
    await cancelBtn.click(); await sleep(700);
    const dlgAny = page.locator('[role=dialog], [role=alertdialog], [aria-modal="true"], .modal, [class*="modal" i]').filter({ hasText: /cancel/i }).last();
    if (await dlgAny.count()) {
      const sel = dlgAny.locator('select').first();
      if (await sel.count()) { const n = await sel.locator('option').count(); if (n > 1) await sel.selectOption({ index: 1 }).catch(() => {}); }
      else {   // custom dropdown: "Why are you cancelling?" -> "Choose a reason"
        const trig = dlgAny.locator('[role=combobox], [aria-haspopup="listbox"], [aria-haspopup="true"], button, [role=button]').filter({ hasText: /choose|select|reason|why/i }).first();
        if (await trig.count()) { await trig.click().catch(() => {}); await sleep(300);
          const opt = page.locator('[role=option], [role=listbox] li, [role=menuitem], [role=listbox] button').first();
          if (await opt.count()) await opt.click().catch(() => {}); await sleep(300); }
      }
      const ok = dlgAny.locator('button, [role=button]').filter({ hasText: /^\s*(yes,? cancel( order)?|confirm( cancel(lation)?)?|proceed|submit|cancel( order)?)\s*$/i }).filter({ hasNotText: /keep|back|close|dismiss|no\b/i }).last();
      if (await ok.count()) { await ok.click().catch(() => {}); }
    }
    const cancelApi = await wc.first(12000); wc.stop(); await sleep(600);
    if (!cancelApi) { const es = await shot('error-cancel-order'); setStep('cancel_order', 'FAIL', { error: 'No cancellation request was observed after confirming the cancel.', screenshots: [es] }); throw new Halt('cancel_order'); }
    man.apis.cancel = apiView(cancelApi); live.apiMs.cancel = cancelApi.ms;
    const kchecks = [{ name: 'Cancellation API successful', status: cancelApi.status >= 200 && cancelApi.status < 300 ? 'PASS' : 'FAILED', detail: `${cancelApi.method} ${cancelApi.path} -> HTTP ${cancelApi.status} in ${cancelApi.ms} ms` }];
    const refs = `${cancelApi.path} ${cancelApi.rawRequest} ${cancelApi.rawResponse}`;
    kchecks.push(refs.includes(man.order.id) ? { name: 'Correct order ID cancelled', status: 'PASS', detail: man.order.id } : { name: 'Correct order ID cancelled', status: 'UNVERIFIED', detail: 'the cancellation request/response does not name the order id' });
    const ckr = kchecks, kst = ckr.some((c) => c.status === 'FAILED') ? 'FAIL' : ckr.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS';
    setStep('cancel_order', kst, { ms: cancelApi.ms, api: apiView(cancelApi), checks: kchecks, orderId: man.order.id, ...(kst !== 'PASS' ? { error: kchecks.filter((c) => c.status !== 'PASS').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
    void tc;
    J(14, jFrom(kst));
    if (kst === 'FAIL') { await shot('error-cancel-order'); throw new Halt('cancel_order'); }

    // ---- 9. refresh My Orders: the status must really be Cancelled ----
    current = 'verify_cancel'; live.steps.verify_cancel = 'RUNNING'; J(15, 'RUNNING'); section('My Orders', 'Reloading My Orders to confirm the status');
    let vc = null;
    for (let a = 0; a < 3; a++) { vc = await findOrder(); if (vc.hasRow && /cancel/i.test(vc.status || vc.text)) break; await sleep(2000); }
    if (!(vc.hasRow && /cancel/i.test(vc.status || vc.text))) {   // the list may not show the status: read the order's own page
      await page.goto(new URL(`/account/orders/${encodeURIComponent(man.order.id)}`, cfg.targetUrl).toString(), { waitUntil: 'load' }).catch(() => {}); await settle();
      const dt = await page.evaluate((id) => { const m = document.querySelector('main') || document.body, t = (m.innerText || ''); if (!t.includes(id)) return null; const s = t.match(/\b(cancel(?:l)?ed)\b/i) || t.match(/\b(delivered|shipped|placed|confirmed|processing|pending)\b/i); return { text: t.replace(/\s+/g, ' ').slice(0, 300), status: s ? s[1] : null }; }, man.order.id).catch(() => null);
      if (dt && dt.status && /cancel/i.test(dt.status)) vc = { ...vc, hasRow: true, status: 'Cancelled', text: dt.text, url: page.url() };
    }
    live.orderStatus = vc.status || live.orderStatus; pushLive();
    const finalShot = await shot('order-cancelled');
    const isCancelled = vc.hasRow && /cancel(l)?ed/i.test(vc.status || vc.text);
    const fchecks = [vc.hasRow ? { name: `Order ${man.order.id} found after refresh`, status: 'PASS' } : { name: `Order ${man.order.id} found after refresh`, status: 'UNVERIFIED', detail: 'the order is no longer listed, so its final status cannot be read' },
      vc.hasRow ? { name: 'Status is Cancelled', status: isCancelled ? 'PASS' : 'FAILED', detail: `status shown: "${vc.status || '(none)'}"` } : { name: 'Status is Cancelled', status: 'UNVERIFIED', detail: 'status not visible' }];
    const fst = fchecks.some((c) => c.status === 'FAILED') ? 'FAIL' : fchecks.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS';
    setStep('verify_cancel', fst, { checks: fchecks, screenshots: [finalShot], orderStatus: vc.status, orderId: man.order.id, ...(fst === 'FAIL' ? { error: `Incorrect final order status: "${vc.status}" (expected Cancelled)` } : fst === 'UNVERIFIED' ? { error: 'The final status could not be confirmed' } : {}) });
    J(15, jFrom(fst)); if (fst === 'PASS') { live.journeyDone = 'COMPLETED'; pushLive(); }
    throw new Halt('done');
  } catch (err) {
    if (run.signal.aborted) { man.notes.push('Test was stopped before this journey finished.'); } else {
      if (!(err instanceof Halt)) { // unexpected error: recorded against the step that was running
        await shot(`error-${current}`);
        if (!man.steps.find((s) => s.id === current && ['FAIL', 'BLOCKED', 'UNVERIFIED'].includes(s.status))) setStep(current === 'login' ? 'login' : current, 'FAIL', { error: scrub(err.message, spec) });
        if (full && man.product && !man.order) await cleanupCart();
      }
      await finish();
    }
  } finally {
    try { if (run.unregister) run.unregister(spec.id); if (context) await context.close(); } catch { /* browser may be gone */ }
    if (video && run.recorded) { try { run.recorded(spec.id, await video.path(), { failed: man.verdict === 'FAIL' }); } catch { /* no video */ } }
    ev('closed');
  }
}
