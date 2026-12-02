// COD order placement + cancellation is allowed ONLY in the Low and Threshold scenarios: enforced by validation, by the orchestrator,
// and by the browser worker itself. Local stubs only: no real website is contacted and nothing is ordered.
import { describe, it, expect, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { validateRequest } from '../server/validate.js';
import { SCENARIOS } from '../server/scenarios.js';
import { COD_SCENARIOS, COD_SCENARIO_ERROR, codScenarioAllowed, codMaxUsers } from '../lib/cod-policy.js';
import { runCodSession } from '../worker/cod.js';
import { browserInstalled } from '../worker/capacity.js';
import { codModeOk } from '../web/src/Quick.jsx';

const H = { 'x-requested-with': 'loadtest-admin' };
const env = (o = {}) => ({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: 'shop.test', ORDER_ALLOWED_HOSTS: 'shop.test', DB_FILE: ':memory:', ...o });
const cfg = loadConfig(env());
const accounts = (n) => Array.from({ length: n }, (_, i) => ({ username: `u${i + 1}@t.test`, password: `pw${i + 1}` }));
// a COD request that satisfies every OTHER safety requirement (approved staging, enough approved accounts, order host allowed)
const cod = (scenario, users = 1, o = {}) => ({ journey: 'cod', ...(scenario === undefined ? {} : { scenario }), targetUrl: 'https://shop.test', users, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 30, authorized: true,
  recording: 'off', loginMode: 'password', accounts: accounts(users), cod: { navLabel: 'Electrical', stagingApproved: true }, ...o });

describe('COD scenario rule (validation)', () => {
  it('the allow-list is exactly Low and Threshold; the UI uses the same rule', () => {
    expect([...COD_SCENARIOS]).toEqual(['low', 'threshold']);
    for (const s of Object.keys(SCENARIOS)) expect(codScenarioAllowed(s), s).toBe(['low', 'threshold'].includes(s));
    for (const m of ['smoke', 'low', 'threshold', 'penetration']) expect(codModeOk(m), m).toBe(['low', 'threshold'].includes(m));
  });
  it('Low + COD and Threshold + COD are accepted when every other safety requirement is met', () => {
    for (const s of ['low', 'threshold']) { const r = validateRequest(cod(s), cfg); expect(r.ok, `${s}: ${JSON.stringify(r.errors)}`).toBe(true); expect(r.data.scenario).toBe(s); }
  });
  it('every other scenario is rejected with the exact message: Smoke, Custom, Gradual, Spike, Stability, Penetration, a future one, or none', () => {
    for (const s of ['smoke', 'custom', 'gradual', 'spike', 'stability', 'penetration', 'soak', 'PENETRATION', '', null, undefined]) {
      const r = validateRequest(cod(s), cfg);
      expect(r.ok, String(s)).toBe(false); expect(r.errors.join(' '), String(s)).toContain(COD_SCENARIO_ERROR);
    }
  });
  it('a future scenario added to SCENARIOS (e.g. penetration) is still refused until deliberately allowed', () => {
    SCENARIOS.penetration = { label: 'Penetration (future)', min: 1, max: 10, defaults: { users: 1, rampUpMinutes: 0, durationMinutes: 1 } };
    try { const r = validateRequest(cod('penetration'), cfg); expect(r.ok).toBe(false); expect(r.errors.join(' ')).toContain(COD_SCENARIO_ERROR); expect(codScenarioAllowed('penetration')).toBe(false); }
    finally { delete SCENARIOS.penetration; }
  });
  it('COD keeps its own 1-5 user range in Low and Threshold; the 5-user ceiling cannot be raised', () => {
    for (const s of ['low', 'threshold']) {
      for (const n of [1, 2, 5]) { const r = validateRequest(cod(s, n), cfg); expect(r.ok, `${s} ${n}: ${JSON.stringify(r.errors)}`).toBe(true); }
      for (const n of [6, 10]) { const r = validateRequest(cod(s, n), cfg); expect(r.ok, `${s} ${n}`).toBe(false); expect(r.errors.join(' ')).toMatch(/limited to 5 users/); }
    }
    expect(codMaxUsers(50)).toBe(5); expect(codMaxUsers(3)).toBe(3); expect(codMaxUsers(undefined)).toBe(5);
    const loose = loadConfig(env({ MAX_COD_USERS: '50' })); const r = validateRequest(cod('low', 6), loose); expect(r.ok).toBe(false); expect(r.errors.join(' ')).toMatch(/limited to 5 users/);
  });
  it('the other COD safety checks still apply in Low/Threshold (approval, accounts, order host)', () => {
    expect(validateRequest(cod('low', 1, { cod: { navLabel: 'Electrical', stagingApproved: false } }), cfg).ok).toBe(false);
    expect(validateRequest(cod('low', 2, { accounts: accounts(1) }), cfg).errors.join(' ')).toMatch(/not enough approved test accounts/);
    expect(validateRequest(cod('threshold'), loadConfig(env({ ORDER_ALLOWED_HOSTS: '' }))).errors.join(' ')).toMatch(/Order placement is not enabled/);
  });
  it('normal shopping/browsing tests keep their existing scenario limits', () => {
    const shop = (scenario, users) => validateRequest({ journey: 'shopping', scenario, targetUrl: 'https://shop.test', users, mode: 'headless', rampUpMinutes: 1, durationMinutes: 1, timeoutSeconds: 30, authorized: true, shop: { productLinkSelector: 'a', depth: 'browse' } }, cfg);
    expect(shop('low', 10).ok).toBe(true); expect(shop('low', 100).ok).toBe(true);
    for (const n of [1, 5, 9, 101]) expect(shop('low', n).errors.join(' '), `low ${n}`).toMatch(/requires 10-100 users/);
    expect(shop('smoke', 3).ok).toBe(true); expect(shop('smoke', 1).errors.join(' ')).toMatch(/requires 3 users/);
    expect(shop('threshold', 4).ok).toBe(true); expect(shop('threshold', 3).errors.join(' ')).toMatch(/requires 4-1000 users/);
  });
});

describe('COD scenario rule (direct API requests and orchestrator)', () => {
  it('direct API requests with a non-COD scenario are refused on both preflight and start; multi-user COD stays locked until a single-user run passes', async () => {
    const made = createApp(loadConfig(env({ ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1' })));
    const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'a', password: 'pass-1234' }).expect(200);
    try {
      for (const s of ['smoke', 'custom', 'gradual', 'spike', 'stability', 'penetration']) {
        const body = cod(s, 1, { targetUrl: 'http://127.0.0.1:9/' });
        const st = await agent.post('/api/loadtests').set(H).send(body); expect(st.status, s).toBe(400); expect(JSON.stringify(st.body), s).toContain(COD_SCENARIO_ERROR);
        const pf = await agent.post('/api/loadtests/preflight').set(H).send(body); expect(pf.status, s).toBe(400); expect(JSON.stringify(pf.body), s).toContain(COD_SCENARIO_ERROR);
      }
      // the orchestrator checks again on its own (defence in depth, e.g. if validation were bypassed)
      expect(made.orch.codGateIssues({ journey: 'cod', scenario: 'smoke', users: 1, accounts: [], targetUrl: 'http://127.0.0.1:9/' })).toEqual([COD_SCENARIO_ERROR]);
      expect(made.orch.codGateIssues({ journey: 'cod', scenario: 'low', users: 1, accounts: accounts(1), targetUrl: 'http://127.0.0.1:9/' })).toEqual([]);
      expect(made.orch.codGateIssues({ journey: 'cod', scenario: 'threshold', users: 2, accounts: accounts(2), targetUrl: 'http://127.0.0.1:9/' }).join(' ')).toMatch(/Multi-user COD testing is locked/);
      expect(made.orch.codGateIssues({ journey: 'shopping', scenario: 'smoke', users: 3 })).toEqual([]);
    } finally { await made.orch.shutdown(); }
  });
});

describe.skipIf(!browserInstalled())('COD scenario rule (the browser worker refuses on its own)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cod-scn-')); let browser, site, hits = 0;
  afterAll(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  it('a job for a non-COD scenario never loads the website, never carts, orders or cancels, and is reported BLOCKED with the reason', async () => {
    site = http.createServer((q, s) => { hits++; s.end('<h1>shop</h1>'); }); await new Promise((r) => site.listen(0, '127.0.0.1', r));
    browser = await chromium.launch({ headless: true });
    for (const scenario of ['smoke', 'custom', 'penetration', undefined]) {
      const events = [], done = []; let pageSeen = null;
      const run = { signal: new AbortController().signal, evidenceDir: () => tmp, track: () => {}, register: (id, page) => { pageSeen = page; }, unregister: () => {}, evidenceDone: (id, man) => done.push(man) };
      const cfg2 = { runId: 'T-scn', targetUrl: `http://127.0.0.1:${site.address().port}/`, timeoutMs: 10000, cod: { navLabel: 'Electrical', stagingApproved: true, fullApproved: true, readiness: false, scenario } };
      await runCodSession(browser, { id: 'u0001', username: 'u1@t.test', password: 'pw' }, cfg2, (e) => events.push(e), run);
      const man = done[0];
      expect(man.verdict, String(scenario)).toBe('BLOCKED'); expect(man.blockedReason).toContain(COD_SCENARIO_ERROR);
      expect(man.steps.find((s) => s.id === 'discovery').status).toBe('BLOCKED');
      for (const id of ['add_to_cart', 'place_order', 'cancel_order']) expect(man.steps.find((s) => s.id === id).status, id).toBe('SKIPPED');
      expect(man.order).toBeNull();
      expect(pageSeen && pageSeen.url()).toBe('about:blank');                                          // nothing was loaded
      expect(events.some((e) => e.type === 'journey_ok')).toBe(false);
    }
    expect(hits).toBe(0);                                                                                 // the website never received a single request
  }, 120000);
});
