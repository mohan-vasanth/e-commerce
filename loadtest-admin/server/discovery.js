import crypto from 'node:crypto';
import { discoveriesDb } from './db.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOP_KEYS = ['categorySelector', 'productLinkSelector', 'productDetailSelector', 'variantSelector', 'quantitySelector', 'priceSelector', 'addToCartSelector', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector', 'placeOrderSelector'];
const LOGIN_KEYS = ['loginPath', 'usernameSelector', 'submitSelector'];
const ALLOWED_KEYS = new Set([...SHOP_KEYS, ...LOGIN_KEYS, 'cartPath', 'shippingFields', 'searchSelector', 'navigationSelector']);


/** Which user journeys can run on this site, and a plain-language reason for each. Never offers placing an order. */
export function deriveJourneys(rep) {
  if (!rep) return null;
  const sel = rep.selectors || {}, has = (k) => !!(sel[k] && (sel[k].selector || sel[k].value));
  const J = [];
  const productsFound = (rep.products || []).length;
  const canBrowse = has('productLinkSelector') && productsFound > 0;
  J.push({ id: 'browse', label: 'Browse products', available: canBrowse, reason: canBrowse ? `Homepage, categories and product pages work (${productsFound} products found).` : 'No product links were found, so there is nothing to browse automatically.' });
  const cartSelectors = has('addToCartSelector') && has('cartItemSelector') && (has('cartPath') || has('cartLinkSelector'));
  let cart;
  if (rep.cart && rep.cart.inspected && cartSelectors) cart = { available: true, reason: 'The cart was inspected: add to cart, cart items and totals were found.' };
  else if (rep.auth && rep.auth.guestCartAvailable === false) cart = { available: false, reason: `Your site needs customers to sign in${rep.auth.method === 'email-otp' ? ' with an e-mail code' : ''} before using the cart. Add an approved staging test account to enable this.` };
  else if (!rep.cart || !rep.cart.inspected) cart = { available: 'unknown', reason: "Not checked yet. Turn on 'Also test add-to-cart' and analyze again to find out." };
  else cart = { available: false, reason: 'The cart opened but its items or totals could not be recognised.' };
  J.push({ id: 'cart', label: 'Add to cart', ...cart });
  const checkout = rep.checkout && rep.checkout.inspected && has('checkoutSelector')
    ? { available: true, reason: `The checkout form was inspected (${rep.checkout.fields.length} fields). Orders are never placed in this mode.` }
    : { available: cart.available === true ? 'unknown' : false, reason: cart.available === true ? "Checkout was not inspected. Turn on checkout inspection in the advanced setup." : 'Needs a working cart first.' };
  J.push({ id: 'checkout', label: 'Go to checkout (no order)', ...checkout });
  const order = ['browse', 'cart', 'checkout'];
  const best = [...order].reverse().find((id) => J.find((j) => j.id === id).available === true) || null;
  return { journeys: J, recommended: best, summary: best ? `Ready: the test will run the "${J.find((j) => j.id === best).label}" journey.` : 'No journey can run automatically yet. See the reasons below.' };
}

/** Runs read-only site discovery on the local browser worker. One discovery at a time; never while a load test runs. */
export class Discovery {
  constructor(orch, db) { this.orch = orch; this.store = discoveriesDb(db); this.current = null; orch.discovery = this; }
  get active() { return !!this.current && !this.current.finished; }

