// Saved-session handling: file detection, static checks, LIVE sign-in verification from the real page state, the journey's BLOCKED / PASS statuses,
// and the report wording. Everything runs against the controlled LOCAL test shop with real Chromium. Nothing here touches AsureMart.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { analyzeStorageState, listSessions, loadSession } from '../server/sessions.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const HOST = 'pp.example.test', NOW = Date.parse('2026-12-01T00:00:00Z');
const ck = (o = {}) => ({ name: 'sid', value: 'SECRET-COOKIE-VALUE-123', domain: HOST, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax', ...o });

describe('session file analysis (no browser)', () => {
  it('describes a session without ever returning its contents', () => {
    expect(analyzeStorageState(null, HOST, NOW)).toMatchObject({ state: 'invalid' });
    expect(analyzeStorageState({ cookies: 'x' }, HOST, NOW)).toMatchObject({ state: 'invalid' });
    expect(analyzeStorageState({ cookies: [], origins: [] }, HOST, NOW)).toMatchObject({ state: 'empty' });
    expect(analyzeStorageState({ cookies: [ck({ domain: 'other.site' })] }, HOST, NOW)).toMatchObject({ state: 'wrong-site', hostCookies: 0 });
    expect(analyzeStorageState({ cookies: [ck({ expires: NOW / 1000 - 3600 }), ck({ name: 'b', expires: NOW / 1000 - 60 })] }, HOST, NOW)).toMatchObject({ state: 'expired', expiredCookies: 2 });
    const ok = analyzeStorageState({ cookies: [ck(), ck({ name: 'p', expires: NOW / 1000 + 86400 })] }, HOST, NOW);
    expect(ok).toMatchObject({ state: 'ok', hostCookies: 2, sessionCookies: 1 }); expect(ok.expiresAt).toBe('2026-12-02T00:00:00.000Z');
    expect(JSON.stringify(ok)).not.toContain('SECRET-COOKIE-VALUE');
    expect(analyzeStorageState({ cookies: [ck({ domain: '.' + HOST })] }, HOST, NOW).state).toBe('ok');          // a leading dot is still this site
  });
  it('lists the sessions folder, reports a missing folder, and rejects unsafe file names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-sess-'));
    expect(listSessions(path.join(dir, 'nope'), HOST)).toMatchObject({ exists: false, files: [] });
    fs.writeFileSync(path.join(dir, 'session-1.json'), JSON.stringify({ username: 'tester@example.test', storageState: { cookies: [ck()], origins: [] } }));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json'); fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    const l = listSessions(dir, HOST); expect(l.exists).toBe(true); expect(l.files.map((f) => f.file).sort()).toEqual(['broken.json', 'session-1.json']);
    expect(l.files.find((f) => f.file === 'session-1.json')).toMatchObject({ state: 'ok', label: 'te***@example.test' }); expect(l.files.find((f) => f.file === 'broken.json').state).toBe('invalid');
    expect(JSON.stringify(l)).not.toContain('SECRET-COOKIE-VALUE');
    expect(loadSession(dir, 'session-1.json').storageState.cookies).toHaveLength(1);
    for (const bad of ['../session-1.json', '..\\x.json', 'a/b.json', '/etc/passwd', 'x.txt', '']) expect(() => loadSession(dir, bad), bad).toThrow();
    expect(() => loadSession(dir, 'missing.json')).toThrow(/was not found/);
  });
});

