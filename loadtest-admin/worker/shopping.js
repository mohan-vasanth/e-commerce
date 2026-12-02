// One simulated customer = one REAL browser session performing a real shopping journey on the target site.
// Every timing is measured in the live browser. Orders are only placed when the server explicitly enabled
// sandbox order placement for this run, and at most ONCE per customer (the place-order click is never retried).
import { performLogin, scrub, categorize, sleep, visible } from './session.js';
import { cloudflareGate, cfEventPayload } from './cloudflare.js';
import { classifyNavFailure } from '../lib/nav-diagnostics.js';
import os from 'node:os';

const NAV_STEPS = new Set(['homepage', 'category', 'listing', 'product', 'cart', 'checkout']);
const DEPTH = { browse: 0, cart: 1, checkout: 2, order: 3 };
const num = (t) => { const m = String(t || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
const pick = (n, i) => (n ? ((i % n) + n) % n : 0);
const fill = (tpl, customer) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => customer[k] ?? '');


const STEP_INFO = {
  homepage: ['Homepage', 'Opening the homepage'], category: ['Category', 'Browsing a category'], listing: ['Product list', 'Looking at the product list'], product: ['Product page', 'Opening a product'],
  add_to_cart: ['Product page', 'Adding the product to the cart'], cart: ['Cart', 'Checking the cart contents and total'], checkout: ['Checkout', 'Opening checkout and filling test shipping details'],
  order: ['Order', 'Placing the SANDBOX test order'], open_login: ['Login page', 'Opening the login page'], login: ['Login', 'Signing in'], verify_auth: ['Login', 'Verifying sign-in'],
};

export async function runShoppingSession(browser, spec, cfg, emit, run) {
  const ev = (type, data = {}) => emit({ t: Date.now(), sessionId: spec.id, type, ...data });
  const shop = cfg.shop, depth = DEPTH[shop.depth] ?? 0;
  let closed = false;
  ev('started');
  try {
    for (let iter = 0; !run.signal.aborted && (iter === 0 || Date.now() < run.endAt); iter++) {
      // Orders are placed only in the first journey; later iterations stop at the order summary (no order created).
      const mayOrder = iter === 0 && shop.depth === 'order';
      const ok = await journey(browser, spec, cfg, shop, Math.min(depth, mayOrder ? 3 : 2), iter, mayOrder, ev, run);
      if (ok === 'disconnected' || ok === 'blocked') break;   // a Cloudflare block is never retried: the user's session ends here
      if (Date.now() >= run.endAt) break;
      await sleep(Math.min(cfg.thinkTimeMs ?? 1000, Math.max(0, run.endAt - Date.now())));
    }
  } finally { if (!closed) { closed = true; if (run.track) run.track(spec.id, { status: 'finished', action: 'Session finished' }); ev('closed'); } }
}

async function journey(browser, spec, cfg, shop, depth, iter, mayOrder, ev, run) {
  const jt0 = Date.now(), customer = spec.customer || {};
  let context, page, step = 'launch', failed = false, ordered = false, video = null;
  const track = (p) => run.track && run.track(spec.id, p);
  const fail = (category, message) => { if (failed) return false; failed = true; track({ status: 'failed', error: scrub(message, spec) }); ev('journey_failed', { category, step, message: scrub(message, spec), iteration: iter }); return false; };
  const timed = async (name, fn) => { // measures one journey step; records ok/fail with its duration
    step = name; const t0 = Date.now(); const inf = STEP_INFO[name]; if (inf) track({ section: inf[0], action: inf[1] });
    try { const r = await fn(); ev('step', { step: name, ms: r && r.__ms != null ? r.__ms : Date.now() - t0, ok: true, nav: NAV_STEPS.has(name) }); return r ?? true; } // a step may report its own time (excludes wasted attempts)
    catch (e) { ev('step', { step: name, ms: Date.now() - t0, ok: false }); throw e; }
  };
  class Check extends Error { constructor(cat, msg) { super(msg); this.cat = cat; } }
  const need = (cond, msg, cat = 'functional_failure') => { if (!cond) throw new Check(cat, msg); };
  const goto = async (url) => {
    // evidence for the navigation diagnostics (observed only; the original error below is rethrown unchanged)
    const navPath = (() => { try { return new URL(url).pathname.slice(0, 120) || '/'; } catch { return '/'; } })(), t0 = Date.now(); let got = null; const failures = [];
    const onResp = (x) => { try { if (x.request().isNavigationRequest() && x.frame() === page.mainFrame()) got = x.status(); } catch { /* page gone */ } };
    const onFail = (q) => { try { if (q.isNavigationRequest()) failures.push((q.failure() && q.failure().errorText) || 'failed'); } catch { /* page gone */ } };
    page.on('response', onResp); page.on('requestfailed', onFail);
    let r;
    try { r = await page.goto(url, { waitUntil: 'load' }); }
    catch (err) {
      const msg = String((err && err.message) || err), ms = Date.now() - t0, memPct = Math.round((1 - os.freemem() / os.totalmem()) * 100);
      const d = classifyNavFailure({ errorText: msg, status: got, timedOut: /timeout/i.test(msg), gotResponse: got != null, ms, timeoutMs: cfg.timeoutMs, memPct, requestFailures: failures });
      ev('nav', { path: navPath, ok: false, status: got, ms, kind: d.kind, evidence: d.evidence, errorText: msg.slice(0, 200) });
      throw err;
    } finally { page.off('response', onResp); page.off('requestfailed', onFail); }
    ev('nav', { path: navPath, ok: !!(r && r.status() < 400), status: r ? r.status() : null, ms: Date.now() - t0, ...(r && r.status() >= 400 ? (() => { const d = classifyNavFailure({ status: r.status(), ms: Date.now() - t0, timeoutMs: cfg.timeoutMs }); return { kind: d.kind, evidence: d.evidence }; })() : {}) });
    // a verification page is WAITED for (never clicked, refreshed or retried); if it does not succeed the journey stops with the exact reason
    const cf = await cloudflareGate(page, { resp: r, cfg: cfg.cloudflare, signal: run.signal, onState: (s) => track({ action: `Cloudflare verification: ${s.label}${s.manualWait ? ' (waiting for the authorized tester)' : ''}` }) });
    if (cf.state !== 'none') ev('cloudflare', cfEventPayload(cf, spec.id));
    if (!cf.ok) { const e = new Check('bot_protection', cf.message); throw e; }
    need(r && r.status() < 400, `HTTP ${r ? r.status() : 'no response'} for ${new URL(url).pathname}`, 'navigation_failure');
  };

  try {
    context = await browser.newContext(run.contextOptions ? run.contextOptions(spec) : {}); page = await context.newPage();
    if (run.register) run.register(spec.id, page, context);
    if (spec.record) video = page.video();
    track({ status: 'running', error: null, section: 'Starting', action: `Journey ${iter + 1}: browser started` });
    page.setDefaultTimeout(cfg.timeoutMs); page.setDefaultNavigationTimeout(cfg.timeoutMs);
    page.on('crash', () => fail('browser_crash', 'Page crashed'));

    // optional: the site's real authentication flow
    if (shop.requireLogin) {
      const lr = await performLogin(page, spec, { ...cfg, ...cfg.login }, (n) => { step = n; const i = STEP_INFO[n]; if (i) track({ section: i[0], action: i[1] }); });
      if (!lr.ok) { if (lr.cloudflare) ev('cloudflare', cfEventPayload(lr.cloudflare, spec.id)); return fail(lr.category, lr.message); }
      ev('login_ok_info', { loginTotalMs: lr.loginTotalMs });
    }

    // 1-2. homepage
    await timed('homepage', () => goto(cfg.targetUrl));

    // 3-5. browse a category, open the listing, select a product
    let listingUrl = page.url();
    if (shop.categorySelector) {
      await timed('category', async () => {
        // A real shopper skips empty categories: try up to 5 category links until one lists products.
        const cats = page.locator(shop.categorySelector); const n = await cats.count();
        need(n > 0, 'No product categories found on the homepage');
        let found = false, okMs = 0;
        for (let a = 0; a < Math.min(5, n) && !found; a++) {
          const href = await cats.nth(pick(n, spec.index + iter + a)).getAttribute('href');
          if (!href) continue;
          listingUrl = new URL(href, cfg.targetUrl).toString();
          const ta = Date.now();
          await goto(listingUrl);
          found = await page.locator(shop.productLinkSelector).first().waitFor({ state: 'visible', timeout: Math.min(cfg.timeoutMs, 8000) }).then(() => true, () => false);
          if (found) okMs = Date.now() - ta; // only the category that worked counts as 'category load' time; an empty one a shopper skips is not a slow page
          if (!found && a < Math.min(5, n) - 1) await goto(cfg.targetUrl); // empty category: go back to the homepage and pick another
        }
        need(found, 'No category with visible products found (tried up to 5)');
        return { __ms: okMs };
      });
    }
    const added = [];
    const wanted = Math.max(1, shop.productsPerJourney || 1);
    for (let k = 0; k < wanted; k++) {
      if (k > 0 || !shop.categorySelector) await timed('listing', () => goto(listingUrl));
      else await timed('listing', async () => {
        try { await page.locator(shop.productLinkSelector).first().waitFor({ state: 'visible', timeout: Math.min(cfg.timeoutMs, 20000) }); }
        catch { throw new Check('functional_failure', `No product links visible on ${new URL(page.url()).pathname.slice(0, 60)} within ${Math.round(Math.min(cfg.timeoutMs, 20000) / 1000)}s (empty category or very slow listing)`); }
      });
      let productUrl;
      await timed('product', async () => {
        const items = page.locator(shop.productLinkSelector); const n = await items.count();
        need(n > 0, 'No products found on the listing page');
        const href = await items.nth(pick(n, spec.index * 3 + iter * wanted + k)).getAttribute('href');
        need(href, 'Product link has no href');
        productUrl = new URL(href, page.url()).toString(); await goto(productUrl);
        if (shop.productDetailSelector) await page.locator(shop.productDetailSelector).first().waitFor({ state: 'visible' });
      });
      if (depth < DEPTH.cart) continue;

      // 6-7. variant / quantity, then 8. add to cart
      const qty = (shop.quantityMin || 1) + ((spec.index + k) % ((shop.quantityMax || 1) - (shop.quantityMin || 1) + 1));
      const price = shop.priceSelector ? num(await page.locator(shop.priceSelector).first().innerText().catch(() => '')) : null;
      if (shop.variantSelector && (await visible(page.locator(shop.variantSelector)))) {
        const v = page.locator(shop.variantSelector).first();
        const tag = await v.evaluate((e) => e.tagName.toLowerCase());
        if (tag === 'select') { const cnt = await v.locator('option').count(); if (cnt > 1) await v.selectOption({ index: 1 + pick(cnt - 1, spec.index + k) }); }
        else await v.click();
      }
      if (shop.quantitySelector && (await visible(page.locator(shop.quantitySelector)))) await page.locator(shop.quantitySelector).first().fill(String(qty));
      await timed('add_to_cart', async () => {
        const resp = page.waitForResponse((r) => r.request().method() !== 'GET' || r.request().resourceType() === 'xhr' || r.request().resourceType() === 'fetch', { timeout: cfg.timeoutMs }).catch(() => null);
        await page.locator(shop.addToCartSelector).first().click();
        if (shop.addToCartSuccessSelector) await page.locator(shop.addToCartSuccessSelector).first().waitFor({ state: 'visible' });
        else need(await resp, 'No add-to-cart request observed after clicking the button');
      });
      added.push({ qty, price });
    }
    if (depth < DEPTH.cart) { ev('journey_ok', { journeyMs: Date.now() - jt0, ordered: false, iteration: iter }); return true; }

    // 9. cart contents and total
    await timed('cart', async () => {
      if (shop.cartPath) await goto(new URL(shop.cartPath, cfg.targetUrl).toString());
      else { need(shop.cartLinkSelector, 'Cart path or cart link selector required'); await page.locator(shop.cartLinkSelector).first().click(); await page.waitForLoadState('load'); }
      await page.locator(shop.cartItemSelector).first().waitFor({ state: 'visible' });
      const items = await page.locator(shop.cartItemSelector).count();
      need(items >= added.length, `Cart has ${items} line item(s), expected at least ${added.length}`);
      if (shop.cartTotalSelector) {
        const total = num(await page.locator(shop.cartTotalSelector).first().innerText());
        need(total != null && total > 0, 'Cart total missing or zero');
        if (added.every((a) => a.price != null)) {
          const expected = added.reduce((s, a) => s + a.price * a.qty, 0);
          need(Math.abs(total - expected) <= 0.01 + expected * (shop.totalTolerancePct || 0) / 100, `Cart total ${total} does not match expected ${expected.toFixed(2)}`, 'cart_total_mismatch');
        }
      }
    });
    if (depth < DEPTH.checkout) { ev('journey_ok', { journeyMs: Date.now() - jt0, ordered: false, iteration: iter }); return true; }

    // 10-12. checkout, shipping information, order summary
    await timed('checkout', async () => {
      await page.locator(shop.checkoutSelector).first().click(); await page.waitForLoadState('load');
      if (shop.guestCheckoutSelector && (await visible(page.locator(shop.guestCheckoutSelector)))) { await page.locator(shop.guestCheckoutSelector).first().click(); await page.waitForLoadState('load'); }
      for (const f of shop.shippingFields || []) { const loc = page.locator(f.selector).first(); if (await visible(loc)) await loc.fill(fill(f.value, customer)); }
      if (shop.orderSummarySelector) await page.locator(shop.orderSummarySelector).first().waitFor({ state: 'visible' });
    });
    if (!mayOrder || depth < DEPTH.order) { ev('journey_ok', { journeyMs: Date.now() - jt0, ordered: false, iteration: iter }); return true; }

    // 13-14. SANDBOX order, exactly once, then verify the confirmation
    await timed('order', async () => {
      for (const f of shop.paymentFields || []) { const loc = page.locator(f.selector).first(); if (await visible(loc)) await loc.fill(fill(f.value, customer)); }
      ordered = true; // from here a retry could create a duplicate order: never click place-order twice
      await page.locator(shop.placeOrderSelector).first().click();
      await page.locator(shop.orderConfirmationSelector).first().waitFor({ state: 'visible' });
    });
    ev('journey_ok', { journeyMs: Date.now() - jt0, ordered: true, iteration: iter });
    return true;
  } catch (err) {
    if (run.signal.aborted) return 'aborted';
    const cat = err.cat || categorize(err);
    const cause = ordered && step === 'order' ? ' (order was submitted; outcome unverified; not retried)' : '';
    fail(cat === 'other' && err.cat ? err.cat : cat, `${err.message}${cause}`);
    return /closed|disconnected/i.test(String(err.message)) ? 'disconnected' : cat === 'bot_protection' ? 'blocked' : false;
  } finally {
    try { if (run.unregister) run.unregister(spec.id); if (context) await context.close(); } catch { /* browser may be gone */ }
    if (video && run.recorded) { try { const f = await video.path(); if (iter === 0 || failed) run.recorded(spec.id, f, { failed, journey: iter + 1 }); else run.discardRecording && run.discardRecording(f); } catch { /* no video */ } }
    if (!failed) track({ status: 'running', action: `Journey ${iter + 1} finished`, error: null });
  }
}
