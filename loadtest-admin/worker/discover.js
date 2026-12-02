// Website discovery / inspection with a real browser. READ-ONLY by design:
//  - never clicks place-order/pay, never submits forms, never creates an order
//  - cart actions happen only when the admin enabled them, in a dedicated test session, adding at most ONE product
//  - stops (and says so) on Cloudflare challenges, 429/403, or an authentication wall; nothing inaccessible is reported as inspected
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performOtpLogin, sleep } from './session.js';
import { cloudflareGate, CF_LABEL } from './cloudflare.js';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'page-helper.js');
const PRICE = '(?:₹|Rs\\.?|INR|\\$|€|£)\\s?\\d[\\d,]*(?:\\.\\d+)?';
const PRODUCT_PATS = ['/p/', '/product/', '/products/', '/item/', '/dp/', '/pd/'];
const CATEGORY_PATS = ['/c/', '/category/', '/categories/', '/collection/', '/collections/', '/cat/', '/shop/'];

class Blocked extends Error {}

const pathOf = (href, base) => { try { const u = new URL(href, base); return u.origin === new URL(base).origin ? u.pathname + u.search : null; } catch { return null; } };
const topPattern = (paths, pats) => { let best = null, n = 1; for (const p of pats) { const c = paths.filter((x) => x.includes(p)).length; if (c > n) { best = p; n = c; } } return best; };