describe.skipIf(!browserInstalled())('sign-in verification and the journey with saved sessions (local test shop, real browsers)', () => {
  let shop, challengeShop, made, A, dir; const shops = [];
  const sessionFile = (name, cookies) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ username: name.replace('.json', ''), storageState: { cookies, origins: [] } }));
  const good = (s, email = 'tester@t.test') => [ck({ domain: '127.0.0.1', value: s.sessionFor(email) })];
  const wait = async (id) => { for (let i = 0; i < 240; i++) { const r = await A.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const run = async (target, accounts) => A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: target, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, recording: 'off', accounts, cod: { navLabel: 'Electrical', stagingApproved: true } });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-sess-api-'));
    shop = await startCodShop({ delayMs: 20, mode: 'asure' }); challengeShop = await startCodShop({ delayMs: 20, mode: 'asure,challenge' }); shops.push(shop, challengeShop);
    made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', SESSIONS_DIR: dir, TEST_RESULTS_DIR: './data/test-results-sessauth', EVIDENCE_DIR: './data/test-evidence' }));
    A = request.agent(made.app); await A.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
    sessionFile('good.json', good(shop)); sessionFile('invalid.json', [ck({ domain: '127.0.0.1', value: 'not-a-real-session' })]);
    sessionFile('expired.json', [ck({ domain: '127.0.0.1', expires: Date.now() / 1000 - 3600 })]); sessionFile('wrongsite.json', [ck({ domain: 'elsewhere.example' })]);
    sessionFile('challenge.json', good(challengeShop, 'c@t.test'));
  }, 60000);
  afterAll(async () => { await made?.orch.shutdown(); for (const s of shops) await s.close(); });

  it('GET /api/sessions shows which files exist and whether each looks usable (never their contents); a missing folder is reported', async () => {
    const r = await A.get(`/api/sessions?url=${encodeURIComponent(shop.url)}`).expect(200);
    expect(r.body).toMatchObject({ exists: true, host: '127.0.0.1' }); expect(r.body.dir).toBe(dir);
    const by = Object.fromEntries(r.body.files.map((f) => [f.file, f])); expect(by['good.json'].state).toBe('ok'); expect(by['expired.json'].state).toBe('expired'); expect(by['wrongsite.json'].state).toBe('wrong-site');
    expect(JSON.stringify(r.body)).not.toContain(good(shop)[0].value);
    const empty = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', SESSIONS_DIR: path.join(dir, 'missing-folder') }));
    const A2 = request.agent(empty.app); await A2.post('/api/auth/login').set(H).send({ username: 'a', password: 'p' }).expect(200);
    const none = await A2.get(`/api/sessions?url=${encodeURIComponent(shop.url)}`).expect(200); expect(none.body).toMatchObject({ exists: false, files: [] }); expect(none.body.howTo).toMatch(/save-session/); await empty.orch.shutdown();
    expect((await request(made.app).get('/api/sessions')).status).toBe(401);                                    // admin only
  });

  it('POST /api/sessions/validate: a signed-in session is VALID (from the real page); invalid, expired, wrong-site and bot-protection sessions are refused with a clear reason', async () => {
    const v = async (file, target = shop.url) => (await A.post('/api/sessions/validate').set(H).send({ targetUrl: target, file }).expect(200)).body;
    const ok = await v('good.json'); expect(ok.status).toBe('SIGNED_IN'); expect(ok.checkedAt).toBeTruthy(); expect(ok.ok).toBe(true); expect(ok.live.state).toBe('valid'); expect(ok.live.evidence.join(' ')).toMatch(/orders page .* opened without a sign-in prompt/);
    const bad = await v('invalid.json'); expect(bad.status).toBe('SIGN_IN_REQUIRED'); expect(bad.ok).toBe(false); expect(bad.live.state).toBe('not-signed-in'); expect(bad.live.reason).toMatch(/sign-in page/);       // the shop redirected to /login
    const exp = await v('expired.json'); expect(exp.status).toBe('SESSION_EXPIRED'); expect(exp.ok).toBe(false); expect(exp.fileCheck.state).toBe('expired'); expect(exp.live.state).toBe('not-signed-in'); expect(exp.live.reason).toMatch(/expired/i);
    const wrong = await v('wrongsite.json'); expect(wrong.status).toBe('SESSION_INVALID'); expect(wrong.ok).toBe(false); expect(wrong.live.state).toBe('unverified'); expect(wrong.live.reason).toMatch(/no cookies for 127\.0\.0\.1/);
    const ch = await v('challenge.json', challengeShop.url); expect(ch.status).toBe('CLOUDFLARE_BLOCKED'); expect(ch.ok).toBe(false); expect(ch.live.state).toBe('bot-protection'); expect(ch.live.reason).toMatch(/never bypassed/);
    expect((await A.post('/api/sessions/validate').set(H).send({ targetUrl: shop.url, file: '../good.json' })).status).toBe(400);
    expect((await A.post('/api/sessions/validate').set(H).send({ targetUrl: shop.url, file: 'nothere.json' })).status).toBe(404);
    expect((await A.post('/api/sessions/validate').set(H).send({ targetUrl: 'https://not-approved.example', file: 'good.json' })).status).toBe(400);   // only approved hosts
    expect(JSON.stringify([ok, bad, exp, wrong, ch])).not.toContain(good(shop)[0].value);
    const after = (await A.get(`/api/sessions?url=${encodeURIComponent(shop.url)}`).expect(200)).body.files; const lc = Object.fromEntries(after.map((f) => [f.file, f.lastCheck]));
    expect(lc['good.json']).toMatchObject({ status: 'SIGNED_IN' }); expect(lc['invalid.json']).toMatchObject({ status: 'SIGN_IN_REQUIRED' }); expect(lc['expired.json']).toMatchObject({ status: 'SESSION_EXPIRED' }); expect(lc['good.json'].checkedAt).toMatch(/^2\d{3}-/);
    expect(JSON.stringify(after)).not.toContain(good(shop)[0].value); expect(after.some((f) => f.file.startsWith('.'))).toBe(false);
  }, 120000);

  it('the pre-run check reports every session BEFORE anything starts, and an unknown session file is a clear 400', async () => {
    const pf = (await A.post('/api/loadtests/preflight').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, accounts: [{ sessionFile: 'good.json' }], cod: { navLabel: 'Electrical', stagingApproved: true } }).expect(200)).body;
    expect(pf.ok).toBe(true); expect(pf.sessions).toHaveLength(1); expect(pf.sessions[0]).toMatchObject({ account: 'good', state: 'valid' }); expect(pf.checkedAt).toBeTruthy(); expect(pf.warnings).toEqual([]);
    const pf2 = (await A.post('/api/loadtests/preflight').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, accounts: [{ sessionFile: 'invalid.json' }], cod: { navLabel: 'Electrical', stagingApproved: true } }).expect(200)).body;
    expect(pf2.sessions[0].state).toBe('not-signed-in'); expect(pf2.warnings.join(' ')).toMatch(/BLOCKED and nothing will be ordered/);
    const miss = await A.post('/api/loadtests').set(H).send({ journey: 'cod', scenario: 'low', targetUrl: shop.url, users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 20, authorized: true, accounts: [{ sessionFile: 'nope.json' }], cod: { stagingApproved: true } });
    expect(miss.status).toBe(400); expect(JSON.stringify(miss.body)).toMatch(/was not found/);
  }, 120000);

  it('journey with a valid session file: authentication is verified BEFORE shopping, the order is placed and cancelled, and reports show worker/browser, SIGNED IN and real statuses', async () => {
    const r = await run(shop.url, [{ sessionFile: 'good.json' }]); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); const m = (await A.get(`/api/loadtests/${r.body.id}/evidence`)).body.users[0];
    expect(m.verdict, JSON.stringify(m.steps.map((s) => [s.id, s.status, s.reason || s.error]))).toBe('PASS');
    expect(m.steps[0]).toMatchObject({ id: 'login', status: 'PASS' }); expect(m.steps[0].details).toMatch(/SIGNED_IN: signed-in session verified/i);
    expect(m.auth).toMatchObject({ state: 'valid' }); expect(Date.parse(m.auth.checkedAt)).toBeLessThanOrEqual(Date.parse(m.steps[1].at));                // sign-in confirmed before the first shopping step
    expect(m.browser).toMatch(/^Chromium \d/); expect(m.workerHost).toBeTruthy(); expect(m.workerId).toBe('local'); expect(m.order.id).toMatch(/^ORD-\d+$/);
    expect(shop.log.logins).toEqual([]); expect(shop.log.orders).toHaveLength(1); expect(shop.log.cancels).toHaveLength(1);
    const html = (await A.get(`/api/loadtests/${r.body.id}/report?format=html`)).text; expect(html).toContain('SIGNED_IN'); expect(html).toContain('Browser / worker'); expect(html).toContain('Reason / verification'); expect(html).toMatch(/Chromium \d/);
    const json = JSON.stringify((await A.get(`/api/loadtests/${r.body.id}/report?format=json`)).body); expect(json).not.toContain(good(shop)[0].value); expect(html).not.toContain(good(shop)[0].value); expect(JSON.stringify(m)).not.toContain(good(shop)[0].value);
    expect(st.result).toBe('PASS');
  }, 240000);

  it.each([['invalid.json', 'not-signed-in', /sign-in page/, 'SIGN_IN_REQUIRED'], ['expired.json', 'not-signed-in', /expired|sign-in page/, 'SESSION_EXPIRED'], ['challenge.json', 'bot-protection', /never bypassed/, 'CLOUDFLARE_BLOCKED']])('journey with %s: BLOCKED with a clear reason, NOTHING is added to a cart or ordered, the report says BLOCKED not PASS', async (file, state, reasonRe, code) => {
    const target = file === 'challenge.json' ? challengeShop : shop; const before = { adds: target.log.adds.length, orders: target.log.orders.length };
    const r = await run(target.url, [{ sessionFile: file }]); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); const m = (await A.get(`/api/loadtests/${r.body.id}/evidence`)).body.users[0];
    expect(m.verdict).toBe('BLOCKED'); expect(st.result).toBe('BLOCKED'); expect(m.steps[0]).toMatchObject({ id: 'login', status: 'BLOCKED' }); expect(m.steps[0].reason).toMatch(reasonRe); expect(m.auth.state).toBe(state);
    for (const s of m.steps.slice(1)) expect(s.status).toBe('SKIPPED'); expect(m.order).toBeNull();
    expect(target.log.adds.length).toBe(before.adds); expect(target.log.orders.length).toBe(before.orders);
    const html = (await A.get(`/api/loadtests/${r.body.id}/report?format=html`)).text; expect(html).toContain('BLOCKED'); expect(html).not.toMatch(/(?<!NOT_)SIGNED_IN/); expect(html).toContain(code); expect(m.auth.status).toBe(code);   // never reported as signed in: each case shows its own honest status expect(html).not.toMatch(/ORD-\d+/);
  }, 240000);

  it('unauthenticated read-only discovery and the no-account COD readiness check still work (no session needed)', async () => {
    const before = { logins: shop.log.logins.length, adds: shop.log.adds.length, orders: shop.log.orders.length };
    const r = await run(shop.url, []); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); const m = (await A.get(`/api/loadtests/${r.body.id}/evidence`)).body.users[0];
    expect(st.result).toBe('BLOCKED'); expect(m.mode).toBe('readiness'); expect(m.steps.find((s) => s.id === 'details').status).toBe('PASS'); expect(m.steps.filter((s) => s.status === 'SKIPPED').length).toBeGreaterThanOrEqual(5);
    expect(m.auth).toBeUndefined(); expect([shop.log.logins.length, shop.log.adds.length, shop.log.orders.length]).toEqual([before.logins, before.adds, before.orders]);
    const html = (await A.get(`/api/loadtests/${r.body.id}/report?format=html`)).text; expect(html).toContain('not performed (no approved session)'); expect(html).toContain('SKIPPED');
  }, 240000);

  it('statuses are worded for people: a step that could not be proven is shown as NOT VERIFIED (never PASS) in the HTML report', async () => {
    const legacy = await startCodShop({ delayMs: 20, mode: 'ordersUnreadable', accounts: { 'u1@t.test': 'pw1' } }); shops.push(legacy);
    const r = await run(legacy.url, [{ username: 'u1@t.test', password: 'pw1' }].map((a) => a)); expect(r.status, JSON.stringify(r.body)).toBe(202);
    const st = await wait(r.body.id); const html = (await A.get(`/api/loadtests/${r.body.id}/report?format=html`)).text;
    expect(st.result).toBe('INCONCLUSIVE'); expect(html).toContain('NOT VERIFIED'); expect(html).not.toMatch(/<td class="UNVERIFIED">UNVERIFIED<\/td>/);
  }, 240000);
});
