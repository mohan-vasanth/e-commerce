// Cloudflare verification handling, tested with real browsers against a LOCAL test shop that imitates verification pages. Nothing here touches the real site.
// The tool must only WATCH: it waits for a legitimate verification, never clicks or refreshes, reports each state separately and stops safely when it does not succeed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { cloudflareGate, classify, CF, CF_LABEL } from '../worker/cloudflare.js';
import { browserInstalled } from '../worker/capacity.js';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';
import { startEvidenceShop } from './fixture-evidence-shop.js';
import { startCodShop } from './fixture-cod-shop.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('state rules (no browser)', () => {
  const o = (x = {}) => ({ title: '', text: '', textLen: 0, turnstileBox: false, boxHasFrame: false, stage: false, cfFrame: false, tokenFilled: false, turnstileApi: false, frameText: '', ...x });
  it('classifies each state separately; a normal page is never mistaken for a challenge', () => {
    expect(classify(null).state).toBe(CF.NONE);
    expect(classify(o({ title: 'AsureMart: hardware for every business', text: 'Electrical to farm tools. Built for every industry. Security and trust badges. Verification of orders.', textLen: 3000 })).state).toBe(CF.NONE);
    expect(classify(o({ title: 'Just a moment...', text: 'Checking if the site connection is secure', textLen: 40, stage: true })).state).toBe(CF.PENDING);
    expect(classify(o({ turnstileBox: true, boxHasFrame: true, text: 'Verification failed. Please try again.', textLen: 40 })).state).toBe(CF.FAILED);
    expect(classify(o({ title: 'Access denied', text: 'Sorry, you have been blocked', textLen: 30 })).state).toBe(CF.FAILED);
    expect(classify(o({ turnstileBox: true, boxHasFrame: true, text: 'Challenge expired. Check the box to refresh.', textLen: 40 })).state).toBe(CF.EXPIRED);
    expect(classify(o({ turnstileBox: true, text: 'Complete the security check, then try again.', textLen: 40 }), { elapsedMs: 1000 }).state).toBe(CF.PENDING);                        // not yet: a slow widget is not a missing one
    expect(classify(o({ turnstileBox: true, text: 'Complete the security check, then try again.', textLen: 40 }), { elapsedMs: 9000 }).state).toBe(CF.WIDGET);
    expect(classify(o({ turnstileBox: true, text: 'Security check', textLen: 20 }), { elapsedMs: 100, watch: { failedRequests: [{ url: 'challenges.cloudflare.com/turnstile/v0/api.js', error: 'net::ERR_BLOCKED_BY_CLIENT' }] } }).state).toBe(CF.WIDGET);
    expect(classify(o({ turnstileBox: true, boxHasFrame: true, text: 'Security check', textLen: 20, tokenFilled: true })).state).toBe(CF.VERIFIED);
    expect(Object.keys(CF_LABEL).sort()).toEqual(['expired', 'failed', 'none', 'pending', 'verified', 'widget-not-loaded']);
  });
});

