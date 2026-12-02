// Shopping-journey EVIDENCE for one virtual user (one real browser session):
// Electrical menu -> parent category -> first child category (a filter on the real site) -> first IN-STOCK product -> product page -> Add to cart
// -> verify API + cart -> Remove -> verify API + cart. Every step ends PASS / FAILED / UNVERIFIED / SKIPPED, decided from backend responses and the
// real cart state, never from a screenshot alone. Screenshots are viewport JPEGs saved per user. Never places an order.
import fs from 'node:fs';
import path from 'node:path';
import { performLogin, scrub, categorize, sleep, visible } from './session.js';
import { cloudflareGate, cfEventPayload } from './cloudflare.js';
import { esc, idFromUrl, safeUrl, redact, roll, watchApi as kitWatch, readCartState } from './kit.js';

const LABELS = { login: 'Sign in', homepage: 'Homepage', navigation: 'Electrical navigation', parent_category: 'Parent category', child_category: 'Child category', product: 'Product details', add_to_cart: 'Add to cart', remove: 'Remove from cart' };
const ORDER = ['homepage', 'navigation', 'parent_category', 'child_category', 'product', 'add_to_cart', 'remove'];
export const MANDATORY_SHOTS = ['product-details', 'cart-after-add', 'cart-after-remove'];
const NAV_STEPS = new Set(['homepage', 'parent_category', 'child_category', 'product']);

class Check extends Error { constructor(cat, msg) { super(msg); this.cat = cat; } }