export async function discoverSite(browser, cfg, emit, signal) {
  const base = cfg.targetUrl, origin = new URL(base).origin;
  const R = { targetUrl: base, startedAt: new Date().toISOString(), options: { ...cfg, storageState: cfg.storageState ? '[provided]' : undefined, account: cfg.account ? { username: cfg.account.username } : undefined },
    pagesVisited: 0, sections: [], homepage: null, categories: [], products: [], auth: { guestCartAvailable: 'unknown', signInRequired: 'unknown', method: 'unknown', turnstile: false, cloudflareChallenge: false, notes: [] },
    cart: { inspected: false }, checkout: { inspected: false }, selectors: {}, uninspected: [] };
  const sec = (name, status, reason = '') => {
    const e = R.sections.find((s) => s.name === name);
    if (e) Object.assign(e, { status, reason }); else R.sections.push({ name, status, reason });
    emit({ type: 'progress', section: name, status, reason });
  };
  const skip = (section, reason) => { R.uninspected.push({ section, reason }); sec(section, 'not-inspected', reason); };

  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, storageState: cfg.storageState || undefined });
  await context.addInitScript({ path: HELPER });
  const page = await context.newPage();
  page.setDefaultTimeout(cfg.timeoutMs); page.setDefaultNavigationTimeout(cfg.timeoutMs);

  const challenged = async () => /just a moment|attention required/i.test(await page.title().catch(() => '')) || (await page.locator('#challenge-form, #cf-challenge-running').count().catch(() => 0)) > 0;
  const go = async (url) => {
    if (signal.aborted) throw new Error('aborted');
    if (R.pagesVisited >= cfg.maxPages) throw new Blocked(`Page budget reached (${cfg.maxPages} pages)`);
    R.pagesVisited++; await sleep(cfg.pageDelayMs);
    const r = await page.goto(url, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    const st = r ? r.status() : 0;
    // a Cloudflare verification is WAITED for (never clicked, refreshed or retried); when it does not succeed, discovery stops with the exact reason
    const cf = await cloudflareGate(page, { resp: r, cfg: cfg.cloudflare, signal, onState: (s) => emit({ type: 'progress', section: 'homepage', status: 'running', reason: `Cloudflare verification: ${s.label}${s.manualWait ? ' (waiting for the authorized tester)' : ''}` }) });
    if (cf.state !== 'none') R.cloudflare = { state: cf.state, label: CF_LABEL[cf.state], ok: cf.ok, reason: cf.reason, message: cf.message, waitedMs: cf.waitedMs, history: cf.history, diagnostics: cf.diagnostics || null, at: new Date().toISOString() };
    if (!cf.ok) { R.auth.cloudflareChallenge = true; throw new Blocked(cf.message); }
    if (st === 429 || st === 403) { R.auth.cloudflareChallenge = true; throw new Blocked(`Access restricted (HTTP ${st}) at ${new URL(url).pathname}`); }
    if (st >= 400) throw new Error(`HTTP ${st} at ${new URL(url).pathname}`);
    return r;
  };
  // Choose the best suggested selector that really matches on the live page.
  const pick = async (cands, { max = Infinity } = {}) => {
    for (const c of cands || []) { const n = await page.locator(c.selector).count().catch(() => 0); if (n >= 1 && n <= max) return { ...c, matches: n }; }
    return null;
  };
  const setSel = (key, s, note) => { if (s && !R.selectors[key]) R.selectors[key] = { ...s, ...(note ? { note } : {}) }; };
  const inPage = (fn, arg) => page.evaluate(fn, arg);

  try {
    // ---------- 1. homepage ----------
    sec('homepage', 'running');
    try {
      await go(base);
      const hp = await inPage(({ PRICE }) => {
        const L = window.__lt, v = L.visible;
        const links = [...document.querySelectorAll('a[href]')].filter(v);
        const navEls = [...document.querySelectorAll('nav a[href], header a[href]')].filter(v);
        const search = [...document.querySelectorAll('input[type=search], [role=searchbox], input[name=q], input[placeholder*="search" i], input[aria-label*="search" i]')].filter(v).slice(0, 3);
        return {
          title: document.title,
          nav: [...new Map(navEls.map((a) => [a.getAttribute('href'), { text: L.clean(a.innerText || a.getAttribute('aria-label')).slice(0, 50), href: a.getAttribute('href') }])).values()].slice(0, 60),
          headings: [...document.querySelectorAll('h2')].filter(v).map((h) => L.clean(h.innerText).slice(0, 60)).filter(Boolean).slice(0, 20),
          buttons: [...document.querySelectorAll('button, [role=button]')].filter(v).map((b) => L.clean(b.innerText || b.getAttribute('aria-label')).slice(0, 40)).filter(Boolean).slice(0, 25),
          searchFields: search.map((e) => ({ label: L.labelOf(e), candidates: L.candidates(e) })),
          anchors: links.slice(0, 900).map((a) => ({ href: a.getAttribute('href'), text: L.clean(a.innerText || a.getAttribute('aria-label')).slice(0, 60) })),
          priceMentions: (document.body.innerText.match(new RegExp(PRICE, 'g')) || []).length,
        };
      }, { PRICE });
      const paths = hp.anchors.map((a) => pathOf(a.href, base)).filter(Boolean);
      R.productPattern = topPattern(paths, PRODUCT_PATS); R.categoryPattern = topPattern(paths, CATEGORY_PATS);
      R.homepage = { title: hp.title, navigation: hp.nav, sections: hp.headings, buttons: hp.buttons, searchFields: hp.searchFields.map((s) => s.label || '(unlabelled)'), productLinksVisible: R.productPattern ? paths.filter((p) => p.includes(R.productPattern)).length : 0, productPattern: R.productPattern, categoryPattern: R.categoryPattern };
      if (hp.searchFields[0]) setSel('searchSelector', await pick(hp.searchFields[0].candidates));
      if (hp.nav.length) setSel('navigationSelector', { selector: 'nav a, header a', strategy: 'structure', stability: 'medium', matches: hp.nav.length });
      if (R.categoryPattern) setSel('categorySelector', { selector: `a[href*="${R.categoryPattern}"]`, strategy: 'href-pattern', stability: 'medium', matches: paths.filter((p) => p.includes(R.categoryPattern)).length });
      if (R.productPattern) setSel('productLinkSelector', { selector: `a[href*="${R.productPattern}"]`, strategy: 'href-pattern', stability: 'medium', matches: R.homepage.productLinksVisible });
      R.categoryLinks = [...new Map(hp.anchors.filter((a) => R.categoryPattern && (pathOf(a.href, base) || '').includes(R.categoryPattern)).map((a) => [pathOf(a.href, base).split('?')[0], { name: a.text, path: pathOf(a.href, base) }])).values()];
      sec('homepage', 'inspected');
      sec('navigation & search', 'inspected');
    } catch (e) { if (e instanceof Blocked) throw e; sec('homepage', 'failed', e.message); throw new Blocked(`Homepage could not be inspected: ${e.message}`); }

    // ---------- 2. categories and listings ----------
    sec('categories & listings', 'running');
    if (!R.categoryPattern) skip('categories & listings', 'No category link pattern recognised on the homepage');
    else {
      const total = R.categoryLinks.length, visit = R.categoryLinks.slice(0, cfg.maxCategories);
      for (const c of visit) {
        try {
          await go(origin + c.path);
          if (!R.productPattern) { // homepage had no product links: learn the pattern from the first listing page instead of guessing
            const hrefs = await inPage(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).slice(0, 600));
            R.productPattern = topPattern(hrefs.map((h) => pathOf(h, base)).filter(Boolean), PRODUCT_PATS);
            if (R.productPattern) { setSel('productLinkSelector', { selector: `a[href*="${R.productPattern}"]`, strategy: 'href-pattern', stability: 'medium', matches: hrefs.filter((h) => (h || '').includes(R.productPattern)).length }); if (R.homepage) R.homepage.productPattern = R.productPattern; }
          }
          if (!R.productPattern) { R.categories.push({ name: c.name, url: origin + c.path, error: 'Product link pattern not recognised on this listing page' }); continue; }
          const cards = await inPage(({ pat, PRICE }) => {
            const L = window.__lt, seen = new Set(), out = [];
            for (const a of document.querySelectorAll(`a[href*="${pat}"]`)) {
              const href = a.getAttribute('href'); if (seen.has(href) || !L.visible(a) && !a.querySelector('img')) continue; seen.add(href);
              let box = a, price = null; for (let i = 0; i < 6 && box; i++, box = box.parentElement) { const m = (box.innerText || '').match(new RegExp(PRICE)); if (m) { price = m[0]; break; } }
              const name = L.clean(a.getAttribute('aria-label') || a.innerText || a.querySelector('img')?.alt).slice(0, 110);
              out.push({ name, price, href });
            }
            const pager = document.querySelector('a[rel=next], [aria-label*="next page" i], nav[aria-label*="pagination" i], a[aria-label*="next" i]');
            return { cards: out.slice(0, 80), pagination: !!pager, h1: L.clean(document.querySelector('h1')?.innerText) };
          }, { pat: R.productPattern, PRICE });
          R.categories.push({ name: c.name || cards.h1 || c.path, url: origin + c.path, products: cards.cards.length, empty: cards.cards.length === 0, pagination: cards.pagination, sampleProducts: cards.cards.slice(0, 3).map((x) => x.name) });
          for (const p of cards.cards) if (!R.products.some((x) => x.path === p.href)) R.products.push({ name: p.name, price: p.price, path: pathOf(p.href, base), url: new URL(p.href, base).toString(), category: c.name || cards.h1 });
        } catch (e) { if (e instanceof Blocked) throw e; R.categories.push({ name: c.name, url: origin + c.path, error: e.message }); }
      }
      const failedCats = R.categories.filter((c) => c.error).length;
      sec('categories & listings', failedCats === R.categories.length ? 'failed' : 'inspected', `${R.categories.length} of ${total} categories inspected (limit ${cfg.maxCategories}); ${R.categories.filter((c) => c.empty).length} empty; ${failedCats} failed${total > visit.length ? '; remaining categories NOT inspected (raise limit)' : ''}`);
      if (total > visit.length) R.uninspected.push({ section: 'categories', reason: `${total - visit.length} categories beyond the configured limit of ${cfg.maxCategories}` });
    }

    // ---------- 3. product details ----------
    sec('product details', 'running');
    const sample = [];
    // up to two products per category: the first one may be sold out (disabled Add to cart), so a second gives the cart check something usable
    for (const c of R.categories) { for (const p of R.products.filter((x) => x.category === c.name && !sample.includes(x)).slice(0, 2)) { sample.push(p); if (sample.length >= cfg.maxProducts) break; } if (sample.length >= cfg.maxProducts) break; }
    if (!sample.length) skip('product details', 'No products were discovered to open');
    else {
      for (const p of sample) {
        try {
          await go(p.url);
          const d = await inPage(({ PRICE }) => {
            const L = window.__lt, v = L.visible, main = document.querySelector('main') || document.body;
            const h1 = main.querySelector('h1');
            // price: largest visible, non-struck-through element whose own text is a price
            const priceEls = [...main.querySelectorAll('*')].filter((e) => v(e) && [...e.childNodes].some((n) => n.nodeType === 3 && new RegExp(PRICE).test(n.textContent)) && !/line-through/.test(getComputedStyle(e).textDecorationLine));
            priceEls.sort((a, b) => parseFloat(getComputedStyle(b).fontSize) - parseFloat(getComputedStyle(a).fontSize));
            const price = priceEls[0];
            const variants = [];
            for (const s of main.querySelectorAll('select')) if (v(s)) variants.push({ kind: 'select', label: L.labelOf(s), options: [...s.options].map((o) => L.clean(o.text)).slice(0, 25), candidates: L.candidates(s) });
            const radios = {}; for (const r of main.querySelectorAll('input[type=radio], [role=radio]')) { const k = r.name || r.getAttribute('aria-label') || 'group'; (radios[k] ||= []).push(r); }
            for (const [k, rs] of Object.entries(radios)) variants.push({ kind: 'radio', label: k, options: rs.map((r) => L.labelOf(r) || L.clean(r.innerText)).filter(Boolean).slice(0, 25), candidates: L.candidates(rs[0]) });
            const swatches = [...main.querySelectorAll('[class*="swatch" i], [class*="variant" i] button, [data-variant]')].filter(v);
            if (swatches.length) variants.push({ kind: 'swatch', label: 'swatches', options: swatches.map((s) => L.clean(s.innerText || s.getAttribute('aria-label'))).filter(Boolean).slice(0, 25), candidates: L.candidates(swatches[0]) });
            const q = [...main.querySelectorAll('input[type=number], input[aria-label*="quantity" i], input[name*="qty" i], input[name*="quantity" i], input[class*="qty" i]')].find(v);
            const btn = (re) => [...main.querySelectorAll('button, a[role=button], input[type=submit]')].find((b) => v(b) && re.test(L.clean(b.innerText || b.value || b.getAttribute('aria-label'))));
            const add = btn(/add to (cart|bag|basket)/i), buy = btn(/buy now/i);
            const stock = (main.innerText.match(/\b(in stock|out of stock|sold out|currently unavailable|only \d+ left)\b/i) || [])[0] || null;
            return { name: L.clean(h1?.innerText), nameCandidates: h1 ? L.candidates(h1) : [], price: price ? L.clean(price.innerText).match(new RegExp(PRICE))?.[0] : null, priceCandidates: price ? L.candidates(price) : [],
              variants, quantity: q ? { value: q.value, min: q.min || null, max: q.max || null, candidates: L.candidates(q) } : null,
              addToCart: add ? { text: L.clean(add.innerText).slice(0, 60), disabled: add.disabled, candidates: L.candidates(add) } : null, buyNow: buy ? { text: L.clean(buy.innerText) } : null, stock };
          }, { PRICE });
          Object.assign(p, { detail: { name: d.name, price: d.price, variants: d.variants.map((x) => ({ kind: x.kind, label: x.label, options: x.options })), quantity: d.quantity && { value: d.quantity.value, min: d.quantity.min, max: d.quantity.max }, addToCart: d.addToCart && { text: d.addToCart.text, disabled: d.addToCart.disabled }, buyNow: !!d.buyNow, stock: d.stock } });
          if (d.name) p.name = d.name; if (d.price) p.price = d.price;
          setSel('productDetailSelector', await pick(d.nameCandidates, { max: 1 }));
          setSel('priceSelector', (await pick(d.priceCandidates, { max: 4 })) || { selector: `text=/${PRICE}/`, strategy: 'text-regex', stability: 'low', matches: 1 });
          if (d.variants[0]) { const vs = await pick(d.variants[0].candidates); // text of one option is product-specific: never present it as stable
            setSel('variantSelector', vs && vs.strategy === 'text' ? { ...vs, stability: 'low' } : vs, vs && vs.strategy === 'text' ? 'Based on one option\'s text (product-specific): review or leave unchecked; variants are optional' : undefined); }
          if (d.quantity) setSel('quantitySelector', await pick(d.quantity.candidates, { max: 2 }));
          if (d.addToCart) setSel('addToCartSelector', await pick(d.addToCart.candidates, { max: 3 }));
        } catch (e) { if (e instanceof Blocked) throw e; p.error = e.message; }
      }
      const ok = sample.filter((p) => p.detail).length;
      sec('product details', ok ? 'inspected' : 'failed', `${ok} of ${sample.length} product pages inspected`);
      if (!R.selectors.addToCartSelector) R.uninspected.push({ section: 'add to cart', reason: 'No visible Add to cart button was found on the inspected product pages' });
    }

    // ---------- 4-6. authentication, cart, checkout ----------
    const addPage = sample.find((p) => p.detail && p.detail.addToCart && !p.detail.addToCart.disabled);
    if (!cfg.inspectCart) {
      skip('cart', 'Cart inspection not enabled by the admin (it adds one test product to the test session cart)');
      skip('checkout', 'Requires cart inspection to be enabled');
      sec('authentication', 'not-inspected', 'Whether the cart needs sign-in is only detectable by attempting add-to-cart (enable cart inspection)');
    } else if (!addPage) {
      skip('cart', 'No product with a usable Add to cart button was found'); skip('checkout', 'No cart to continue from');
    } else {
      await inspectCartAndCheckout(addPage);
    }
  } catch (e) {
    if (e instanceof Blocked) { R.blocked = e.message; for (const s of R.sections) if (s.status === 'running') sec(s.name, 'blocked', e.message); R.auth.notes.push(`Stopped: ${e.message}. Cloudflare/rate limits were respected and not bypassed.`); }
    else if (!signal.aborted) { R.error = e.message; for (const s of R.sections) if (s.status === 'running') sec(s.name, 'failed', e.message); }
  } finally {
    try { await context.close(); } catch { /* browser may already be gone */ }
  }
  for (const n of ['homepage', 'navigation & search', 'categories & listings', 'product details', 'authentication', 'cart', 'checkout']) if (!R.sections.find((s) => s.name === n)) skip(n, R.blocked ? `Not reached: ${R.blocked}` : 'Not reached');
  skip('order confirmation', 'Cannot be inspected without placing an order, which discovery never does. Provide the confirmation selector from your sandbox or a manual order.');
  R.endedAt = new Date().toISOString();
  return R;

  // =====================================================================================
  async function inspectCartAndCheckout(prod) {
    sec('authentication', 'running'); sec('cart', 'running');
    await go(prod.url);
    // optional approved test session: saved browser session (already loaded) or configured test OTP account
    if (cfg.authMode === 'otp' && cfg.account) {
      sec('authentication', 'running', 'Signing in with the configured staging test account');
      const lr = await performOtpLogin(page, cfg.account, { ...cfg.login, targetUrl: base, timeoutMs: cfg.timeoutMs }, () => {});
      if (!lr.ok) { R.auth.notes.push(`Test account sign-in failed (${lr.category}): ${lr.message}`); sec('authentication', 'failed', lr.message); skip('cart', 'Sign-in failed, cannot continue'); skip('checkout', 'Sign-in failed'); return; }
      R.auth.signedInWith = 'test account (OTP)'; await go(prod.url);
    } else if (cfg.authMode === 'storageState') R.auth.signedInWith = 'saved browser session';

    const posts = []; const onResp = (r) => { if (r.request().method() !== 'GET' && /cart|basket|bag/i.test(r.url())) posts.push({ status: r.status(), path: new URL(r.url()).pathname }); };
    page.on('response', onResp);
    const addBtn = page.locator(R.selectors.addToCartSelector.selector).first();
    await addBtn.click(); await page.waitForTimeout(3500);
    page.off('response', onResp);
    const denied = posts.some((x) => x.status === 401 || x.status === 403) || /sign-?in|log-?in/i.test(page.url());
    if (denied) {
      R.auth.guestCartAvailable = false; R.auth.signInRequired = true;
      R.auth.notes.push(`Add to cart was rejected for an unauthenticated session (${posts.map((x) => `${x.status} ${x.path}`).join(', ') || 'redirected to sign-in'}).`);
      await inspectSignIn(); sec('cart', 'blocked', 'Authentication required to add to cart'); skip('checkout', 'Authentication required before checkout');
      return;
    }
    if (!posts.some((x) => x.status >= 200 && x.status < 300) && !(await page.locator('a[aria-label^="Cart"]:not([aria-label*="empty" i])').count())) {
      sec('authentication', 'inspected', 'No auth wall detected, but add-to-cart success could not be confirmed'); sec('cart', 'failed', 'Could not confirm the product was added'); skip('checkout', 'No confirmed cart'); return;
    }
    R.auth.guestCartAvailable = R.auth.signedInWith ? 'n/a (signed-in test session)' : true; R.auth.signInRequired = !!R.auth.signedInWith;
    sec('authentication', 'inspected', R.auth.signedInWith ? `Used ${R.auth.signedInWith}` : 'Guest cart works (no sign-in needed to add to cart)');

    // ---- cart ----
    const cartLink = await pick([{ selector: 'a[aria-label^="Cart"]', strategy: 'aria-label', stability: 'high' }, { selector: 'a[href*="/cart"]', strategy: 'href-pattern', stability: 'medium' }]);
    const cartHref = cartLink ? await page.locator(cartLink.selector).first().getAttribute('href') : '/cart';
    await go(new URL(cartHref || '/cart', base).toString());
    if (/sign-?in|log-?in/i.test(page.url())) { R.auth.signInRequired = true; sec('cart', 'blocked', 'Cart page redirected to sign-in'); skip('checkout', 'Authentication required'); return; }
    const cart = await readCart();
    if (!cart.items.length) { sec('cart', 'failed', 'Cart page opened but no line items were recognised (cart empty or unrecognised layout)'); skip('checkout', 'No cart items to continue from'); return; }
    R.cart = { inspected: true, path: new URL(page.url()).pathname, items: cart.items.map((i) => ({ name: i.name, quantity: i.quantity, prices: i.prices })), totals: cart.totals, controls: { quantityInput: !!cart.qtySel, increase: !!cart.incSel, decrease: !!cart.decSel, remove: !!cart.removeSel, checkout: !!cart.checkoutSel } };
    setSel('cartPath', { selector: R.cart.path, strategy: 'url', stability: 'high', matches: 1 });
    if (cartLink) setSel('cartLinkSelector', cartLink);
    const qtyPick = await pick(cart.qtyCands), rowPick = await pick(cart.rowCands, { max: 20 });
    setSel('cartItemSelector', rowPick || (qtyPick && { ...qtyPick, note: 'row container not stable; using quantity input per line' }));
    for (const [, t] of Object.entries(cart.totalSelectors)) {
      // the element holding both the label and its amount: parent of an exact-label element, or the element whose text starts with the label ("Total: $35")
      for (const sel of [`xpath=(//*[normalize-space(text())="${t}"])[1]/parent::*`, `xpath=(//*[starts-with(normalize-space(text()),"${t}")])[1]`]) {
        const loc = page.locator(sel), txt = (await loc.count().catch(() => 0)) ? await loc.first().innerText().catch(() => '') : '';
        if (new RegExp(PRICE).test(txt) && txt.length < 160) { setSel('cartTotalSelector', { selector: sel, strategy: 'label-container', stability: 'medium', matches: 1, note: `container of the "${t}" line` }); break; }
      }
      if (R.selectors.cartTotalSelector) break;
    }
    if (cart.checkoutSel) setSel('checkoutSelector', await pick(cart.checkoutCands));
    // quantity update (only if the admin allowed cart mutations)
    if (cfg.cartMutations && cart.incSel && cart.decSel) {
      const before = JSON.stringify((await readCart()).totals);
      await page.locator(cart.incSel.selector).first().click(); await page.waitForTimeout(1500);
      const afterInc = JSON.stringify((await readCart()).totals);
      await page.locator(cart.decSel.selector).first().click(); await page.waitForTimeout(1500);
      R.cart.quantityUpdate = { tested: true, totalsChangedOnIncrease: before !== afterInc, restored: JSON.stringify((await readCart()).totals) === before };
    } else R.cart.quantityUpdate = { tested: false, reason: cfg.cartMutations ? 'Increase/decrease controls not found' : 'Cart mutation tests not enabled' };
    sec('cart', 'inspected', `${cart.items.length} line item(s), totals: ${Object.keys(cart.totals).join(', ') || 'none recognised'}`);

    // ---- checkout (read-only) ----
    if (!cfg.inspectCheckout) { skip('checkout', 'Checkout inspection not enabled by the admin'); }
    else if (!cart.checkoutSel) skip('checkout', 'No checkout button/link recognised on the cart page');
    else {
      sec('checkout', 'running');
      await page.locator(cart.checkoutSel.selector).first().click(); await page.waitForLoadState('load').catch(() => {}); await page.waitForTimeout(2500);
      if (await challenged()) { R.auth.cloudflareChallenge = true; sec('checkout', 'blocked', 'Bot challenge at checkout'); }
      else if (/sign-?in|log-?in/i.test(page.url())) { R.auth.signInRequired = true; await inspectSignIn(); sec('checkout', 'blocked', 'Checkout requires sign-in'); }
      else await readCheckout();
    }
    // clean up our own test data
    if (cfg.cartMutations) {
      await go(new URL(R.cart.path, base).toString()); const rm = (await readCart()).removeSel;
      if (rm) { await page.locator(rm.selector).first().click(); await page.waitForTimeout(1500); R.cart.testItemRemoved = (await readCart()).items.length === 0; }
      else R.cart.testItemRemoved = false;
    } else R.cart.testItemRemoved = false;
    if (!R.cart.testItemRemoved) R.auth.notes.push('The test product remains in the test session cart (cleanup not run or remove control not found).');
  }

  async function readCart() {
    const d = await inPage(({ PRICE }) => {
      const L = window.__lt, main = document.querySelector('main') || document.body, re = new RegExp(PRICE);
      const qty = [...main.querySelectorAll('input[type=number], input[aria-label*="quantity" i], input[name*="qty" i], input[name*="quantity" i], input[class*="qty" i]')].filter(L.visible);
      const items = qty.map((q) => {
        let row = q.closest('li, tr, article');
        if (!row) { row = q; for (let i = 0; i < 6 && row; i++) { row = row.parentElement; if (row && row !== main && re.test(row.innerText || '')) break; } }
        const txt = L.clean(row ? row.innerText : ''), link = row && row.querySelector('a[href]');
        return { name: link ? L.clean(link.innerText || link.getAttribute('aria-label')).slice(0, 100) : txt.slice(0, 60), quantity: q.value, prices: txt.match(new RegExp(PRICE, 'g')) || [], row: row && row !== main ? L.candidates(row) : [] };
      });
      const lines = (main.innerText || '').split('\n').map(L.clean).filter(Boolean), totals = {}, labels = {};
      lines.forEach((ln, i) => { const m = ln.match(/^(sub-?total|grand total|order total|total|delivery(?: charges?| fee)?|shipping|discount|savings|tax(?:es)?|gst|coupon)\b\s*:?\s*(.*)$/i); if (m) { const amt = (m[2].match(re) || [])[0] || (lines[i + 1] && (lines[i + 1].match(new RegExp('^' + PRICE + '$')) || [])[0]); if (amt) { const k = m[1].toLowerCase(); totals[k] = amt; labels[k] = ln.split(/[:\d₹$€£]/)[0].trim() || m[1]; } } });
      const find = (re2, excl) => [...main.querySelectorAll('button, a, [role=button]')].find((b) => L.visible(b) && re2.test(L.clean(b.innerText || b.getAttribute('aria-label'))) && !(excl && excl.test(L.clean(b.innerText || b.getAttribute('aria-label')))));
      const inc = find(/increase|plus|^\+$/i), dec = find(/decrease|minus|^[-−]$/i), rem = find(/remove|delete|trash/i), co = find(/checkout|proceed/i, /place order|pay now/i);
      return { items, totals, labels, qtyCands: qty[0] ? L.candidates(qty[0]) : [], inc: inc ? L.candidates(inc) : null, dec: dec ? L.candidates(dec) : null, rem: rem ? L.candidates(rem) : null, co: co ? L.candidates(co) : null };
    }, { PRICE });
    const totalKeys = ['grand total', 'order total', 'total', 'subtotal', 'sub-total'].filter((k) => d.labels[k]);
    return { items: d.items, totals: d.totals, qtyCands: d.qtyCands, rowCands: d.items[0]?.row || [], totalSelectors: Object.fromEntries(totalKeys.map((k) => [k, d.labels[k]])),
      incSel: d.inc && (await pick(d.inc)), decSel: d.dec && (await pick(d.dec)), removeSel: d.rem && (await pick(d.rem)), checkoutCands: d.co || [], checkoutSel: d.co && (await pick(d.co)), qtySel: d.qtyCands.length ? await pick(d.qtyCands) : null };
  }

  async function readCheckout() {
    const d = await inPage(({ PRICE }) => {
      const L = window.__lt, v = L.visible, root = document.querySelector('main') || document.body;
      const groups = {}, fields = [];
      for (const e of root.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')) {
        if (!v(e) && e.type !== 'radio' && e.type !== 'checkbox') continue;
        if (e.type === 'radio') { const k = e.name || 'radio'; (groups[k] ||= []).push({ label: L.labelOf(e) || L.clean(e.closest('label')?.innerText), cands: L.candidates(e), checked: e.checked }); continue; }
        const label = L.labelOf(e);
        fields.push({ tag: e.tagName.toLowerCase(), type: e.type || e.tagName.toLowerCase(), name: e.name || null, label, placeholder: e.placeholder || null, autocomplete: e.autocomplete || null,
          required: e.required || e.getAttribute('aria-required') === 'true' || /\*\s*$/.test(label), options: e.tagName === 'SELECT' ? [...e.options].map((o) => L.clean(o.text)).slice(0, 40) : undefined, cands: L.candidates(e) });
      }
      // trigger client-side validation WITHOUT submitting: focus and blur empty required fields
      const requiredEls = [...root.querySelectorAll('input[required], select[required], textarea[required], [aria-required="true"]')].filter((e) => v(e) && !e.value);
      requiredEls.slice(0, 15).forEach((e) => { e.focus(); e.blur(); });
      const messages = [...root.querySelectorAll('[role=alert], .error, .invalid-feedback, [class*="error" i], [aria-invalid="true"] ~ *')].filter(v).map((m) => L.clean(m.innerText)).filter((t) => t && t.length < 160);
      const txt = root.innerText;
      const iframes = [...document.querySelectorAll('iframe')].map((f) => { try { return new URL(f.src).hostname; } catch { return ''; } }).filter(Boolean);
      const payRe = /(credit|debit|card|upi|net ?banking|wallet|cash on delivery|cod|pay ?pal|stripe|razorpay|emi|pay on delivery|bank transfer)/i;
      const payment = [...root.querySelectorAll('label, button, [role=radio], [role=tab]')].filter((e) => v(e) && payRe.test(L.clean(e.innerText)) && L.clean(e.innerText).length < 60).map((e) => L.clean(e.innerText));
      const delivery = Object.entries(groups).filter(([k, g]) => /deliver|ship|method/i.test(k + g.map((x) => x.label).join(' '))).map(([k, g]) => ({ name: k, options: g.map((x) => x.label) }));
      const place = [...root.querySelectorAll('button, input[type=submit]')].find((b) => v(b) && /place (your )?order|pay now|complete (order|purchase)|confirm order/i.test(L.clean(b.innerText || b.value)));
      const sumEl = [...root.querySelectorAll('section, aside, div')].find((e) => v(e) && /order summary|your order|summary/i.test(L.clean(e.querySelector('h1,h2,h3,h4')?.innerText || '')));
      return { fields, groups: Object.entries(groups).map(([k, g]) => ({ name: k, options: g.map((x) => x.label), cands: g[0].cands })), messages: [...new Set(messages)].slice(0, 15), payment: [...new Set(payment)].slice(0, 15), delivery, gateways: [...new Set(iframes)],
        place: place ? { text: L.clean(place.innerText || place.value), cands: L.candidates(place) } : null, summary: sumEl ? { text: L.clean(sumEl.innerText).slice(0, 300), cands: L.candidates(sumEl) } : null, totalsMentioned: (txt.match(new RegExp(PRICE, 'g')) || []).length };
    }, { PRICE });
    const TOKEN = [[/e-?mail/i, '{email}'], [/first|given/i, '{firstName}'], [/last|sur|family/i, '{lastName}'], [/^name$|full.?name|^name\b/i, '{firstName} {lastName}'], [/phone|mobile|tel/i, '{phone}'], [/address|street|line ?1/i, '{address}'], [/city|town/i, '{city}'], [/state|province|region/i, '{state}'], [/zip|pin ?code|postal/i, '{zip}'], [/country/i, '{country}']];
    const fields = []; const mapping = [];
    for (const f of d.fields) {
      const sel = await pick(f.cands, { max: 2 });
      fields.push({ label: f.label || f.placeholder || f.name || '(unlabelled)', type: f.type, name: f.name, required: f.required, autocomplete: f.autocomplete, options: f.options, selector: sel?.selector || null, strategy: sel?.strategy || null, stability: sel?.stability || null });
      const hay = `${f.autocomplete || ''} ${f.name || ''} ${f.label || ''} ${f.placeholder || ''} ${f.type}`;
      const tok = f.tag === 'input' || f.tag === 'textarea' ? TOKEN.find(([re]) => re.test(hay)) : null;
      if (sel && tok) mapping.push({ selector: sel.selector, value: tok[1], label: f.label || f.name });
    }
    R.checkout = { inspected: true, url: new URL(page.url()).pathname, fields, requiredFields: fields.filter((f) => f.required).map((f) => f.label), choiceGroups: d.groups.map((g) => ({ name: g.name, options: g.options })), deliveryMethods: d.delivery, paymentOptions: d.payment, paymentGateways: d.gateways, validationMessages: d.messages, orderSummary: d.summary ? d.summary.text : null, placeOrderButton: d.place ? { text: d.place.text, clicked: false } : null };
    if (mapping.length) R.selectors.shippingFields = { value: mapping, strategy: 'label/name heuristics', stability: 'medium', note: 'Review each mapping; tokens: {firstName} {lastName} {email} {phone} {address} {city} {state} {zip} {country}' };
    if (d.summary) setSel('orderSummarySelector', await pick(d.summary.cands, { max: 2 }));
    if (d.place) setSel('placeOrderSelector', await pick(d.place.cands, { max: 2 }), 'Located only; NEVER clicked during discovery');
    if (!d.fields.length && !d.groups.length) { sec('checkout', 'failed', 'Checkout page opened but no form fields were recognised (may be multi-step, in an iframe, or need an address first)'); R.checkout.inspected = false; }
    else sec('checkout', 'inspected', `${fields.length} field(s), ${R.checkout.requiredFields.length} required, ${d.payment.length} payment option(s)${d.gateways.length ? '; payment iframe(s): ' + d.gateways.join(', ') : ''}. Order was NOT placed.`);
  }

  async function inspectSignIn() {
    // Read-only: describe the authentication screen and stop. Nothing is typed or submitted.
    try {
      if (!/sign-?in|log-?in/i.test(page.url())) {
        let link = page.locator('a[href*="sign-in" i], a[href*="login" i]');
        if (!(await link.count())) { await go(`${origin}/cart`).catch(() => {}); link = page.locator('a[href*="sign-in" i], a[href*="login" i]'); } // the cart page links to sign-in
        if (await link.count()) await go(new URL(await link.first().getAttribute('href'), base).toString());
      }
      const s = await inPage(() => {
        const L = window.__lt, root = document.querySelector('main') || document.body;
        const email = root.querySelector('input[type=email], input[name*=email i], input[autocomplete=email]'), pass = root.querySelector('input[type=password]');
        const btn = [...root.querySelectorAll('button')].find((b) => L.visible(b) && /send|continue|sign in|log in|next/i.test(L.clean(b.innerText)));
        return { text: L.clean(root.innerText).slice(0, 200), email: email ? L.candidates(email) : null, hasPassword: !!pass, btn: btn ? { text: L.clean(btn.innerText), cands: L.candidates(btn) } : null, turnstile: !!document.querySelector('input[name="cf-turnstile-response"], iframe[src*="turnstile"], .cf-turnstile') };
      });
      R.auth.method = /code|otp|one-time/i.test(s.text) && !s.hasPassword ? 'email-otp' : s.hasPassword ? 'password' : s.email ? 'email (method unclear)' : 'unknown';
      R.auth.turnstile = s.turnstile; R.auth.signInPath = new URL(page.url()).pathname; R.auth.screenText = s.text;
      if (s.email) setSel('usernameSelector', await pick(s.email, { max: 2 }));
      if (s.btn) setSel('submitSelector', await pick(s.btn.cands, { max: 2 }));
      setSel('loginPath', { selector: R.auth.signInPath, strategy: 'url', stability: 'high', matches: 1 });
      R.auth.notes.push(`Stopped at the authentication screen (${R.auth.method}${s.turnstile ? ', Cloudflare Turnstile present' : ''}). Provide an approved staging test account with a fixed test code, or a saved authenticated browser session, to inspect the cart and checkout. Cloudflare was not bypassed.`);
      sec('authentication', 'blocked', `Sign-in required (${R.auth.method}); inspection stopped at the authentication screen`);
    } catch (e) { sec('authentication', 'blocked', `Sign-in required; the sign-in screen could not be inspected (${e.message})`); }
  }
}