  async start(d) {
    if (this.active) { const e = new Error('A discovery is already running'); e.status = 409; throw e; }
    if (this.orch.active) { const e = new Error('A load test is running; discovery is blocked until it finishes'); e.status = 409; throw e; }
    this.current = { finished: false, starting: true };
    try {
      const w = await this.orch.ensureLocalWorker();
      const id = `D-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
      const config = { ...d, timeoutMs: d.timeoutSeconds * 1000, cloudflare: { waitMs: this.orch.cfg.cloudflareWaitSeconds * 1000, manual: !!d.headed, manualMs: this.orch.cfg.cloudflareManualMinutes * 60000 } };
      delete config.authorized; delete config.timeoutSeconds;
      const run = { id, w, finished: false, progress: [], report: null, status: 'running', error: null, cursor: 0, startedAt: new Date().toISOString(), host: new URL(d.targetUrl).hostname };
      const r = await fetch(`${w.url}/discover`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-worker-token': w.token }, body: JSON.stringify({ id, config }), signal: AbortSignal.timeout(15000) });
      if (r.status !== 202) { const b = await r.json().catch(() => ({})); const e = new Error(b.error || `Worker rejected discovery (${r.status})`); e.status = 502; throw e; }
      this.current = run;
      this.store.insert({ id, host: run.host, createdAt: run.startedAt, options: { ...d, account: d.account ? { username: d.account.username } : undefined, storageState: d.storageState ? '[provided]' : undefined, authorized: undefined } });
      this.loop(run);
      return { id };
    } catch (e) { if (this.current && this.current.starting) this.current = null; throw e; }
  }

  async loop(run) {
    const deadline = Date.now() + 15 * 60 * 1000;
    try {
      for (;;) {
        await sleep(1000);
        const r = await fetch(`${run.w.url}/discover/${run.id}?since=${run.cursor}`, { headers: { 'x-worker-token': run.w.token }, signal: AbortSignal.timeout(8000) }).then((x) => x.json()).catch(() => null);
        if (r) {
          run.cursor = r.next; for (const e of r.events) if (e.type === 'progress') run.progress.push(e);
          if (r.done) { run.report = r.result; run.error = r.error; break; }
        }
        if (Date.now() > deadline) { await fetch(`${run.w.url}/discover/${run.id}/stop`, { method: 'POST', headers: { 'x-worker-token': run.w.token } }).catch(() => {}); run.error = 'Discovery exceeded its time limit'; break; }
      }
    } catch (e) { run.error = e.message; }
    run.status = run.error && !run.report ? 'failed' : run.stopRequested ? 'stopped' : 'completed';
    run.finished = true;
    this.store.finish(run.id, { status: run.status, endedAt: new Date().toISOString(), reportJson: JSON.stringify(run.report), error: run.error });
  }

  async stop(id) {
    const run = this.current;
    if (!run || run.id !== id || run.finished) { const e = new Error('No active discovery with this id'); e.status = 404; throw e; }
    run.stopRequested = true;
    await fetch(`${run.w.url}/discover/${id}/stop`, { method: 'POST', headers: { 'x-worker-token': run.w.token } }).catch(() => {});
    return { stopping: true };
  }

  status(id) {
    if (this.current && this.current.id === id && !this.current.finished) return { id, status: 'running', progress: this.current.progress };
    const row = this.store.get(id); if (!row) return null;
    const report = row.report_json ? JSON.parse(row.report_json) : null;
    return { id, status: row.status, host: row.target_host, createdAt: row.created_at, endedAt: row.ended_at, error: row.error, report, analysis: deriveJourneys(report),
      approved: row.approved_json ? JSON.parse(row.approved_json) : null, approvedAt: row.approved_at };
  }

  list() { return this.store.list(); }

  /** The admin reviews/edits suggested selectors; only the approved set can be applied to load tests. */
  approve(id, selectors) {
    const row = this.store.get(id);
    if (!row || row.status === 'running') { const e = new Error('Discovery not found or still running'); e.status = 404; throw e; }
    const clean = {};
    for (const [k, v] of Object.entries(selectors || {})) {
      if (!ALLOWED_KEYS.has(k)) { const e = new Error(`Unknown selector key: ${k}`); e.status = 400; throw e; }
      if (k === 'shippingFields') {
        if (!Array.isArray(v) || v.length > 20 || v.some((f) => typeof f.selector !== 'string' || typeof f.value !== 'string' || f.selector.length > 300 || f.value.length > 200)) { const e = new Error('shippingFields invalid'); e.status = 400; throw e; }
        clean[k] = v.map((f) => ({ selector: f.selector, value: f.value }));
      } else if (typeof v !== 'string' || v.length > 300 || /[\u0000-\u001f]/.test(v)) { const e = new Error(`Invalid selector for ${k}`); e.status = 400; throw e; }
      else if (v) clean[k] = v;
    }
    this.store.approve(id, clean);
    return { approved: clean, config: this.toConfig(clean) };
  }

  toConfig(sel) {
    const shop = {}; for (const k of SHOP_KEYS) if (sel[k]) shop[k] = sel[k];
    if (sel.cartPath) shop.cartPath = sel.cartPath; if (sel.shippingFields) shop.shippingFields = sel.shippingFields;
    const out = { shop }; for (const k of LOGIN_KEYS) if (sel[k]) out[k] = sel[k];
    return out;
  }

  isApprovedFor(id, host) {
    const row = id && this.store.get(id);
    return !!row && !!row.approved_at && row.target_host === host;
  }
}