export async function runEvidenceSession(browser, spec, cfg, emit, run) {
  const E = cfg.evidence || {}, navLabel = E.navLabel || 'Electrical';
  const ev = (type, data = {}) => emit({ t: Date.now(), sessionId: spec.id, type, ...data });
  const track = (p) => run.track && run.track(spec.id, p);
  const dir = run.evidenceDir(spec.id), t0 = Date.now();
  const man = { sessionId: spec.id, startedAt: new Date().toISOString(), endedAt: null, product: null, steps: [], screenshots: [], notes: [], verdict: 'PENDING', cleanup: null };
  const keyOnly = cfg.evidenceLevel === 'key';
  let context, page, video = null, current = 'homepage', cartUrl = null, productCtx = null;
  ev('started');

  const settle = async () => { await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); await sleep(400); };
  async function shot(name) {
    if (!page) return null;
    if (keyOnly && !MANDATORY_SHOTS.includes(name) && !name.startsWith('error-') && !name.endsWith('-failed')) return null;   // fewer screenshots at high concurrency
    const file = `${String(man.screenshots.length + 1).padStart(2, '0')}-${name}.jpg`;
    try {
      await page.screenshot({ path: path.join(dir, file), type: 'jpeg', quality: 60, timeout: 8000 });                      // viewport only, never full-page
      const size = fs.statSync(path.join(dir, file)).size;
      man.screenshots.push({ name, file, size, at: new Date().toISOString(), url: safeUrl(page.url()), ...(size < 8000 ? { suspectBlank: true } : {}) });   // a nearly empty picture is flagged, never silently accepted
      return file;
    } catch (e) { man.notes.push(`Screenshot "${name}" could not be captured: ${String(e.message).split('\n')[0]}`); return null; }
  }
  const rec = (id, status, extra = {}) => {
    const r = { id, label: LABELS[id], status, at: new Date().toISOString(), ...extra }; man.steps.push(r);
    if (extra.ms != null) ev('step', { step: id === 'parent_category' ? 'category' : id === 'child_category' ? 'listing' : id, ms: extra.ms, ok: status === 'PASS', unverified: status === 'UNVERIFIED', nav: NAV_STEPS.has(id) });
    return r;
  };
  const section = (s, a) => track({ section: s, action: a });
  /** Waits for a legitimate Cloudflare verification; if it does not succeed the journey stops here with the exact reason. Never clicks, refreshes or retries. */
  const cfStop = async (resp, stepId) => {
    const cf = await cloudflareGate(page, { resp, cfg: cfg.cloudflare, signal: run.signal, onState: (s) => section('Cloudflare', `Verification: ${s.label}${s.manualWait ? ' (waiting for the authorized tester)' : ''}`) });
    if (cf.state !== 'none') ev('cloudflare', cfEventPayload(cf, spec.id));
    if (!cf.ok) { man.cloudflareBlocked = true; await shot('error-cloudflare'); rec(stepId, 'FAILED', { error: cf.message, category: 'bot_protection' }); throw new Check('stop', stepId); }
  };

  const watchApi = (methods, pathRe) => kitWatch(page, methods, pathRe);
  const apiView = (a) => (a ? { method: a.method, url: a.url, status: a.status, ms: a.ms, requestBody: a.requestBody, responseBody: a.responseBody } : null);

  const readCart = (pid, name) => readCartState(page, { cartUrl, pid, name, settle });

  async function finish(verdictStep) {
    const ids = man.steps.map((s) => s.id);
    for (const id of [...(E.requireLogin ? ['login'] : []), ...ORDER]) if (!ids.includes(id)) man.steps.push({ id, label: LABELS[id], status: 'SKIPPED', at: new Date().toISOString(), details: verdictStep ? `Not attempted: ${LABELS[verdictStep]} did not succeed.` : 'Not attempted.' });
    man.steps.sort((a, b) => ['login', ...ORDER].indexOf(a.id) - ['login', ...ORDER].indexOf(b.id));
    const real = man.steps.filter((s) => s.status !== 'SKIPPED');
    man.verdict = real.some((s) => s.status === 'FAILED') ? 'FAILED' : real.some((s) => s.status === 'UNVERIFIED') || real.length < ORDER.length ? 'UNVERIFIED' : 'PASS';
    man.endedAt = new Date().toISOString();
    const bad = man.steps.find((s) => s.status === 'FAILED') || man.steps.find((s) => s.status === 'UNVERIFIED');
    const message = bad ? scrub(`${bad.label}: ${bad.error || bad.details || (bad.checks || []).filter((c) => c.status !== 'PASS' && c.status !== 'INFO').map((c) => `${c.name} ${c.status}${c.detail ? ' (' + c.detail + ')' : ''}`).join('; ') || bad.status}`, spec) : '';
    if (man.verdict === 'PASS') ev('journey_ok', { journeyMs: Date.now() - t0, ordered: false });
    else if (man.verdict === 'FAILED') ev('journey_failed', { category: man.cloudflareBlocked ? 'bot_protection' : bad && /Add|Remove/.test(bad.label) ? 'functional_failure' : 'navigation_failure', step: bad ? bad.id : 'journey', message });
    else ev('journey_unverified', { step: bad ? bad.id : 'journey', message });
    const add = man.steps.find((s) => s.id === 'add_to_cart'), rem = man.steps.find((s) => s.id === 'remove');
    ev('evidence_done', { verdict: man.verdict, add: add && add.status, remove: rem && rem.status, product: man.product && man.product.name });
    run.evidenceDone && run.evidenceDone(spec.id, man);
    track({ status: man.verdict === 'FAILED' ? 'failed' : 'finished', action: `Evidence journey ${man.verdict.toLowerCase()}`, error: man.verdict === 'PASS' ? null : message });
  }

  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...(run.contextOptions ? run.contextOptions(spec) : {}) });
    page = await context.newPage();
    if (run.register) run.register(spec.id, page, context);
    if (spec.record) video = page.video();
    page.setDefaultTimeout(cfg.timeoutMs); page.setDefaultNavigationTimeout(cfg.timeoutMs);
    cartUrl = new URL(E.cartPath || '/cart', cfg.targetUrl).toString();
    track({ status: 'running', section: 'Starting', action: 'Browser started', error: null });

    if (E.requireLogin) {
      current = 'login'; section('Login', 'Signing in with this user\'s own test account');
      const rLogin = await page.goto(cfg.targetUrl, { waitUntil: 'load' }); await cfStop(rLogin, 'login'); await settle();   // sign-in starts from the homepage (the login link is found there)
      const lr = await performLogin(page, spec, { ...cfg }, () => {});
      if (lr.cloudflare) ev('cloudflare', cfEventPayload(lr.cloudflare, spec.id));
      if (!lr.ok) { await shot('error-login'); rec('login', 'FAILED', { error: scrub(lr.message, spec), category: lr.category }); throw new Check('stop', 'login'); }
      rec('login', 'PASS', { ms: lr.loginTotalMs });
    }

    // 1. homepage
    current = 'homepage'; section('Homepage', 'Opening the homepage');
    let t = Date.now(); const r0 = await page.goto(cfg.targetUrl, { waitUntil: 'load' }); await cfStop(r0, 'homepage'); await settle();
    if (!r0 || r0.status() >= 400) { await shot('error-homepage'); rec('homepage', 'FAILED', { error: `Homepage returned HTTP ${r0 ? r0.status() : 'no response'}`, ms: Date.now() - t }); throw new Check('stop', 'homepage'); }
    rec('homepage', 'PASS', { ms: Date.now() - t, screenshots: [await shot('homepage')] });

    // 2. Electrical in the navigation menu, then 3. the parent category it opens
    current = 'navigation'; section('Homepage', `Opening "${navLabel}" in the menu`);
    const link = page.locator('nav a, header a').filter({ hasText: new RegExp(`^\\s*${esc(navLabel)}\\s*$`, 'i') }).first();
    if (!(await link.count()) || !(await visible(link))) { await shot('error-navigation'); rec('navigation', 'FAILED', { error: `The "${navLabel}" menu item was not found` }); throw new Check('stop', 'navigation'); }
    await link.hover(); await sleep(300);
    rec('navigation', 'PASS', { details: `Menu item "${navLabel}" found`, screenshots: [await shot('navigation-electrical')] });
    current = 'parent_category'; section('Category', `Opening the "${navLabel}" parent category`);
    const homeUrl = page.url(); t = Date.now();
    await link.click();
    await page.waitForURL((u) => u.toString() !== homeUrl, { timeout: cfg.timeoutMs }).catch(() => {});      // single-page sites change the page without a full load
    await page.waitForLoadState('load'); await settle();
    // wait until the page has actually RENDERED its content (heading equals the menu name, or products are listed) before reading or photographing it
    await page.waitForFunction((l) => { const h = ((document.querySelector('h1') || {}).innerText || '').trim(); return new RegExp('^\s*' + l + '\s*$', 'i').test(h) || document.querySelectorAll('a[href*="/p/"]').length > 0; }, esc(navLabel), { timeout: Math.min(cfg.timeoutMs, 12000) }).catch(() => {});
    await settle();
    const h1 = ((await page.locator('h1').first().innerText().catch(() => '')) || '').trim();
    const urlChanged = page.url() !== homeUrl;
    if (!urlChanged) { await shot('error-parent-category'); rec('parent_category', 'FAILED', { error: `Clicking "${navLabel}" did not open a new page (still on the homepage)`, ms: Date.now() - t }); throw new Check('stop', 'parent_category'); }
    // strict: the heading must BE the menu name, or the address must contain it. A homepage tagline that merely mentions it does not count.
    const parentOk = new RegExp(`^\s*${esc(navLabel)}\s*$`, 'i').test(h1) || new RegExp(esc(navLabel), 'i').test(new URL(page.url()).pathname);
    rec('parent_category', parentOk ? 'PASS' : 'UNVERIFIED', { ms: Date.now() - t, details: `Page heading: "${h1 || '(none)'}"`, url: safeUrl(page.url()), screenshots: [await shot('parent-category')], ...(parentOk ? {} : { error: `The page opened, but neither its heading nor its address matches "${navLabel}"` }) });

    // 4. first child category: the real site renders these as FILTERS in the sidebar (URL gets ?category=..); links are handled too
    current = 'child_category'; section('Category', 'Choosing the first child category');
    const before = { url: page.url(), cards: await page.locator(E.productLinkSelector || 'a[href*="/p/"]').count() };
    const handle = await page.evaluateHandle(() => {
      const bad = /^(sub-?)?categor(y|ies)$|show \d* ?more|view all|clear|reset/i;
      const heads = [...document.querySelectorAll('aside h2, aside h3, aside h4, aside legend, aside summary, aside div, aside span, aside p')].filter((e) => e.offsetParent && /^(sub-?)?categor(y|ies)$/i.test((e.innerText || '').trim()));
      for (const h of heads) { let box = h; for (let i = 0; i < 4 && box; i++, box = box.parentElement) { const items = [...box.querySelectorAll('li label, li a[href], label')].filter((e) => e.offsetParent && (e.innerText || '').trim().length > 1 && !bad.test((e.innerText || '').trim())); if (items.length) return items[0]; } }
      const main = document.querySelector('main') || document.body; const here = location.pathname;
      return [...main.querySelectorAll('a[href*="/c/"]')].find((a) => a.offsetParent && !a.closest('header, nav') && a.getAttribute('href').split('?')[0] !== here && (a.innerText || '').trim().length > 1) || null;
    });
    const child = handle.asElement();
    if (!child) { await shot('error-child-category'); rec('child_category', 'FAILED', { error: `No child category was found under "${navLabel}"` }); throw new Check('stop', 'child_category'); }
    const childName = (await child.innerText()).split('\n')[0].trim();
    t = Date.now(); await child.click(); await page.waitForURL((u) => u.toString() !== before.url, { timeout: 8000 }).catch(() => {});
    await page.waitForLoadState('load'); await settle();
    await page.locator(E.productLinkSelector || 'a[href*="/p/"]').first().waitFor({ state: 'visible', timeout: Math.min(cfg.timeoutMs, 15000) }).catch(() => {});   // wait for the filtered list to render
    await settle();
    const after = { url: page.url(), cards: await page.locator(E.productLinkSelector || 'a[href*="/p/"]').count() };
    const changed = after.url !== before.url || after.cards !== before.cards;
    if (!after.cards) { await shot('error-child-category'); rec('child_category', 'FAILED', { error: `"${childName}" shows no products`, childName }); throw new Check('stop', 'child_category'); }
    rec('child_category', changed ? 'PASS' : 'UNVERIFIED', { ms: Date.now() - t, childName, details: `Selected "${childName}": ${before.cards} -> ${after.cards} product links${after.url !== before.url ? ', URL updated' : ''}`, url: safeUrl(after.url), screenshots: [await shot('child-category')], ...(changed ? {} : { error: 'Clicking the child category changed neither the page nor the product list' }) });

    // 5. first IN-STOCK product, then 6. its details page
    current = 'product'; section('Product list', 'Looking for the first in-stock product');
    const cands = await page.evaluate((sel) => {
      const seen = new Set(), out = [];
      for (const a of document.querySelectorAll(sel)) {
        const href = a.href; if (seen.has(href)) continue; seen.add(href);
        let box = a, txt = ''; for (let i = 0; i < 6 && box; i++, box = box.parentElement) { txt = box.innerText || ''; if (/in stock|out of stock|sold out|unavailable/i.test(txt) || i === 5) break; }
        const known = /in stock|out of stock|sold out|unavailable/i.test(txt);
        out.push({ href, name: (a.getAttribute('aria-label') || a.innerText || '').trim().split('\n')[0].slice(0, 100), inStock: known ? /in stock/i.test(txt) && !/out of stock|sold out|unavailable/i.test(txt) : null });
      } return out.slice(0, 40);
    }, E.productLinkSelector || 'a[href*="/p/"]');
    const skippedOos = [];
    let chosen = null; t = Date.now();
    for (const c of cands.filter((x) => x.inStock !== false).slice(0, 5)) {
      await page.goto(c.href, { waitUntil: 'load' }); await settle();
      const info = await page.evaluate(() => { const txt = (document.querySelector('main') || document.body).innerText || ''; const b = [...document.querySelectorAll('button')].find((x) => /add to (cart|bag|basket)/i.test(x.innerText || '')); return { inStock: /in stock/i.test(txt) && !/out of stock|sold out|currently unavailable/i.test(txt), canAdd: !!b && !b.disabled, name: (document.querySelector('h1')?.innerText || '').trim() }; });
      if (info.inStock && info.canAdd) { chosen = { ...c, name: info.name || c.name, id: idFromUrl(c.href) }; break; }
      skippedOos.push(info.name || c.name);
    }
    cands.filter((x) => x.inStock === false).slice(0, 3).forEach((x) => skippedOos.push(`${x.name} (listed out of stock)`));
    if (!chosen) { await shot('error-product'); rec('product', 'FAILED', { error: 'No in-stock product with an enabled Add to cart button was found', skippedOutOfStock: skippedOos }); throw new Check('stop', 'product'); }
    man.product = { id: chosen.id, name: chosen.name, url: safeUrl(chosen.href) };
    section('Product page', `Viewing "${chosen.name}"`);
    rec('product', 'PASS', { ms: Date.now() - t, product: man.product, details: `First in-stock product: "${chosen.name}"${skippedOos.length ? `; skipped ${skippedOos.length} unavailable` : ''}`, skippedOutOfStock: skippedOos, screenshots: [await shot('product-details')] });
    productCtx = { id: chosen.id, name: chosen.name };

    // 7. ADD TO CART: real backend request + response, then the user's real cart
    current = 'add_to_cart'; section('Product page', 'Adding the product to the cart');
    const addBtn = page.locator(E.addToCartSelector || 'button:visible:has-text("Add to cart")').first();
    const wa = watchApi(['POST', 'PUT', 'PATCH'], /cart|basket|bag/i);
    await addBtn.click(); const api = await wa.first(); wa.stop(); await sleep(500);
    const addChecks = []; let addShots = [];
    if (!api) {
      await shot('error-add-to-cart');
      rec('add_to_cart', 'FAILED', { error: 'No cart request was sent to the backend after clicking Add to cart', checks: [{ name: 'Backend request sent', status: 'FAILED' }] });
    } else {
      const ok2 = api.status >= 200 && api.status < 300;
      addChecks.push({ name: 'Backend response successful', status: ok2 ? 'PASS' : 'FAILED', detail: `${api.method} ${api.path} -> HTTP ${api.status} in ${api.ms} ms` });
      const payload = `${api.rawRequest} ${api.rawResponse}`, shape = chosen.id && chosen.id.match(/^([a-z]+_)/i);
      const others = shape ? (payload.match(new RegExp(`${esc(shape[1])}[a-z0-9]+`, 'gi')) || []).filter((x) => x !== chosen.id) : [];
      if (chosen.id && payload.includes(chosen.id)) addChecks.push({ name: 'Correct product identifier in the request/response', status: 'PASS', detail: chosen.id });
      else if (others.length) addChecks.push({ name: 'Correct product identifier in the request/response', status: 'FAILED', detail: `expected ${chosen.id}, backend mentions ${[...new Set(others)].join(', ')}` });
      else addChecks.push({ name: 'Correct product identifier in the request/response', status: 'INFO', detail: 'the API payload does not contain the product id; identity is confirmed through the cart instead' });
      if (!ok2) {
        await shot('error-add-to-cart');
        rec('add_to_cart', 'FAILED', { api: apiView(api), checks: addChecks, error: `Add to cart was rejected: HTTP ${api.status}` });
      } else {
        await shot('add-clicked');
        current = 'add_to_cart'; section('Cart', 'Checking the cart contents');
        const cart = await readCart(chosen.id, chosen.name);
        const shotAdd = await shot('cart-after-add'); addShots = [shotAdd];
        if (cart.signin) addChecks.push({ name: 'Product visible in this user\'s cart', status: 'UNVERIFIED', detail: 'the cart page asks to sign in, so this user\'s cart could not be read' });
        else if (cart.present) addChecks.push({ name: 'Product visible in this user\'s cart', status: 'PASS', detail: `cart shows "${chosen.name}"` });
        else if (cart.recognized) addChecks.push({ name: 'Product visible in this user\'s cart', status: 'FAILED', detail: 'the backend said OK but the product is NOT in the cart' });
        else addChecks.push({ name: 'Product visible in this user\'s cart', status: 'UNVERIFIED', detail: 'the cart page layout could not be interpreted' });
        if (cart.present) addChecks.push(cart.qty == null ? { name: 'Quantity is 1', status: 'UNVERIFIED', detail: 'quantity is not shown in a readable form' } : { name: 'Quantity is 1', status: cart.qty === 1 ? 'PASS' : 'FAILED', detail: `cart quantity ${cart.qty}` });
        if (cart.apiObserved) addChecks.push({ name: 'Cart API lists the product', status: cart.apiHit ? 'PASS' : (cart.present ? 'INFO' : 'FAILED'), detail: cart.apiHit ? 'found in the cart JSON' : 'cart JSON does not mention the product id' });
        const st = roll(addChecks.filter((c) => c.status !== 'INFO'));
        rec('add_to_cart', st, { ms: api.ms, api: apiView(api), checks: addChecks, screenshots: addShots, product: man.product, ...(st === 'FAILED' ? { error: addChecks.filter((c) => c.status === 'FAILED').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
        if (st !== 'FAILED' && cart.removeFound) productCtx.cart = cart;
        if (st !== 'FAILED') productCtx.added = true;
      }
    }

    // 8. REMOVE: only if the product really was added
    if (!productCtx.added) {
      man.cleanup = { status: 'SKIPPED', note: 'Removal was not attempted because the product was not added to the cart.' };
      throw new Check('stop', 'add_to_cart');
    }
    current = 'remove'; section('Cart', 'Removing the test product from the cart');
    const rmChecks = [];
    let cart2 = productCtx.cart || (await readCart(chosen.id, chosen.name));
    if (!cart2.removeFound || !(await page.locator('[data-lt-remove="1"]').count())) cart2 = await readCart(chosen.id, chosen.name);
    if (!cart2.removeFound) {
      await shot('remove-failed-cart-state');
      man.cleanup = { status: 'FAILED', note: 'No Remove control was found for the test product. It may remain in the test cart.' };
      rec('remove', 'FAILED', { checks: [{ name: 'Remove control found', status: 'FAILED' }], error: man.cleanup.note });
    } else {
      const wr = watchApi(['DELETE', 'POST', 'PATCH', 'PUT'], /cart|basket|bag/i);
      t = Date.now(); await page.locator('[data-lt-remove="1"]').first().click(); const rapi = await wr.first(); wr.stop(); await sleep(900); await page.waitForLoadState('load').catch(() => {}); await settle();
      const removedShot = await shot('cart-after-remove');
      if (!rapi) rmChecks.push({ name: 'Backend response successful', status: 'FAILED', detail: 'no cart request was sent after clicking Remove' });
      else rmChecks.push({ name: 'Backend response successful', status: rapi.status >= 200 && rapi.status < 300 ? 'PASS' : 'FAILED', detail: `${rapi.method} ${rapi.path} -> HTTP ${rapi.status} in ${rapi.ms} ms` });
      if (rapi) {
        const pl = `${rapi.rawRequest} ${rapi.rawResponse} ${rapi.path}`;
        rmChecks.push(chosen.id && pl.includes(chosen.id) ? { name: 'Correct product identifier removed', status: 'PASS', detail: chosen.id } : { name: 'Correct product identifier removed', status: 'INFO', detail: 'the remove request does not contain the product id; the final cart check confirms what was removed' });
      }
      const fin = await readCart(chosen.id, chosen.name);
      const finalShot = await shot('final-cart');
      if (fin.signin) rmChecks.push({ name: 'Product no longer in the cart (after reload)', status: 'UNVERIFIED', detail: 'the cart page asks to sign in' });
      else if (!fin.present && fin.recognized) rmChecks.push({ name: 'Product no longer in the cart (after reload)', status: 'PASS', detail: fin.empty ? 'the cart is empty' : 'the cart no longer contains the product' });
      else if (fin.present) rmChecks.push({ name: 'Product no longer in the cart (after reload)', status: 'FAILED', detail: 'the product is STILL in the cart' });
      else rmChecks.push({ name: 'Product no longer in the cart (after reload)', status: 'UNVERIFIED', detail: 'the cart page layout could not be interpreted' });
      if (fin.apiObserved) rmChecks.push({ name: 'Cart API no longer lists the product', status: fin.apiHit ? 'FAILED' : 'PASS', detail: fin.apiHit ? 'the cart JSON still contains the product id' : 'not in the cart JSON' });
      const st = roll(rmChecks.filter((c) => c.status !== 'INFO'));
      if (st === 'FAILED') { await shot('remove-failed-cart-state'); man.cleanup = { status: 'FAILED', note: 'The test product may remain in the test cart.' }; }
      else man.cleanup = { status: st === 'PASS' ? 'PASS' : 'UNVERIFIED', note: st === 'PASS' ? 'Test cart cleaned up.' : 'Could not confirm the cart was cleaned up.' };
      rec('remove', st, { ms: rapi ? rapi.ms : null, api: apiView(rapi), checks: rmChecks, screenshots: [removedShot, finalShot], ...(st === 'FAILED' ? { error: rmChecks.filter((c) => c.status === 'FAILED').map((c) => `${c.name}: ${c.detail}`).join('; ') } : {}) });
    }
    await finish(null);
  } catch (err) {
    if (run.signal.aborted) { man.notes.push('Test was stopped before this journey finished.'); } else {
      if (!(err instanceof Check)) { // unexpected error: record it against the step that was running
        const cat = categorize(err); await shot(`error-${current}`);
        if (!man.steps.find((s) => s.id === current && s.status === 'FAILED')) rec(current === 'login' ? 'login' : current, 'FAILED', { error: scrub(err.message, spec), category: cat });
        if (current === 'add_to_cart' || current === 'remove') man.cleanup = man.cleanup || { status: current === 'remove' ? 'FAILED' : 'SKIPPED', note: current === 'remove' ? 'The test product may remain in the test cart.' : 'Removal not attempted: the add step did not complete.' };
      }
      await finish(current);
    }
  } finally {
    try { if (run.unregister) run.unregister(spec.id); if (context) await context.close(); } catch { /* browser may be gone */ }
    if (video && run.recorded) { try { run.recorded(spec.id, await video.path(), { failed: man.verdict === 'FAILED' }); } catch { /* no video */ } }
    ev('closed');
  }
}