describe.skipIf(!browserInstalled())('the gate with real browsers (local shop that imitates Cloudflare verification pages)', () => {
  let browser; const shops = [];
  beforeAll(async () => { browser = await chromium.launch(); }, 60000);
  afterAll(async () => { await browser?.close(); for (const s of shops) await s.close(); });
  const open = async (cf, cookie = false) => {
    const shop = await startFixtureShop({ cf }); shops.push(shop); const ctx = await browser.newContext(); const page = await ctx.newPage();
    if (cookie) await ctx.addCookies([{ name: 'sid', value: 'SECRETVALUE123', url: shop.url }]);
    const resp = await page.goto(shop.url, { waitUntil: 'load' }); return { shop, ctx, page, resp };
  };

  it('no verification: returns at once and changes nothing', async () => {
    const { shop, page, ctx } = await open('');
    const t = Date.now(); const r = await cloudflareGate(page, { cfg: { waitMs: 20000 } }); expect(r).toMatchObject({ state: CF.NONE, ok: true }); expect(Date.now() - t).toBeLessThan(2500); expect(shop.hits.home).toBe(1); await ctx.close();
  });

  it('a verification that completes by itself is WAITED for (pending, then successful); the tool never reloads, clicks or retries', async () => {
    const { shop, page, ctx } = await open('pending'); const seen = [];
    const r = await cloudflareGate(page, { cfg: { waitMs: 20000 }, onState: (s) => seen.push(s.state) });
    expect(r).toMatchObject({ state: CF.VERIFIED, ok: true }); expect(r.history.map((h) => h.state)).toEqual(['pending', 'verified']); expect(seen).toEqual(['pending', 'verified']);
    expect(r.message).toMatch(/completed successfully/); expect(r.waitedMs).toBeGreaterThan(2000);
    expect(shop.hits.home).toBe(2);                                                           // the challenge page, then the page's OWN reload: the tool made no request of its own
    expect(await page.locator('h1').first().innerText()).toBe('Shop'); await ctx.close();
  }, 60000);

  it('still pending after the allowed time: stops and says PENDING (with the request for authorized access)', async () => {
    const { page, ctx } = await open('pending-forever'); const t = Date.now();
    const r = await cloudflareGate(page, { cfg: { waitMs: 2500 } });
    expect(r).toMatchObject({ state: CF.PENDING, ok: false }); expect(Date.now() - t).toBeGreaterThanOrEqual(2400); expect(r.message).toMatch(/still PENDING/); expect(r.message).toMatch(/authorized staging access/); expect(r.message).toMatch(/never bypassed/);
    expect(r.diagnostics.screenshot).toMatch(/^data:image\/jpeg;base64,/); await ctx.close();
  }, 60000);

  it.each([['failed', CF.FAILED, /FAILED/], ['expired', CF.EXPIRED, /EXPIRED/]])('%s: reported as its own state, journey stopped, diagnostics are safe', async (mode, state, re) => {
    const { shop, page, ctx } = await open(mode, true);
    const r = await cloudflareGate(page, { cfg: { waitMs: 30000 } });
    expect(r).toMatchObject({ state, ok: false }); expect(r.message).toMatch(re); expect(r.message).toMatch(/authorized staging access/);
    const d = r.diagnostics; expect(d.screenshot).toMatch(/^data:image\/jpeg;base64,/); expect(d.cookies).toMatchObject({ count: 1, cf_clearance: false }); expect(d.browser.webdriver).toBe(true); expect(d.browser.note).toMatch(/not changed or hidden/);
    expect(d.page).toMatch(/127\.0\.0\.1/); expect(d.widget).toMatchObject({ turnstileBox: true });
    expect(JSON.stringify({ ...r, diagnostics: { ...d, screenshot: '' } })).not.toContain('SECRETVALUE123');       // no cookie values, ever
    expect(shop.hits.home).toBe(1); await ctx.close();                                           // and nothing was refreshed or retried
  }, 60000);

  it('widget never loads: reported as "widget not loaded", not as a generic failure', async () => {
    const { page, ctx } = await open('widget'); const r = await cloudflareGate(page, { cfg: { waitMs: 30000, widgetGraceMs: 1500 } });
    expect(r).toMatchObject({ state: CF.WIDGET, ok: false }); expect(r.message).toMatch(/did NOT LOAD/); expect(r.diagnostics.widget).toMatchObject({ turnstileBox: true, challengeFrame: false, turnstileScriptLoaded: false }); await ctx.close();
  }, 60000);

  it('manual verification: in visible mode the authorized tester completes it by hand; the tool waits, then continues. Without manual mode it stops.', async () => {
    const a = await open('manual'); const seen = [];
    setTimeout(() => a.shop.cfPass(), 3500);                                                     // the HUMAN completes the verification (the test plays the tester)
    const r = await cloudflareGate(a.page, { cfg: { waitMs: 1000, manual: true, manualMs: 30000 }, onState: (s) => seen.push(`${s.state}${s.manualWait ? '+manual' : ''}`) });
    expect(r).toMatchObject({ state: CF.VERIFIED, ok: true, manualWait: true }); expect(seen).toContain('pending+manual'); expect(a.shop.hits.home).toBe(2); await a.ctx.close();
    const b = await open('manual'); const r2 = await cloudflareGate(b.page, { cfg: { waitMs: 1500, manual: false } });
    expect(r2).toMatchObject({ state: CF.PENDING, ok: false }); expect(r2.message).toMatch(/Visible windows mode/); await b.ctx.close();                  // headless: stops and explains how a tester can help
    const c = await open('failed'); const t = Date.now(); const r3 = await cloudflareGate(c.page, { cfg: { waitMs: 1000, manual: true, manualMs: 4000 } });
    expect(r3).toMatchObject({ state: CF.FAILED, ok: false, manualWait: true }); expect(Date.now() - t).toBeGreaterThanOrEqual(3500); await c.ctx.close();      // waited for the tester, then stopped honestly
  }, 90000);
});


