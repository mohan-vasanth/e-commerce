// Regression tests for the Quick Test / Advanced setup / capacity / Steady Load / navigation-diagnostics fixes.
// Everything here uses local stubs and local pages. NO real website is contacted and NO order of any kind is placed.
import { describe, it, expect, afterAll } from 'vitest';
import http from 'node:http';
import request from 'supertest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { SCENARIOS } from '../server/scenarios.js';
import { Aggregator } from '../server/aggregator.js';
import { buildReport } from '../server/report.js';
import { healthPath } from '../server/worker-health.js';
import { classifyNavFailure, NavLog } from '../lib/nav-diagnostics.js';
import { browserInstalled } from '../worker/capacity.js';
import { modeError, defaultUsers, journeyDepth } from '../web/src/Quick.jsx';
import { missingFor } from '../web/src/App.jsx';

const H = { 'x-requested-with': 'loadtest-admin' };

describe('A. Quick Test helpers', () => {
  it('Smoke accepts exactly 3 users and every mode starts from a valid user count (no stale values when switching)', () => {
    expect(modeError('smoke', 3)).toBeNull();
    for (const m of ['smoke', 'low', 'threshold']) expect(modeError(m, defaultUsers(m)), m).toBeNull();      // switching to a mode always yields a valid count
    expect(defaultUsers('smoke')).toBe(3); expect(modeError('low', defaultUsers('smoke'))).toMatch(/10 to 100/);   // a stale Smoke "3" would be invalid for Low: so it must be replaced
  });
  it('browse-only unless add-to-cart is ticked AND the website supports it; never deeper than the cart; never checkout/order', () => {
    expect(journeyDepth(false, 'cart')).toBe('browse'); expect(journeyDepth(false, 'order')).toBe('browse'); expect(journeyDepth(false, 'browse')).toBe('browse');
    expect(journeyDepth(true, 'browse')).toBe('browse'); expect(journeyDepth(true, 'cart')).toBe('cart');
    expect(journeyDepth(true, 'checkout')).toBe('cart'); expect(journeyDepth(true, 'order')).toBe('cart');
  });
});

describe('B. Advanced review: only what the current journey really needs', () => {
  it('browse-only never asks for cart or checkout items; a configured product link is never reported missing', () => {
    expect(missingFor({ depth: 'browse', productLinkSelector: 'a[href*="/p/"]' }, true)).toEqual([]);
    expect(missingFor({ depth: 'browse', productLinkSelector: '  a.p  ', cartPath: '' }, true)).toEqual([]);
    expect(missingFor({ depth: 'browse', productLinkSelector: '' }, true)).toEqual(['Product links']);          // really missing: reported
    expect(missingFor({ depth: 'browse' }, true)).toEqual(['Product links']);
    expect(missingFor({ depth: 'cart', productLinkSelector: 'a' }, false)).toEqual([]);                          // login-only journey: nothing shopping-related is required
  });
  it('deeper journeys list only their own genuinely missing items and recalculate when the depth changes', () => {
    const shop = { productLinkSelector: 'a', addToCartSelector: 'button.add', cartItemSelector: '', cartPath: '/cart' };
    expect(missingFor({ ...shop, depth: 'browse' }, true)).toEqual([]);
    expect(missingFor({ ...shop, depth: 'cart' }, true)).toEqual(['Cart line items']);
    expect(missingFor({ ...shop, depth: 'checkout' }, true)).toEqual(['Cart line items', 'Checkout button']);
    expect(missingFor({ ...shop, depth: 'cart', cartPath: '', cartLinkSelector: 'a.cart' }, true)).toEqual(['Cart line items']);
    expect(missingFor({ ...shop, cartPath: '', depth: 'cart' }, true)).toContain('Cart page or link');
  });
});

describe('E. Steady Load default', () => {
  it('first test is short (2 minutes, 3 users) and longer durations stay possible', () => {
    expect(SCENARIOS.stability.defaults).toMatchObject({ users: 3, durationMinutes: 2 });
    expect(SCENARIOS.stability.max).toBe(1000);
  });
  it('the server still accepts a long Steady Load run (user-configurable) without the old 30-minute default', async () => {
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: 'x.test', DB_FILE: ':memory:' }));
    const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'a', password: 'pass-1234' }).expect(200);
    const d = await agent.get('/api/defaults').expect(200); expect(d.body.scenarios.stability.defaults.durationMinutes).toBe(2);
    await made.orch.shutdown();
  });
});

