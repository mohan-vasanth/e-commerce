// Manual sign-in flow, session statuses and the command-line tools, tested against the controlled LOCAL test shop (never the real site).
// In these tests the TEST plays the human: it types into the shop's own sign-in form. The tool under test must only watch, never click or refresh, and must save only a confirmed session.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { authStatus } from '../worker/auth-check.js';
import { listSessions, recordCheck, readChecks } from '../server/sessions.js';
import { waitForManualSignIn, confirmAndSave } from '../scripts/lib/signin-flow.mjs';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

const HOST = '127.0.0.1';
const ck = (o = {}) => ({ name: 'sid', value: 'SECRET-COOKIE-VALUE-123', domain: HOST, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax', ...o });
const chromeExe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a node script and collects its output; lets a test watch stdout and write to stdin. */
function run(args, env = {}, { keepOpen = false } = {}) {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  if (!keepOpen) child.stdin.end();
  return { child, get out() { return out; }, exited, waitFor: async (re, ms = 60000) => { const t = Date.now(); while (!re.test(out)) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${re}. Output so far:\n${out}`); await sleep(250); } return out.match(re); } };
}

describe('status names and remembered checks (no browser)', () => {
  it('maps real page evidence to the five names; a file existing is never SIGNED_IN', () => {
    expect(authStatus({ state: 'valid' })).toBe('SIGNED_IN');
    expect(authStatus({ state: 'not-signed-in' })).toBe('SIGN_IN_REQUIRED');
    expect(authStatus({ state: 'not-signed-in' }, { expiredCookies: 2 })).toBe('SESSION_EXPIRED');
    expect(authStatus({ state: 'unverified' }, { fileState: 'expired' })).toBe('SESSION_EXPIRED');
    expect(authStatus({ state: 'bot-protection' })).toBe('CLOUDFLARE_BLOCKED');
    expect(authStatus({ state: 'unverified' })).toBe('NOT_VERIFIED');
    expect(authStatus(null)).toBe('NOT_VERIFIED');
    expect(authStatus({ state: 'unverified' }, { fileState: 'empty' })).toBe('SESSION_INVALID');      // a file with no cookies cannot be signed in
    expect(authStatus({ state: 'unverified' }, { fileState: 'wrong-site' })).toBe('SESSION_INVALID'); expect(authStatus({ state: 'unverified' }, { fileState: 'invalid' })).toBe('SESSION_INVALID');   // not a session / another website
    expect(authStatus({ state: 'unverified' }, { fileState: 'ok' })).toBe('NOT_VERIFIED');          // a well-formed file proves nothing by itself
  });
  it('remembers the last check per file (status, reason, time) without any contents, and never lists its own bookkeeping file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-checks-'));
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ username: 'x', storageState: { cookies: [ck()], origins: [] } }));
    expect(listSessions(dir, HOST).files[0].lastCheck).toBeNull();
    recordCheck(dir, 's.json', { status: 'SIGN_IN_REQUIRED', state: 'not-signed-in', reason: 'The site sent the browser to its sign-in page.' });
    const f = listSessions(dir, HOST).files; expect(f).toHaveLength(1); expect(f[0].lastCheck).toMatchObject({ status: 'SIGN_IN_REQUIRED' }); expect(f[0].lastCheck.checkedAt).toMatch(/^2\d{3}-/);
    expect(JSON.stringify(readChecks(dir))).not.toContain('SECRET-COOKIE-VALUE'); expect(fs.readFileSync(path.join(dir, '.checks.json'), 'utf8')).not.toContain('SECRET-COOKIE-VALUE');
    recordCheck(dir, '../evil.json', { status: 'SIGNED_IN' }); expect(Object.keys(readChecks(dir))).toEqual(['s.json']);                // unsafe names are ignored
  });
});

describe.skipIf(!browserInstalled())('check-session tool: every status, from real page evidence (local shop)', () => {
  let shop, challengeShop, deadUrl, dir; const shops = [];
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-check-cli-'));
    shop = await startCodShop({ delayMs: 10, mode: 'asure' }); challengeShop = await startCodShop({ delayMs: 10, mode: 'asure,challenge' }); shops.push(shop, challengeShop);
    const dead = await startCodShop({}); deadUrl = dead.url; await dead.close();                       // an address nobody listens on
    const put = (n, cookies) => fs.writeFileSync(path.join(dir, n), JSON.stringify({ username: n, storageState: { cookies, origins: [] } }));
    put('good.json', [ck({ value: shop.sessionFor('t@t.test') })]); put('invalid.json', [ck({ value: 'not-a-real-session' })]);
    put('expired.json', [ck({ expires: Date.now() / 1000 - 3600 })]);
    put('mixed.json', [ck({ name: 'old', expires: Date.now() / 1000 - 3600, value: 'x' }), ck({ value: 'rejected-by-site' })]);   // some cookies expired AND the site no longer recognises it
    put('challenge.json', [ck({ value: challengeShop.sessionFor('c@t.test') })]); put('nocookies.json', []);
  }, 60000);
  afterAll(async () => { for (const s of shops) await s.close(); });
  const check = async (file, target = shop.url) => { const r = run(['scripts/check-session.mjs', target, file], { SESSIONS_DIR: dir }); const code = await r.exited; return { code, out: r.out, status: (r.out.match(/STATUS: (\w+)/) || [])[1] }; };

  it('lists files, or says plainly that there are none', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-empty-')); const r = run(['scripts/check-session.mjs', shop.url], { SESSIONS_DIR: empty }); expect(await r.exited).toBe(1); expect(r.out).toMatch(/No session files found/); expect(r.out).toMatch(/save-session\.mjs/);
    const l = run(['scripts/check-session.mjs', shop.url], { SESSIONS_DIR: dir }); expect(await l.exited).toBe(0); expect(l.out).toMatch(/good\.json.*modified/); expect(l.out).toMatch(/never checked/);
  }, 60000);
  it.each([['good.json', 'SIGNED_IN', 0], ['invalid.json', 'SIGN_IN_REQUIRED', 1], ['expired.json', 'SESSION_EXPIRED', 1], ['mixed.json', 'SESSION_EXPIRED', 1], ['nocookies.json', 'SESSION_INVALID', 1], ['missing.json', 'NOT_VERIFIED', 1]])('%s -> %s', async (file, status, code) => {
    const r = await check(file); expect(r.status, r.out).toBe(status); expect(r.code).toBe(code); expect(r.out).not.toContain('SECRET-COOKIE-VALUE'); expect(r.out).not.toContain('rejected-by-site');
    if (file !== 'missing.json') expect(readChecks(dir)[file]).toMatchObject({ status });                                 // the check is remembered for the dashboard
  }, 90000);
  it('a Cloudflare challenge page is CLOUDFLARE_BLOCKED and an unreachable site is NOT_VERIFIED', async () => {
    const c = await check('challenge.json', challengeShop.url); expect(c.status, c.out).toBe('CLOUDFLARE_BLOCKED'); expect(c.out).toMatch(/never bypassed/); expect(c.code).toBe(1);
    const u = await check('good.json', deadUrl); expect(u.status, u.out).toBe('NOT_VERIFIED'); expect(u.code).toBe(1);
  }, 90000);
});

describe.skipIf(!browserInstalled())('manual sign-in: the tool only watches, and saves only a confirmed session (local shop, real browsers)', () => {
  let tshop, cshop, browser, dir; const shops = [];
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-flow-'));
    tshop = await startCodShop({ delayMs: 10, mode: 'asure,turnstile', accounts: { 'me@t.test': 'pw-me' } }); cshop = await startCodShop({ delayMs: 10, mode: 'asure,challenge', accounts: { 'me@t.test': 'pw-me' } }); shops.push(tshop, cshop);
    browser = await chromium.launch();
  }, 60000);
  afterAll(async () => { await browser?.close(); for (const s of shops) await s.close(); });
  const humanSignsIn = async (page, base) => { await page.goto(`${base}/login`); await page.fill('input[name=email]', 'me@t.test'); await page.fill('input[name=password]', 'pw-me'); await page.click('button[type=submit], input[type=submit]'); await page.waitForURL(`${base}/`); };

  it('root-cause evidence: a Playwright-launched browser announces itself as automated (navigator.webdriver is true)', async () => {
    const p = await (await browser.newContext()).newPage(); await p.goto(tshop.url); expect(await p.evaluate(() => navigator.webdriver)).toBe(true); await p.context().close();
  });

  it('shows the security-check state, never refreshes or clicks while you work, then notices the sign-in and saves ONLY after the orders page confirms it', async () => {
    const context = await browser.newContext(); const page = await context.newPage(); await page.goto(`${tshop.url}/login`);
    const events = []; const hitsBefore = tshop.log.loginPageHits;
    const watching = waitForManualSignIn({ page, pollMs: 300, persistAfterMs: 1500, onEvent: (e) => events.push(e) });
    await sleep(3500);
    expect(events.filter((e) => e.type === 'state').map((e) => e.state)).toContain('security-check');
    expect(events.some((e) => e.type === 'challenge-persisting')).toBe(true);                       // the long-running challenge is reported, once
    expect(tshop.log.loginPageHits).toBe(hitsBefore); expect(tshop.log.logins).toEqual([]);          // the sign-in page was not reloaded and nothing was submitted by the tool
    // the HUMAN completes the challenge (the page stops showing it), signs in and the page moves on
    tshop.modes.delete('turnstile'); await humanSignsIn(page, tshop.url);
    const w = await watching; expect(w.reason).toBe('candidate'); expect(events.map((e) => e.state)).toContain('looks-signed-in');
    const out = path.join(dir, 'session-1.json'); expect(fs.existsSync(out)).toBe(false);          // nothing saved yet
    const res = await confirmAndSave({ context, url: tshop.url, out });
    expect(res).toMatchObject({ saved: true, status: 'SIGNED_IN', path: out }); expect(res.evidence.join(' ')).toMatch(/orders page .* opened without a sign-in prompt/);
    const saved = JSON.parse(fs.readFileSync(out, 'utf8')); const sid = saved.storageState.cookies.find((c) => c.name === 'sid').value;
    expect(JSON.stringify(res)).not.toContain(sid);                                                  // the result object never carries cookie values
    expect(readChecks(dir)['session-1.json']).toMatchObject({ status: 'SIGNED_IN' });
    const chk = run(['scripts/check-session.mjs', tshop.url, 'session-1.json'], { SESSIONS_DIR: dir }); expect(await chk.exited).toBe(0); expect(chk.out).toMatch(/STATUS: SIGNED_IN/); expect(chk.out).not.toContain(sid);
    await context.close();
  }, 120000);

  it('a session that is NOT signed in is never saved (not signed in, and a Cloudflare challenge page)', async () => {
    const c1 = await browser.newContext(); await (await c1.newPage()).goto(tshop.url);
    const out1 = path.join(dir, 'nope-1.json'); const r1 = await confirmAndSave({ context: c1, url: tshop.url, out: out1 });
    expect(r1).toMatchObject({ saved: false, status: 'SIGN_IN_REQUIRED' }); expect(fs.existsSync(out1)).toBe(false); await c1.close();
    const c2 = await browser.newContext(); const p2 = await c2.newPage(); await humanSignsIn(p2, cshop.url);                  // cookies exist, but the orders page is a Cloudflare challenge
    const out2 = path.join(dir, 'nope-2.json'); const r2 = await confirmAndSave({ context: c2, url: cshop.url, out: out2 });
    expect(r2).toMatchObject({ saved: false, status: 'CLOUDFLARE_BLOCKED' }); expect(r2.reason).toMatch(/never bypassed/); expect(fs.existsSync(out2)).toBe(false); await c2.close();
  }, 120000);

  it.each([['asure,turnstileFailed', 'failed', 'Verification failed', /FAILED/], ['asure,turnstileExpired', 'expired', 'Challenge expired', /EXPIRED/], ['asure,turnstile', 'widget-not-loaded', 'Verification widget not loaded', /did NOT LOAD/]])('Cloudflare widget on the sign-in page (%s): reported as "%s" with safe diagnostics, once; the page is never refreshed or touched', async (mode, state, label, msgRe) => {
    const sh = await startCodShop({ delayMs: 10, mode }); shops.push(sh); const ctx = await browser.newContext(); const page = await ctx.newPage(); await ctx.addCookies([{ name: 'sid', value: 'SECRETVALUE123', url: sh.url }]);
    await page.goto(`${sh.url}/login`); const hitsBefore = sh.log.loginPageHits; const events = [];
    await waitForManualSignIn({ page, pollMs: 250, timeoutMs: 4500, widgetGraceMs: 1000, onEvent: (e) => events.push(e) });
    const cf = events.filter((e) => e.type === 'cloudflare-state'); expect(cf, JSON.stringify(events.map((e) => e.state || e.type))).toHaveLength(1);        // reported once, not on every poll
    expect(cf[0]).toMatchObject({ state, label }); expect(cf[0].message).toMatch(msgRe); expect(cf[0].message).toMatch(/authorized staging access/); expect(cf[0].diagnostics.screenshot).toMatch(/^data:image\/jpeg;base64,/);
    expect(JSON.stringify({ ...cf[0], diagnostics: { ...cf[0].diagnostics, screenshot: '' } })).not.toContain('SECRETVALUE123'); expect(cf[0].diagnostics.cookies).toMatchObject({ count: 1, cf_clearance: false });
    expect(sh.log.loginPageHits).toBe(hitsBefore); expect(sh.log.logins).toEqual([]); await ctx.close();                      // not refreshed, nothing submitted
  }, 60000);

  it('waiting stops on request and on timeout', async () => {
    const context = await browser.newContext(); const page = await context.newPage(); await page.goto(tshop.url);
    let stop = false; setTimeout(() => { stop = true; }, 700);
    expect((await waitForManualSignIn({ page, pollMs: 200, shouldStop: () => stop })).reason).toBe('stopped');
    expect((await waitForManualSignIn({ page, pollMs: 200, timeoutMs: 600 })).reason).toBe('timeout'); await context.close();
  }, 30000);
});

describe.skipIf(!browserInstalled() || !chromeExe)('save-session --attach end to end: a NORMAL Chrome you control, a fresh profile, the tool only reads (local shop)', () => {
  let shop, cshop; const shops = []; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-attach-'));
  beforeAll(async () => { shop = await startCodShop({ delayMs: 10, mode: 'asure', accounts: { 'me@t.test': 'pw-me' } }); cshop = await startCodShop({ delayMs: 10, mode: 'asure,challenge', accounts: { 'me@t.test': 'pw-me' } }); shops.push(shop, cshop); }, 60000);
  afterAll(async () => { for (const s of shops) await s.close(); });
  const attachHuman = async (child, base) => {   // the test acts as the person in the browser window the tool opened
    const port = (await child.waitFor(/debugging port (\d+)/, 90000))[1];
    const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); const ctx = b.contexts()[0]; let page = ctx.pages()[0]; for (let i = 0; i < 40 && !page; i++) { await sleep(250); page = ctx.pages()[0]; }
    return { b, page, webdriver: await page.evaluate(() => navigator.webdriver), human: async () => { await page.goto(`${base}/login`); await page.fill('input[name=email]', 'me@t.test'); await page.fill('input[name=password]', 'pw-me'); await page.click('button[type=submit], input[type=submit]'); await page.waitForURL(`${base}/`); } };
  };

  it('the person signs in; the tool notices, confirms on the real orders page, saves, prints the exact path, and the saved session checks out as SIGNED_IN', async () => {
    const out = 'attach-1.json'; const hitsBefore = shop.log.loginPageHits || 0;
    const child = run(['scripts/save-session.mjs', shop.url, out, '--attach', '--timeout=3'], { SESSIONS_DIR: dir }, { keepOpen: true });
    const h = await attachHuman(child, shop.url);
    expect(h.webdriver).toBe(false);                                                                        // a normal browser: no automation flag (this is what the site sees)
    await h.human(); await child.waitFor(/Saved: .*attach-1\.json/, 90000); expect(await child.exited).toBe(0);
    const file = path.join(dir, out); expect(fs.existsSync(file)).toBe(true); expect(child.out).toContain(file);              // exact saved path is printed
    expect(shop.log.loginPageHits - hitsBefore).toBe(1);                                                    // the tool never reloaded or retried the sign-in page: only the person opened it, once
    const sid = JSON.parse(fs.readFileSync(file, 'utf8')).storageState.cookies.find((c) => c.name === 'sid').value; expect(child.out).not.toContain(sid);
    const chk = run(['scripts/check-session.mjs', shop.url, out], { SESSIONS_DIR: dir }); expect(await chk.exited).toBe(0); expect(chk.out).toMatch(/STATUS: SIGNED_IN/);
    await h.b.close().catch(() => {});
  }, 240000);

  it('when the site keeps showing a Cloudflare challenge: NOT saved, the browser stays open, the tool says it is never bypassed and points to authorized access; q quits without saving', async () => {
    const out = 'attach-2.json';
    const child = run(['scripts/save-session.mjs', cshop.url, out, '--attach', '--timeout=3'], { SESSIONS_DIR: dir }, { keepOpen: true });
    const h = await attachHuman(child, cshop.url); await h.human();
    await child.waitFor(/NOT saved\. Status: CLOUDFLARE_BLOCKED/, 90000); expect(child.out).toMatch(/never bypassed/); expect(child.out).toMatch(/AUTHORIZED-STAGING-ACCESS|authorized staging access/);
    expect(h.page.isClosed()).toBe(false); expect(fs.existsSync(path.join(dir, out))).toBe(false);          // the browser is still open for you to retry by hand
    child.child.stdin.write('q\n'); expect(await child.exited).toBe(1); expect(child.out).toMatch(/Nothing was saved/); expect(fs.existsSync(path.join(dir, out))).toBe(false);
    await h.b.close().catch(() => {});
  }, 240000);
});