describe.skipIf(!browserInstalled())('whole journeys and the dashboard (local shops, real browsers): a failed verification stops everything safely and says exactly why', () => {
  const H = { 'x-requested-with': 'loadtest-admin' }; let made, A; const shops = [];
  const wait = async (id) => { for (let i = 0; i < 200; i++) { const r = await A.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await sleep(1000); } throw new Error('timeout'); };
  const start = (o) => A.post('/api/loadtests').set(H).send({ scenario: 'custom', mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.2, timeoutSeconds: 20, authorized: true, recording: 'off', users: 2, ...o });
  beforeAll(async () => {
    made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-cf', EVIDENCE_DIR: './data/test-evidence', CLOUDFLARE_WAIT_SECONDS: '20' }));
    A = request.agent(made.app); await A.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await made?.orch.shutdown(); for (const sh of shops) await sh.close(); });
  const shop = async (o) => { const sh = await startFixtureShop(o); shops.push(sh); return sh; };

  it('shopping journey: verification FAILED -> every user stops at the homepage (no retries, no product pages), result BLOCKED, exact reason, diagnostics and screenshot saved, nothing secret', async () => {
    const sh = await shop({ cf: 'failed' });
    const r = await start({ journey: 'shopping', targetUrl: sh.url, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' } }); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id);
    expect(st.status).toBe('completed'); expect(st.counts.botProtection).toBeGreaterThanOrEqual(2); expect(st.counts.successful).toBe(0);
    expect(sh.hits.productViews).toBe(0); expect(sh.hits.home).toBe(2 + 1);                          // 2 users + the run's own reachability check: one homepage request per user and NO retry loop, even though the run lasts 12 s
    const cf = (await A.get(`/api/loadtests/${r.body.id}/cloudflare`)).body.cloudflare; expect(cf.length).toBeGreaterThanOrEqual(2);
    expect(cf[0]).toMatchObject({ state: 'failed', label: 'Verification failed', ok: false }); expect(cf[0].message).toMatch(/authorized staging access/); expect(cf[0].diagnostics.screenshot).toMatch(/^data:image\/jpeg;base64,/); expect(cf[0].diagnostics.browser.webdriver).toBe(true);
    expect(st.cloudflare.length).toBe(cf.length); expect(JSON.stringify(st.cloudflare)).not.toContain('data:image');           // the live status stays light: screenshots are fetched on demand
    const rep = (await A.get(`/api/loadtests/${r.body.id}/report?format=json`)).body; expect(rep.result).toBe('BLOCKED'); expect(rep.resultReasons.join(' ')).toMatch(/BLOCKED by Cloudflare verification \(Verification failed\)/); expect(rep.cloudflare[0].state).toBe('failed');
    const html = (await A.get(`/api/loadtests/${r.body.id}/report?format=html`)).text; expect(html).toContain('Cloudflare verification'); expect(html).toContain('Verification failed'); expect(html).toContain('authorized staging access'); expect(html).toContain('data:image/jpeg');
  }, 120000);

  it('shopping journey: a verification that completes by itself is waited for and the journey continues; the dashboard reports "Verification successful"', async () => {
    const sh = await shop({ cf: 'pending' });
    const r = await start({ journey: 'shopping', targetUrl: sh.url, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' }, users: 1 }); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); expect(st.counts.successful).toBeGreaterThan(0); expect(st.counts.botProtection).toBe(0); expect(sh.hits.productViews).toBeGreaterThan(0);
    const cf = (await A.get(`/api/loadtests/${r.body.id}/cloudflare`)).body.cloudflare; expect(cf[0]).toMatchObject({ state: 'verified', label: 'Verification successful', ok: true }); expect(cf[0].history.map((h) => h.state)).toEqual(['pending', 'verified']);
    const rep = (await A.get(`/api/loadtests/${r.body.id}/report?format=json`)).body; expect(rep.result).not.toBe('BLOCKED');
  }, 120000);

  it('an expired challenge is its own state in the dashboard (not "failed")', async () => {
    const sh = await shop({ cf: 'expired' });
    const r = await start({ journey: 'shopping', targetUrl: sh.url, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' }, users: 1 }); const st = await wait(r.body.id);
    const cf = (await A.get(`/api/loadtests/${r.body.id}/cloudflare`)).body.cloudflare; expect(cf[0]).toMatchObject({ state: 'expired', label: 'Challenge expired', ok: false }); expect(cf[0].message).toMatch(/EXPIRED/); expect(st.counts.successful).toBe(0);
  }, 120000);

  it('evidence journey: stops at the homepage as FAILED/bot_protection with the Cloudflare reason', async () => {
    const sh = await startEvidenceShop({ delayMs: 10, mode: 'cfFailed' }); shops.push(sh);
    const r = await start({ journey: 'evidence', scenario: 'smoke', users: 3, targetUrl: sh.url, evidence: { navLabel: 'Electrical' } }); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); const ev = (await A.get(`/api/loadtests/${r.body.id}/evidence`)).body.users;
    expect(st.counts.botProtection).toBeGreaterThanOrEqual(3); expect(ev[0].steps.find((x) => x.id === 'homepage')).toMatchObject({ status: 'FAILED' }); expect(ev[0].steps.find((x) => x.id === 'homepage').error).toMatch(/Cloudflare verification FAILED/);
    expect(sh.log.homeHits).toBe(3 + 1); expect(sh.log.adds).toEqual([]);                              // 3 users + the run's reachability check: one homepage request per user, nothing added to any cart
    expect((await A.get(`/api/loadtests/${r.body.id}/cloudflare`)).body.cloudflare[0].state).toBe('failed');
  }, 120000);

  it('COD journey: BLOCKED at the very first step (readiness, and with a saved session), nothing signed into, added or ordered', async () => {
    const sh = await startCodShop({ delayMs: 10, mode: 'asure,cfFailed' }); shops.push(sh);
    const base = { journey: 'cod', scenario: 'low', targetUrl: sh.url, users: 1, cod: { navLabel: 'Electrical', stagingApproved: true } };
    const r1 = await start({ ...base, accounts: [] }); const s1 = await wait(r1.body.id); const m1 = (await A.get(`/api/loadtests/${r1.body.id}/evidence`)).body.users[0];
    expect(s1.result).toBe('BLOCKED'); expect(m1.steps.find((x) => x.id === 'discovery')).toMatchObject({ status: 'BLOCKED' }); expect(m1.blockedReason).toMatch(/Cloudflare verification FAILED/); expect(m1.cloudflare).toMatchObject({ state: 'failed' });
    const sid = sh.sessionFor('t@t.test');
    const r2 = await start({ ...base, accounts: [{ username: 't', storageState: { cookies: [{ name: 'sid', value: sid, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } }] });
    const s2 = await wait(r2.body.id); const m2 = (await A.get(`/api/loadtests/${r2.body.id}/evidence`)).body.users[0];
    expect(s2.result).toBe('BLOCKED'); expect(m2.steps.find((x) => x.id === 'login')).toMatchObject({ status: 'BLOCKED' }); expect(m2.steps.find((x) => x.id === 'login').reason).toMatch(/authorized staging access/);
    expect(sh.log.logins).toEqual([]); expect(sh.log.adds).toEqual([]); expect(sh.log.orders).toEqual([]);
    const html = (await A.get(`/api/loadtests/${r2.body.id}/report?format=html`)).text; expect(html).toContain('Cloudflare verification'); expect(html).toContain('BLOCKED'); expect(html).not.toContain(sid);
  }, 180000);

  it('website discovery: a failed verification stops it with the exact state; a self-completing one is waited for and discovery continues', async () => {
    const bad = await shop({ cf: 'failed' }); const good = await shop({ cf: 'pending' });
    const run = async (url) => { const r = await A.post('/api/discovery').set(H).send({ targetUrl: url, authorized: true, pageDelayMs: 300, maxProducts: 3 }).expect(202); for (let i = 0; i < 120; i++) { const s = (await A.get(`/api/discovery/${r.body.id}`)).body; if (s.status !== 'running') return s; await sleep(1000); } throw new Error('discovery timeout'); };
    const b = await run(bad.url); expect(b.report.cloudflare).toMatchObject({ state: 'failed', ok: false }); expect(b.report.blocked).toMatch(/Cloudflare verification FAILED/); expect(b.report.categories.length).toBe(0); expect(bad.hits.productViews).toBe(0);
    const g = await run(good.url); expect(g.report.cloudflare).toMatchObject({ state: 'verified', ok: true }); expect(g.report.blocked).toBeFalsy(); expect(g.report.categories.length).toBeGreaterThan(0);
  }, 180000);

  it('the dashboard UI shows the exact Cloudflare state and reason when the website cannot be analyzed', async () => {
    const sh = await shop({ cf: 'failed' });
    const srv = await new Promise((r) => { const sv = made.app.listen(0, '127.0.0.1', () => r(sv)); }); const base = `http://127.0.0.1:${srv.address().port}`;
    const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    try {
      await p.goto(base); await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', 'pass-1234'); await p.click('button:has-text("Sign in")'); await p.waitForSelector('text=Test your website');
      await p.fill('input[type=url]', sh.url); await p.locator('label:has-text("explicit permission") input').first().check(); await p.click('button:has-text("Start Load Testing")');
      await p.waitForSelector('#cloudflare', { timeout: 120000 });
      const text = await p.locator('#cloudflare').innerText();
      expect(text).toMatch(/Cloudflare verification: Verification failed/); expect(text).toMatch(/The shopping journey was stopped/); expect(text).toMatch(/never bypassed/i); expect(text).toMatch(/authorized staging access/);
      await p.locator('#cloudflare summary').first().click(); await p.waitForSelector('#cloudflare img[alt^="Screenshot"]'); await p.screenshot({ path: 'reports/ui/cloudflare-panel.png' });
      expect(errs).toEqual([]);
    } finally { await b.close(); srv.close(); }
  }, 240000);
});