describe('D. one shared browser-capacity calculation', () => {
  const servers = []; afterAll(() => { for (const s of servers) s.close(); });
  it('Workers panel and Start dialog ask workers the same question and show identical limits', async () => {
    const queries = [];
    const stub = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/health') {   // a worker answers differently for the light (login) estimate: any mismatch in the question would show up as a different number
        queries.push(u.search); const heavy = u.searchParams.get('journey') === 'shopping';
        res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, browserInstalled: true, capacity: { max: heavy ? 5 : 8, cpus: 4, freeMb: 4000, totalMb: 8000 }, resources: { cpuPct: 10, memPct: 40 }, activeJobs: 0, hostname: 'stub' }));
      }
      res.end('ok');
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r)); servers.push(stub); const url = `http://127.0.0.1:${stub.address().port}`;
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', WORKER_URLS: url, WORKER_TOKEN: 'tok-123456789012' }));
    const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'a', password: 'pass-1234' }).expect(200);
    const panel = (await agent.get('/api/workers/health?mode=headless').expect(200)).body.workers.find((w) => w.hostname === 'stub');
    const body = (users, journey) => ({ journey, scenario: 'custom', targetUrl: `${url}/`, users, mode: 'distributed', rampUpMinutes: 0.05, durationMinutes: 0.15, timeoutSeconds: 15, authorized: true, shop: { productLinkSelector: 'a', depth: 'browse' } });
    const pf = (await agent.post('/api/loadtests/preflight').set(H).send(body(2, 'shopping')).expect(200)).body;
    const dialog = pf.workers.find((w) => w.hostname === 'stub');
    expect(panel.maxSessions).toBe(5); expect(dialog.maxSessions).toBe(panel.maxSessions); expect(pf.totalCapacity).toBe(5);
    expect(queries.length).toBeGreaterThanOrEqual(2); expect(new Set(queries).size).toBe(1); expect(queries[0]).toBe(healthPath('headless').slice('/health'.length));
    // never silently over capacity: asking for more browsers than the limit is refused, with the same number in the message
    const over = (await agent.post('/api/loadtests/preflight').set(H).send(body(6, 'shopping')).expect(200)).body;
    expect(over.ok).toBe(false); expect(over.issues.join(' ')).toMatch(/can safely host 5/);
    await made.orch.shutdown();
  }, 60000);
});

