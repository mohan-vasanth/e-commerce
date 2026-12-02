// COD journey against a harness that mirrors the REAL AsureMart flow (radio cards with UPI preselected, "Pay ₹N" -> "Place order · ₹N",
// /order/<id>/placed, order detail page with "Cancel order" + "Cancel this shipment or items", custom reason dropdown) and saved-session sign-in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { chromium } from 'playwright';
import { runCodSession } from '../worker/cod.js';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const SESS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cod-asure-sessions-'));   // a private sessions folder: these tests never read the real sessions/ folder
const mkApp = async () => {
  const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', SESSIONS_DIR: SESS_DIR, DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-asure', EVIDENCE_DIR: './data/test-evidence' }));
  const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  return { made, agent };
};
const state = (sid, expires = -1) => ({ cookies: [{ name: 'sid', value: sid, domain: '127.0.0.1', path: '/', expires, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] });

describe.skipIf(!browserInstalled())('COD journey on the real AsureMart flow (saved session, real browsers)', () => {
  let A, orch; const shops = [];
  const wait = async (id) => { for (let i = 0; i < 240; i++) { const r = await A.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const go = async (mode, { sid, catalog, preCart, sessionFile, expires, noAccount } = {}) => {
    const shop = await startCodShop({ delayMs: 20, mode: `asure,${mode}`.replace(/,$/, ''), ...(catalog ? { catalog } : {}), ...(preCart ? { preCart } : {}) }); shops.push(shop);
    const token = sid ?? shop.sessionFor('tester@t.test');
    if (sessionFile) fs.writeFileSync(path.join(SESS_DIR, sessionFile), JSON.stringify({ username: sessionFile.replace(/\.json$/, ''), storageState: state(token, expires) }));   // the dashboard sends only the file name; the server reads this file
    const res = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off',
      accounts: noAccount ? [] : sessionFile ? [{ sessionFile }] : [{ username: 'tester@t.test', storageState: state(token) }], cod: { navLabel: 'Electrical', stagingApproved: true } });
    if (res.status !== 202) return { shop, res };
    const st = await wait(res.body.id); const m = (await A.get(`/api/loadtests/${res.body.id}/evidence`)).body.users[0];
    const rep = (await A.get(`/api/loadtests/${res.body.id}/report?format=json`)).body;
    return { shop, res, st, m, rep, html: async () => (await A.get(`/api/loadtests/${res.body.id}/report?format=html`)).text, step: (id) => m.steps.find((s) => s.id === id) };
  };
  beforeAll(async () => { ({ made: { orch }, agent: A } = await mkApp()); }, 60000);
  afterAll(async () => { fs.rmSync(SESS_DIR, { recursive: true, force: true }); await orch?.shutdown(); for (const s of shops) await s.close(); });

  it('SUCCESS: signs in with the saved session (never types credentials), never clicks Pay or the partial cancel, order id from the API, cancelled via the reason dropdown', async () => {
    const t = await go('');
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202);
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.shop.log.logins).toEqual([]);                      // the saved session was used; no sign-in was automated
    expect(t.shop.log.nonCod).toBe(0); expect(t.shop.log.orders).toHaveLength(1); expect(t.shop.log.cancels).toHaveLength(1);
    expect(t.shop.log.partialCancels || 0).toBe(0);              // "Cancel this shipment or items" is never used
    expect(t.m.order.id).toMatch(/^ORD-\d+$/); expect(t.shop.log.cancels[0].orderId).toBe(t.m.order.id);
    expect(t.shop.users.get('tester@t.test').orders.find((o) => o.id === t.m.order.id).status).toBe('Cancelled');
    expect(t.shop.users.get('tester@t.test').orders.find((o) => o.product === 'Unrelated earlier order').status).toBe('Placed');
  }, 240000);

  it('reads the order id from the confirmation address (/order/<id>/placed) when the API does not return it', async () => {
    const t = await go('urlIdOnly');
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.m.order.source).toBe('confirmation page address'); expect(t.m.order.id).toMatch(/^ORD-\d+$/);
  }, 240000);

  // ---------- cart rule: several products and any quantities are fine; the TOTAL of the whole order must be strictly below Rs 10,000, and an unreadable total blocks ----------
  const SWITCH = { productId: 'prd_pre_switch', name: 'Modular Switch Set', price: 2200 };
  const placed = (t, total) => {
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202);
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.shop.log.orders).toHaveLength(1); const o = t.shop.log.orders[0]; expect(o.total).toBe(total); expect(o.payment).toBe('COD'); expect(t.shop.log.nonCod).toBe(0); expect(t.shop.log.codOver10k).toBe(0);
    expect(t.m.order.id).toBe(o.orderId); expect(t.m.order.id).toMatch(/^ORD-\d+$/); expect(t.m.order.totalInr).toBe(total);                  // the real order id, and the whole-order total is recorded
    expect(t.m.cartSummary.totalInr).toBe(total);
    const orders = t.shop.users.get('tester@t.test').orders;
    expect(orders.find((x) => x.id === o.orderId).status).toBe('Cancelled'); expect(t.step('verify_cancel').status).toBe('PASS');           // our order, cancelled, final status Cancelled
    expect(orders.find((x) => x.id.startsWith('ORD-OLD')).status).toBe('Placed');                                                              // the customer's existing order is untouched
    expect(t.shop.log.cancels).toEqual([{ email: 'tester@t.test', orderId: o.orderId }]);                                                    // and it was the only order ever cancelled
  };
  const blocked = (t, why) => {
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202);
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.step('place_order').status).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(why);
    expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.cancels).toEqual([]); expect(t.shop.log.codOver10k).toBe(0);                    // blocked BEFORE any order request
    expect(t.m.order).toBeNull(); expect(t.shop.users.get('tester@t.test').orders.every((x) => x.id.startsWith('ORD-OLD') && x.status === 'Placed')).toBe(true);
  };
  it('PASS: one product below Rs 10,000 (Rs 1,471): order placed with a real order id, found in My Orders, cancelled, final status Cancelled', async () => {
    const t = await go('', { catalog: 'cheap' }); placed(t, 1471);
    expect(t.m.cartSummary.items).toBe(1); expect(t.m.steps.find((s) => s.id === 'verify_order').status).toBe('PASS');
  }, 300000);

  it('PASS: several products in the cart (Rs 2,200 already there + the Rs 1,471 test product = Rs 3,671); nothing is removed to make it fit', async () => {
    const t = await go('', { catalog: 'cheap', preCart: [SWITCH] }); placed(t, 3671);
    expect(t.m.cartSummary.items).toBe(2); expect(t.shop.log.removes).toEqual([]);                                                              // no cart line was removed
    expect(t.shop.log.orders[0].productIds).toEqual(expect.arrayContaining(['prd_pre_switch', 'prd_1471']));                                   // the existing item was ordered together with the test product
  }, 300000);

  it('PASS: quantities above 1 (3 x Rs 1,499 already there + the test product = Rs 5,968); the old "quantity must be 1" rule is gone', async () => {
    const t = await go('', { catalog: 'cheap', preCart: [{ productId: 'prd_1499', name: 'Modular Switch Set', price: 1499, quantity: 3 }] }); placed(t, 5968);
    expect(t.step('add_to_cart').status).toBe('PASS');
  }, 300000);

  it('PASS at the boundary: a total of Rs 9,999 is allowed', async () => {
    const t = await go('', { catalog: 'cheap', preCart: [{ productId: 'prd_pre_big', name: 'Existing item', price: 8528 }] }); placed(t, 9999);
  }, 300000);

  it('BLOCKED: a total of exactly Rs 10,000 (Rs 8,529 already there + Rs 1,471); the existing item stays in the cart', async () => {
    const t = await go('', { catalog: 'cheap', preCart: [{ productId: 'prd_pre_big', name: 'Existing item', price: 8529 }] }); blocked(t, /checkout total ₹10000 is not below ₹10000/);
    expect(t.shop.users.get('tester@t.test').cart.map((l) => l.productId)).toEqual(['prd_pre_big']);                                          // only the product this test added was removed again
  }, 300000);

  it('BLOCKED: a total above Rs 10,000 (Rs 9,000 already there + Rs 1,471 = Rs 10,471), and an old Rs 9,999 product + another item', async () => {
    const t = await go('', { catalog: 'cheap', preCart: [{ productId: 'prd_pre_big', name: 'Existing item', price: 9000 }] }); blocked(t, /checkout total ₹10471 is not below ₹10000/);
    const u = await go('dirtyCart'); blocked(u, /checkout total ₹11498 is not below ₹10000/);                                                  // the earlier single-item scenario: now rejected because of the TOTAL, not the item count
    expect(u.shop.users.get('tester@t.test').cart.map((l) => l.lineId)).toContain('ln_pre');                                                    // the existing item is untouched
  }, 400000);

  it('BLOCKED: the total cannot be read from the checkout page -> nothing is ordered', async () => {
    const t = await go('noTotal', { catalog: 'cheap' }); blocked(t, /order total could not be read/);
    expect(t.m.steps.find((s) => s.id === 'place_order').checks[0]).toMatchObject({ status: 'BLOCKED' });
  }, 300000);

  // ---------- readiness-only, session details and the report wording ----------
  it('readiness-only (no account / session): nothing is carted or ordered; BLOCKED with a clear reason; the report says BLOCKED, never "No problems"', async () => {
    const t = await go('', { catalog: 'cheap', noAccount: true });
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202); expect(t.m.mode).toBe('readiness'); expect(t.m.verdict).toBe('BLOCKED');
    expect(t.shop.log.adds).toEqual([]); expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.logins).toEqual([]); expect(t.shop.log.cancels).toEqual([]);   // no sign-in, cart, order or cancellation of any kind
    expect(t.m.host).toBe('127.0.0.1'); expect(t.m.session).toBeUndefined();
    const o = t.rep.codOutcomes[0]; expect(o.overall).toBe('BLOCKED'); expect(o.message).toMatch(/no order was placed/i);
    expect(Object.fromEntries(o.areas.map((a) => [a.id, a.status]))).toMatchObject({ discovery: 'PASS', eligibility: 'PASS', session: 'NOT_REACHED', cart: 'NOT_REACHED', order: 'NOT_REACHED', cancel: 'NOT_REACHED' });
    const texts = t.rep.recommendations.map((r) => r.text).join(' '); expect(texts).toMatch(/This run was BLOCKED/); expect(texts).not.toMatch(/No problems/);
    const html = await t.html(); expect(html).toContain('BLOCKED:'); expect(html).not.toContain('No problems were found');
  }, 240000);

  it('a named saved session is recorded: file name, approved host, expiry; the full run then reports PASS with all six areas verified', async () => {
    const t = await go('', { catalog: 'cheap', sessionFile: 'session-1.json', expires: Math.floor(Date.now() / 1000) + 7200 });
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202); expect(t.m.verdict, JSON.stringify(t.m.steps.map((x) => [x.id, x.status, x.error || x.reason]))).toBe('PASS');
    expect(t.m.host).toBe('127.0.0.1'); expect(t.m.session.file).toBe('session-1.json'); expect(Math.abs(Date.parse(t.m.session.expiresAt) - (Date.now() + 7200000))).toBeLessThan(120000);
    expect(t.m.auth.status).toBe('SIGNED_IN'); expect(t.shop.log.logins).toEqual([]);
    const o = t.rep.codOutcomes[0]; expect(o.overall).toBe('PASS'); expect(o.areas.every((a) => ['PASS', 'NOT_REQUIRED'].includes(a.status))).toBe(true); expect(o.areas.find((a) => a.id === 'verification').status).toBe('NOT_REQUIRED'); expect(o.areas.find((a) => a.id === 'button').status).toBe('PASS'); expect(o.orderId).toBe(t.m.order.id);
    expect(t.rep.recommendations[0].text).toMatch(/All required checks completed successfully/); const cookieValue = JSON.parse(fs.readFileSync(path.join(SESS_DIR, 'session-1.json'), 'utf8')).storageState.cookies[0].value;
    expect(cookieValue.length).toBeGreaterThan(8); expect(JSON.stringify(t.rep)).not.toContain(cookieValue); expect(JSON.stringify(t.m)).not.toContain(cookieValue);   // the session's cookie value never appears in the report or evidence
    const html = await t.html(); expect(html).toContain('All required checks completed successfully'); expect(html).toContain('session-1.json'); expect(html).not.toContain('No problems were found');
  }, 300000);

  it('an expired saved session never reaches the cart: BLOCKED, SESSION_EXPIRED-style reason, nothing ordered, report says BLOCKED', async () => {
    const t = await go('', { catalog: 'cheap', sessionFile: 'session-1.json', expires: Math.floor(Date.now() / 1000) - 3600 });
    if (t.res.status === 202) { expect(t.m.verdict).toBe('BLOCKED'); expect(t.shop.log.adds).toEqual([]); expect(t.shop.log.orders).toEqual([]); expect(t.rep.codOutcomes[0].overall).toBe('BLOCKED'); expect(t.rep.recommendations.map((r) => r.text).join(' ')).not.toMatch(/No problems/); }
    else { expect(t.res.status).toBe(400); expect(t.shop.log.orders).toEqual([]); }                                   // or refused before it starts: either way nothing is ordered
  }, 240000);

  // ---------- the real checkout shows a "Verify you are human" check that keeps Place order disabled: it is never clicked, solved or bypassed ----------
  it('BLOCKED with the exact reason when the checkout shows "Verify you are human" (invisible browsers): the box is never ticked, nothing is ordered, our cart item is removed again', async () => {
    const t = await go('turnstileWidget', { catalog: 'cheap' });
    expect(t.res.status, JSON.stringify(t.res.body)).toBe(202); expect(t.m.verdict).toBe('BLOCKED'); expect(t.step('place_order').status).toBe('BLOCKED');
    expect(t.m.blockedReason).toMatch(/"Verify you are human" check/); expect(t.m.blockedReason).toMatch(/Visible windows/); expect(t.m.blockedReason).toMatch(/never clicked or bypassed/);
    expect(t.shop.log.tsClicks || 0).toBe(0); expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.nonCod).toBe(0); expect(t.m.cleanup.status).toBe('PASS');
    expect(t.m.screenshots.some((s) => s.name === 'place-order-disabled')).toBe(true);
    expect(t.rep.codOutcomes[0].overall).toBe('BLOCKED'); expect(t.rep.codOutcomes[0].areas.find((a) => a.id === 'cart').status).toBe('PASS');   // the cart total WAS verified; only the human check blocked the order
  }, 300000);

  it('invisible browsers wait only briefly: a check that a person would complete later is not waited for (still BLOCKED, still never clicked)', async () => {
    const t = await go('turnstileSlow', { catalog: 'cheap' });
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/Visible windows/); expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.tsClicks || 0).toBe(0);
  }, 300000);

  it('Visible windows mode: the tool WAITS for the authorized tester to complete the check by hand (never clicks it), then places the order and cancels the same one', async () => {
    const shop = await startCodShop({ delayMs: 20, mode: 'asure,turnstileSlow', catalog: 'cheap' }); shops.push(shop);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cod-manual-')); const events = [], done = [], sections = []; let t0;
    const browser = await chromium.launch({ headless: true });
    try {
      const run = { signal: new AbortController().signal, evidenceDir: () => tmp, track: (id, p) => { if (p && p.action) sections.push(p.action); }, register: () => {}, unregister: () => {}, evidenceDone: (id, man) => done.push(man) };
      const cfg2 = { runId: 'T-manual', targetUrl: shop.url, timeoutMs: 20000, cloudflare: { waitMs: 3000, manual: true, manualMs: 90000 },        // manual = true is exactly what "Visible windows" sets
        cod: { navLabel: 'Electrical', stagingApproved: true, fullApproved: true, readiness: false, scenario: 'low' } };
      t0 = Date.now();
      await runCodSession(browser, { id: 'u0001', index: 0, username: 'tester@t.test', storageState: state(shop.sessionFor('tester@t.test')) }, cfg2, (e) => events.push(e), run);
    } finally { await browser.close(); }
    const man = done[0], waitedS = (Date.now() - t0) / 1000;
    expect(man.verdict, JSON.stringify(man.steps.map((x) => [x.id, x.status, x.error || x.reason]))).toBe('PASS');
    expect(waitedS).toBeGreaterThan(20);                                                          // it really waited for the check to be completed (the fixture completes it after ~24 s)
    expect(shop.log.tsClicks || 0).toBe(0);                                                       // and never touched the box itself
    expect(shop.log.orders).toHaveLength(1); expect(shop.log.cancels).toEqual([{ email: 'tester@t.test', orderId: man.order.id }]); expect(shop.log.nonCod).toBe(0);
    expect(man.orderStatus).toMatch(/cancel/i); expect(sections.some((x) => /Waiting for the authorized tester/.test(x))).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 300000);

  it('the check is found even when it is drawn like on the real site (cross-origin Cloudflare iframe inside a CLOSED shadow root): invisible mode names it, Visible mode waits for the tester', async () => {
    const direct = async (cloudflare) => {
      const shop = await startCodShop({ delayMs: 20, mode: 'asure,turnstileShadow', catalog: 'cheap' }); shops.push(shop);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cod-shadow-')); const done = [], actions = []; const browser = await chromium.launch({ headless: true });
      try {
        const run = { signal: new AbortController().signal, evidenceDir: () => tmp, track: (id, p) => { if (p && p.action) actions.push(p.action); }, evidenceDone: (id, man) => done.push(man), unregister: () => {},
          register: (id, page, context) => { context.route(/challenges\.cloudflare\.com/, (r) => r.fulfill({ contentType: 'text/html', body: '<label><input type="checkbox"> Verify you are human</label>' })); } };   // local stand-in: nothing reaches the real Cloudflare
        await runCodSession(browser, { id: 'u0001', index: 0, username: 'tester@t.test', storageState: state(shop.sessionFor('tester@t.test')) },
          { runId: 'T-shadow', targetUrl: shop.url, timeoutMs: 20000, cloudflare, cod: { navLabel: 'Electrical', stagingApproved: true, fullApproved: true, readiness: false, scenario: 'low' } }, () => {}, run);
      } finally { await browser.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
      return { man: done[0], shop, actions };
    };
    const inv = await direct({ waitMs: 3000, manual: false });
    expect(inv.man.verdict).toBe('BLOCKED'); expect(inv.man.blockedReason).toMatch(/"Verify you are human" check/); expect(inv.man.blockedReason).toMatch(/Visible windows/); expect(inv.man.blockedReason).not.toMatch(/no human-verification widget/);
    expect(inv.shop.log.orders).toEqual([]); expect(inv.shop.log.tsClicks || 0).toBe(0);
    const vis = await direct({ waitMs: 3000, manual: true, manualMs: 9000 });                      // Visible windows: it waits for the tester (here nobody ticks, so it ends after manualMs)
    expect(vis.actions.some((a) => /Waiting for the authorized tester/.test(a))).toBe(true); expect(vis.man.blockedReason).toMatch(/was not completed within (9|10) seconds/);
    expect(vis.shop.log.orders).toEqual([]); expect(vis.shop.log.tsClicks || 0).toBe(0);
  }, 300000);

  // ---------- human verification + Place order button: user-assisted order, exact blocking reasons, Stop ----------
  const direct = async ({ mode, cloudflare, widgetText = 'Verify you are human', abortAfterWaitMs = null, inspect = null }) => {
    const shop = await startCodShop({ delayMs: 20, mode: `asure,${mode}`, catalog: 'cheap' }); shops.push(shop);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cod-direct-')); const done = [], actions = []; const ac = new AbortController(); let abortedAt = null, finishedAt = null, pageRef = null, inspected = null, sawNeedsHuman = false, clearedNeedsHuman = false;
    const browser = await chromium.launch({ headless: true });
    try {
      const run = { signal: ac.signal, evidenceDir: () => tmp, evidenceDone: (id, man) => done.push(man), unregister: () => {},
        track: (id, p) => { if (p && p.cod) { if (p.cod.needsHuman) sawNeedsHuman = true; else if (sawNeedsHuman) clearedNeedsHuman = true; } if (p && p.action) { actions.push(p.action); if (abortAfterWaitMs != null && abortedAt === null && /Waiting for the authorized tester/.test(p.action)) { abortedAt = 0; setTimeout(async () => { if (inspect) inspected = await inspect(pageRef).catch((e) => ({ error: String(e) })); abortedAt = Date.now(); ac.abort(); }, abortAfterWaitMs); } } },
        register: (id, page, context) => { pageRef = page; context.route(/challenges\.cloudflare\.com/, (r) => r.fulfill({ contentType: 'text/html', body: `<label><input type="checkbox"> ${widgetText}</label>` })); } };   // local stand-in: nothing reaches the real Cloudflare
      await runCodSession(browser, { id: 'u0001', index: 0, username: 'tester@t.test', storageState: state(shop.sessionFor('tester@t.test')) },
        { runId: 'T-direct', targetUrl: shop.url, timeoutMs: 20000, cloudflare, cod: { navLabel: 'Electrical', stagingApproved: true, fullApproved: true, readiness: false, scenario: 'low' } }, () => {}, run);
      finishedAt = Date.now();
    } finally { await browser.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    return { man: done[0], shop, actions, inspected, sawNeedsHuman, clearedNeedsHuman, stopLagMs: abortedAt ? finishedAt - abortedAt : null };
  };

  it('user-assisted order: the check (cross-origin iframe, closed shadow root) completes while the tool only watches -> button enabled -> ONE order placed and the SAME order cancelled', async () => {
    const t = await direct({ mode: 'turnstileShadow,shadowSlow', cloudflare: { waitMs: 3000, manual: true, manualMs: 90000 } });
    expect(t.man.verdict, JSON.stringify(t.man.steps.map((x) => [x.id, x.status, x.error || x.reason]))).toBe('PASS');
    expect(t.actions.some((a) => /Waiting for the authorized tester/.test(a))).toBe(true); expect(t.shop.log.tsClicks || 0).toBe(0);               // watched, never clicked
    expect(t.man.checkout.verification).toMatchObject({ status: 'PASS' }); expect(t.man.checkout.button).toMatchObject({ status: 'PASS', detail: 'visible, enabled and clickable' }); expect(t.man.checkout.payment.status).toBe('PASS');
    const oid = t.shop.log.orders[0].orderId; expect(t.shop.log.orders).toHaveLength(1);
    expect(t.man.order.id).toBe(oid); expect(t.shop.log.cancels).toEqual([{ email: 'tester@t.test', orderId: oid }]); expect(t.man.orderStatus).toMatch(/cancel/i);   // placement and cancellation used the same order id
    expect(t.shop.users.get('tester@t.test').orders.find((x) => x.id === oid).status).toBe('Cancelled'); expect(t.shop.users.get('tester@t.test').orders.find((x) => x.id.startsWith('ORD-OLD')).status).toBe('Placed');
  }, 300000);

  it('the widget itself says the verification FAILED: BLOCKED with that exact reason (never retried, never bypassed), nothing ordered', async () => {
    const t = await direct({ mode: 'turnstileShadow', widgetText: 'Verification failed. Try again.', cloudflare: { waitMs: 3000, manual: true, manualMs: 9000 } });
    expect(t.man.verdict).toBe('BLOCKED'); expect(t.man.checkout.verification).toMatchObject({ status: 'FAILED', state: 'failed' });
    expect(t.man.blockedReason).toMatch(/check FAILED/); expect(t.man.blockedReason).toMatch(/authorized staging access/); expect(t.man.blockedReason).toMatch(/never retries, clicks or bypasses/);
    expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.tsClicks || 0).toBe(0); expect(t.man.cleanup.status).toBe('PASS');
  }, 300000);

  it('Stop during the manual wait ends the run promptly: nothing is ordered, nothing clicked, our cart item is removed', async () => {
    const t = await direct({ mode: 'turnstileShadow', cloudflare: { waitMs: 3000, manual: true, manualMs: 300000 }, abortAfterWaitMs: 4000 });
    expect(t.stopLagMs).not.toBeNull(); expect(t.stopLagMs).toBeLessThan(15000);                     // it did not keep waiting for the remaining ~5 minutes
    expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.tsClicks || 0).toBe(0); expect(t.shop.users.get('tester@t.test').cart).toHaveLength(0);
  }, 300000);

  it('Visible windows: the check AND the Place order button are scrolled into view inside the checkout panel that scrolls on its own (not only the page)', async () => {
    const t = await direct({ mode: 'turnstileShadow,scrollPanel', cloudflare: { waitMs: 3000, manual: true, manualMs: 120000 }, abortAfterWaitMs: 4000,
      inspect: (page) => page.evaluate(() => { const panel = document.getElementById('panel'), ts = document.getElementById('ts'), b = [...document.querySelectorAll('button')].find((x) => /place order/i.test(x.innerText)); const P = panel.getBoundingClientRect(), inside = (r) => r.top >= P.top - 1 && r.bottom <= P.bottom + 1;
        return { panelScrollTop: panel.scrollTop, widgetInView: inside(ts.getBoundingClientRect()), buttonInView: inside(b.getBoundingClientRect()), panelHeight: Math.round(P.height) }; }) });
    expect(t.inspected, JSON.stringify(t.inspected)).toMatchObject({ widgetInView: true, buttonInView: true }); expect(t.inspected.panelScrollTop).toBeGreaterThan(200);     // the panel itself was scrolled (its 700 px spacer is above the check)
    expect(t.shop.log.tsClicks || 0).toBe(0); expect(t.shop.log.orders).toEqual([]);
  }, 300000);

  it('the person is told: an orange banner inside the checkout window (it ignores the mouse, so it cannot block or touch the check) and a "needs a person" signal for the dashboard, both gone afterwards', async () => {
    const t = await direct({ mode: 'turnstileShadow', cloudflare: { waitMs: 3000, manual: true, manualMs: 9000 }, abortAfterWaitMs: 3000,
      inspect: (page) => page.evaluate(() => { const b = document.getElementById('__lt_wait_banner'); if (!b) return null; const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { text: b.textContent, pointerEvents: getComputedStyle(b).pointerEvents, atTop: r.top === 0, interceptsClicks: hit === b }; }) });
    expect(t.inspected, JSON.stringify(t.inspected)).toMatchObject({ pointerEvents: 'none', atTop: true, interceptsClicks: false });
    expect(t.inspected.text).toMatch(/WAITING FOR YOU.*Verify you are human.*never ticks it for you/); expect(t.sawNeedsHuman).toBe(true); expect(t.clearedNeedsHuman).toBe(true);   // dashboard signal raised, then cleared when the wait ended
    expect(t.shop.log.tsClicks || 0).toBe(0); expect(t.shop.log.orders).toEqual([]);
  }, 300000);

  it('Place order stays disabled because of a missing REQUIRED checkout field (no verification widget): the exact field is named, nothing is ordered or force-enabled', async () => {
    const t = await go('requiredField', { catalog: 'cheap' });
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/no human-verification widget was found/); expect(t.m.blockedReason).toMatch(/Access code \(required, empty\)/); expect(t.m.blockedReason).toMatch(/never bypassed or force-enabled/);
    expect(t.m.checkout.verification.status).toBe('NOT_REQUIRED'); expect(t.m.checkout.button.status).toBe('BLOCKED'); expect(t.m.checkout.button.detail).toMatch(/Access code/);
    expect(t.shop.log.orders).toEqual([]); expect(t.rep.codOutcomes[0].areas.find((a) => a.id === 'button').status).toBe('BLOCKED'); expect(t.rep.codOutcomes[0].areas.find((a) => a.id === 'verification').status).toBe('NOT_REQUIRED');
  }, 300000);

  it('an ENABLED Place order button that cannot be clicked (covered by another element) is not used: a trial click checks it without clicking', async () => {
    const t = await go('btnCovered', { catalog: 'cheap' });
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/enabled but cannot be clicked/); expect(t.m.checkout.button.status).toBe('BLOCKED');
    expect(t.shop.log.orders).toEqual([]); expect(t.shop.log.nonCod).toBe(0);
  }, 300000);

  it('BLOCKED when an SMS confirmation code is requested: the code is never entered and no order exists', async () => {
    const t = await go('smsCode');
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/SMS\/OTP/); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('BLOCKED when the Place order button stays disabled (human verification pending): never bypassed', async () => {
    const t = await go('turnstileStuck');
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.m.blockedReason).toMatch(/stayed disabled/); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('BLOCKED when the saved session has expired (no automated sign-in attempt)', async () => {
    const t = await go('', { sid: 'expiredsession' });
    expect(t.m.verdict).toBe('BLOCKED'); expect(t.step('login').status).toBe('BLOCKED'); expect(t.shop.log.logins).toEqual([]); expect(t.shop.log.orders).toEqual([]);
  }, 240000);

  it('real-site payment cards (identical utility-CSS classes containing "checked"/"active"): the selected state is read from aria-checked, so COD-only is recognised and the order is placed + cancelled', async () => {
    const t = await go('twClasses');
    expect(t.m.verdict, JSON.stringify(t.m.steps.map((s) => [s.id, s.status, s.error || s.reason]))).toBe('PASS');
    expect(t.shop.log.nonCod).toBe(0); expect(t.shop.log.orders).toHaveLength(1); expect(t.shop.log.cancels).toHaveLength(1); expect(t.m.paymentMethod).toBe('COD');
    // the same class strings never fake a selection: if COD really is not selected (or UPI stays selected too), still no order
    for (const mode of ['twClasses,codNoSelect', 'twClasses,bothSelected']) {
      const u = await go(mode); expect(u.step('place_order').status, mode).toBe('UNVERIFIED'); expect(u.shop.log.orders, mode).toEqual([]); expect(u.shop.log.nonCod, mode).toBe(0);
    }
  }, 300000);

  it('UNVERIFIED (no order): clicking COD does not select it (UPI stays selected) or the state is ambiguous (UPI and COD both selected) -> nothing is placed, Pay is never clicked, diagnostics recorded, cart cleaned', async () => {
    for (const mode of ['codNoSelect', 'bothSelected']) {
      const t = await go(mode); const p = t.step('place_order');
      expect(t.res.status, mode).toBe(202); expect(p.status, mode).toBe('UNVERIFIED'); expect(p.reason).toMatch(/ONLY selected payment method/);
      expect(t.shop.log.orders, mode).toEqual([]); expect(t.shop.log.nonCod, mode).toBe(0);               // no order request at all, and no online payment used
      const opts = p.paymentOptions; expect(opts.find((o) => o.kind === 'online' && /upi/i.test(o.label))).toBeTruthy();   // UPI is still recognised as an online method
      if (mode === 'codNoSelect') { expect(opts.find((o) => /upi/i.test(o.label)).selected).toBe(true); expect(opts.find((o) => o.kind === 'cod').selected).toBe(false); }
      else expect(opts.filter((o) => o.selected).length).toBeGreaterThan(1);
      const d = p.paymentDiagnostics; expect(d.length).toBeGreaterThanOrEqual(3); expect(d.filter((x) => x.markedCod)).toHaveLength(1); expect(d.find((x) => x.markedCod).text).toMatch(/cash on delivery/i);
      expect(d.every((x) => 'ariaChecked' in x && 'className' in x && 'html' in x)).toBe(true);
      expect(t.m.cleanup.status, mode).toBe('PASS'); expect(t.shop.users.get('tester@t.test')?.cart ?? []).toHaveLength(0);
      expect(t.m.verdict).not.toBe('PASS'); expect(t.step('place_order').status).not.toBe('PASS');
    }
  }, 300000);

  it('rejects a saved session holding cookies for another site, and accounts with neither password nor session', async () => {
    const bad = state('x'); bad.cookies[0].domain = 'evil.example.com';
    const r1 = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: 'http://127.0.0.1:9', users: 1, mode: 'headless', rampUpMinutes: 0, timeoutSeconds: 20, durationMinutes: 0.5, authorized: true, accounts: [{ username: 'a', storageState: bad }], cod: { stagingApproved: true } });
    expect(r1.status).toBe(400); expect(JSON.stringify(r1.body)).toMatch(/not the target site/);
    const r2 = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: 'http://127.0.0.1:9', users: 1, mode: 'headless', rampUpMinutes: 0, timeoutSeconds: 20, durationMinutes: 0.5, authorized: true, accounts: [{ username: 'a' }], cod: { stagingApproved: true } });
    expect(r2.status).toBe(400);
  });
});