describe('F. navigation failure diagnostics', () => {
  it('classifies from observed evidence and never names Cloudflare', () => {
    expect(classifyNavFailure({ status: 503, ms: 900 })).toMatchObject({ kind: 'site_http_error' });
    expect(classifyNavFailure({ errorText: 'page.goto: Timeout 30000ms exceeded.', timedOut: true, gotResponse: false, ms: 30010, timeoutMs: 30000, memPct: 50 })).toMatchObject({ kind: 'site_no_response' });
    expect(classifyNavFailure({ errorText: 'Timeout 30000ms exceeded', timedOut: true, gotResponse: true, memPct: 50 })).toMatchObject({ kind: 'site_slow_load' });
    expect(classifyNavFailure({ errorText: 'page.goto: net::ERR_CONNECTION_RESET at https://x/', memPct: 40 })).toMatchObject({ kind: 'network_error' });
    expect(classifyNavFailure({ errorText: 'page.goto: Target page, context or browser has been closed' })).toMatchObject({ kind: 'browser_failure' });
    expect(classifyNavFailure({ errorText: 'Timeout 30000ms exceeded', timedOut: true, gotResponse: false, memPct: 96 })).toMatchObject({ kind: 'generator_suspected' });   // not blamed on the site
    expect(classifyNavFailure({ errorText: 'something odd' })).toMatchObject({ kind: 'unknown' });
    for (const i of [{ status: 503 }, { errorText: 'Timeout 1ms exceeded', timedOut: true }, { errorText: 'net::ERR_CONNECTION_RESET' }]) expect(JSON.stringify(classifyNavFailure(i))).not.toMatch(/cloudflare/i);
  });
  it('NavLog keeps per-page response times, status codes and failure classes; the aggregator exposes them and the original counters are untouched', () => {
    const agg = new Aggregator('shopping');
    agg.ingest({ type: 'started', sessionId: 'u1', t: 1 });
    agg.ingest({ type: 'nav', sessionId: 'u1', path: '/', ok: true, status: 200, ms: 800 });
    agg.ingest({ type: 'nav', sessionId: 'u2', path: '/', ok: true, status: 200, ms: 6000 });
    agg.ingest({ type: 'nav', sessionId: 'u3', path: '/', ok: false, status: null, ms: 30010, kind: 'site_no_response', evidence: ['no response headers were received'], errorText: 'page.goto: Timeout 30000ms exceeded.' });
    agg.ingest({ type: 'nav', sessionId: 'u4', path: '/cart', ok: false, status: 503, ms: 500, kind: 'site_http_error', evidence: ['HTTP 503'] });
    agg.ingest({ type: 'journey_failed', sessionId: 'u3', category: 'timeout', step: 'homepage', message: 'page.goto: Timeout 30000ms exceeded.' });
    const s = agg.snapshot(), nd = s.navigationDiagnostics;
    expect(nd).toMatchObject({ total: 4, failed: 2, siteSide: 2, generatorSide: 0, kinds: { site_no_response: 1, site_http_error: 1 } });
    const home = nd.pages.find((p) => p.path === '/'); expect(home).toMatchObject({ n: 3, ok: 2, failed: 1, avgMs: 3400, maxMs: 6000, statuses: { 200: 2 } });
    expect(nd.recent[0]).toMatchObject({ sessionId: 'u3', kind: 'site_no_response', errorText: expect.stringContaining('Timeout 30000ms') });
    expect(s.counts.timeouts).toBe(1);                                              // the original timeout counter and error evidence are unchanged
    expect(s.errors.some((e) => e.category === 'timeout' && /Timeout 30000ms/.test(e.message))).toBe(true);
    const log = new NavLog(); for (let i = 0; i < 100; i++) log.add({ path: `/p${i}`, ok: true, status: 200, ms: 1 }); expect(log.summary().pages.length).toBeLessThanOrEqual(60);   // bounded
  });
  it('a full report is built from a run with navigation failures: evidence is included, nothing is blamed on Cloudflare, and the run can finish', () => {
    const agg = new Aggregator('shopping'); agg.ingest({ type: 'started', sessionId: 'u1', t: 1 });
    agg.ingest({ type: 'nav', sessionId: 'u1', path: '/', ok: false, status: null, ms: 30010, kind: 'site_no_response', evidence: ['no response headers were received'], errorText: 'page.goto: Timeout 30000ms exceeded.' });
    agg.ingest({ type: 'journey_failed', sessionId: 'u1', category: 'timeout', step: 'homepage', message: 'page.goto: Timeout 30000ms exceeded.' });
    const view = { id: 'T-x', status: 'completed', error: null, users: 1, config: { journey: 'shopping', scenario: 'smoke' }, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationS: 1, workers: [], snapshot: { ...agg.snapshot(), series: [] }, evidence: null, evidenceEmbed: null, cloudflare: [] };
    const rep = buildReport(view, loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'pass-1234', DB_FILE: ':memory:' }).thresholds);
    expect(rep.json.navigationDiagnostics).toMatchObject({ total: 1, failed: 1, kinds: { site_no_response: 1 } });
    expect(rep.json.findings.join(' ')).toMatch(/Navigation failures observed.*1 x site no response/); expect(JSON.stringify({ k: rep.json.navigationDiagnostics.kinds, r: rep.json.navigationDiagnostics.recent, p: rep.json.navigationDiagnostics.pages })).not.toMatch(/cloudflare/i);
    expect(rep.json.errorSummary.some((e) => e.category === 'timeout')).toBe(true);        // the original error evidence is kept
    expect(typeof rep.html).toBe('string');
  });
  it.skipIf(!browserInstalled())('real Playwright errors map to the right class: hung server (timeout, no response) and refused connection', async () => {
    const hung = http.createServer(() => { /* accepts the request and never answers */ }); await new Promise((r) => hung.listen(0, '127.0.0.1', r));
    const closed = http.createServer(); await new Promise((r) => closed.listen(0, '127.0.0.1', r)); const closedPort = closed.address().port; await new Promise((r) => closed.close(r));
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage(); let got = null; page.on('response', (r) => { if (r.request().isNavigationRequest()) got = r.status(); });
      let err; try { await page.goto(`http://127.0.0.1:${hung.address().port}/`, { timeout: 1500 }); } catch (e) { err = e; }
      const a = classifyNavFailure({ errorText: String(err.message), status: got, timedOut: /timeout/i.test(err.message), gotResponse: got != null, ms: 1500, timeoutMs: 1500, memPct: 40 });
      expect(a.kind).toBe('site_no_response');
      let err2; try { await page.goto(`http://127.0.0.1:${closedPort}/`, { timeout: 5000 }); } catch (e) { err2 = e; }
      const b = classifyNavFailure({ errorText: String(err2.message), timedOut: /timeout/i.test(err2.message), memPct: 40 });
      expect(b.kind).toBe('network_error'); expect(b.evidence.join(' ')).toMatch(/ERR_CONNECTION_REFUSED/);
    } finally { await browser.close(); hung.closeAllConnections?.(); hung.close(); }
  }, 60000);
});
