// One simulated user = one REAL browser session (isolated Playwright context + tab) driving the real site UI.
// Every number emitted here is measured from the live browser; nothing is simulated or assumed.

const LOGIN_LINK = /log\s?in|sign\s?in|my account|account/i;
const DEFAULT_USER_SEL = 'input[type="email"], input[name*="email" i], input[name*="user" i], input[id*="email" i], input[id*="user" i], input[type="text"]';
const DEFAULT_PASS_SEL = 'input[type="password"]';
const DEFAULT_SUBMIT_SEL = 'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Login"), button:has-text("Sign in")';
const DEFAULT_SUCCESS_SEL = 'a:has-text("Log out"), a:has-text("Logout"), a:has-text("Sign out"), button:has-text("Log out"), button:has-text("Sign out"), [href*="logout" i]';
const DEFAULT_FAILURE_SEL = '[role="alert"], .alert-danger, .error, .error-message, .invalid-feedback';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const visible = async (loc) => { try { return await loc.first().isVisible(); } catch { return false; } };

function scrub(msg, spec) {
  let s = String(msg || '').split('\n')[0].slice(0, 240);
  for (const secret of [spec.password, spec.username]) if (secret) s = s.split(secret).join('***');
  return s;
}

function categorize(err) {
  const m = String(err && err.message || err);
  if (/crash|Target closed|has been closed|disconnected/i.test(m)) return 'browser_crash';
  if (/Timeout|timed out/i.test(m)) return 'timeout';
  if (/net::|ERR_|NS_ERROR|getaddrinfo|ECONN/i.test(m)) return 'navigation_failure';
  return 'other';
}


/** Navigate to the login page, submit this user's credentials and verify REAL authentication.
 *  Shared by the login journey and the optional authenticated shopping journey. */
export async function performLogin(page, spec, cfg, setStep = () => {}) {
  if (cfg.loginMode === 'otp') return performOtpLogin(page, spec, cfg, setStep);
  const bad = (category, message) => ({ ok: false, category, message });
  setStep('open_login');
  const passSel = cfg.passwordSelector || DEFAULT_PASS_SEL;
  if (cfg.loginPath) {
    const lresp = await page.goto(new URL(cfg.loginPath, cfg.targetUrl).toString(), { waitUntil: 'load' });
    const lcf = await cloudflareGate(page, { resp: lresp, cfg: cfg.cloudflare });
    if (!lcf.ok) return { ok: false, category: 'bot_protection', message: lcf.message, cloudflare: lcf };
  } else if (!(await visible(page.locator(passSel)))) {
    const link = page.getByRole('link', { name: LOGIN_LINK }).first();
    const btn = page.getByRole('button', { name: LOGIN_LINK }).first();
    if (await link.count()) await link.click();
    else if (await btn.count()) await btn.click();
    else return bad('navigation_failure', 'Login page/link not found');
    await page.waitForLoadState('load');
  }
  await page.locator(passSel).first().waitFor({ state: 'visible' });

  setStep('login');
  await page.locator(cfg.usernameSelector || DEFAULT_USER_SEL).first().fill(spec.username);
  await page.locator(passSel).first().fill(spec.password);
  const t0 = Date.now();
  const loginResp = page.waitForResponse((r) => r.request().method() === 'POST', { timeout: cfg.timeoutMs }).catch(() => null);
  await page.locator(cfg.submitSelector || DEFAULT_SUBMIT_SEL).first().click();
  const r = await loginResp;
  const loginResponseMs = r ? Date.now() - t0 : null;

  setStep('verify_auth');
  const okSel = cfg.successSelector || DEFAULT_SUCCESS_SEL;
  const badSel = cfg.failureSelector || DEFAULT_FAILURE_SEL;
  const deadline = t0 + cfg.timeoutMs;
  let authenticated = false, errText = '';
  while (Date.now() < deadline) {
    if (await visible(page.locator(okSel)) && !(await visible(page.locator(passSel)))) { authenticated = true; break; }
    if (await visible(page.locator(badSel))) { errText = (await page.locator(badSel).first().innerText().catch(() => '')) || 'Login error shown'; break; }
    await sleep(250);
  }
  const loginTotalMs = Date.now() - t0;
  if (!authenticated) return errText ? bad('auth_failure', errText) : bad('timeout', `Authentication not confirmed within ${cfg.timeoutMs} ms`);
  if (cfg.authenticatedPath) {
    setStep('authenticated_page');
    const ar = await page.goto(new URL(cfg.authenticatedPath, cfg.targetUrl).toString(), { waitUntil: 'load' });
    if (!ar || ar.status() >= 400 || (await visible(page.locator(passSel)))) return bad('auth_failure', 'Authenticated page not accessible after login');
  }
  return { ok: true, loginResponseMs, loginTotalMs };
}

import { cloudflareGate, cfEventPayload } from './cloudflare.js';
const CHALLENGE = 'iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running';
const DEFAULT_OTP_SEL = 'input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="code" i]';

/** Passwordless sign-in: e-mail -> "send code" -> fixed STAGING test code (the account's "password" column) -> verified session.
 *  Requires the staging environment to accept a known test code for designated test accounts. */
export async function performOtpLogin(page, spec, cfg, setStep = () => {}) {
  const bad = (category, message) => ({ ok: false, category, message });
  const blocked = async () => (await visible(page.locator(CHALLENGE)));
  setStep('open_login');
  const oresp = await page.goto(new URL(cfg.loginPath || '/account/sign-in', cfg.targetUrl).toString(), { waitUntil: 'load' });
  const ocf = await cloudflareGate(page, { resp: oresp, cfg: cfg.cloudflare });
  if (!ocf.ok) return bad('bot_protection', ocf.message);
  const emailLoc = page.locator(cfg.usernameSelector || 'input[type="email"]').first();
  await emailLoc.waitFor({ state: 'visible' });
  await emailLoc.fill(spec.username);

  setStep('send_code');
  const t0 = Date.now();
  const sent = page.waitForResponse((r) => r.request().method() === 'POST', { timeout: cfg.timeoutMs }).catch(() => null);
  await page.locator(cfg.submitSelector || 'button[type="submit"]').first().click();
  const loginResponseMs = (await sent) ? Date.now() - t0 : null;
  const otpSel = cfg.otpSelector || DEFAULT_OTP_SEL;
  try { await page.locator(otpSel).first().waitFor({ state: 'visible', timeout: cfg.timeoutMs }); }
  catch { return (await blocked()) ? bad('bot_protection', 'Cloudflare challenge shown (allow-list the load generator or use a Turnstile test key on staging)') : bad('timeout', 'Code entry field did not appear after "send code"'); }

  setStep('enter_code');
  await page.locator(otpSel).first().click();
  await page.keyboard.type(spec.password, { delay: 40 });
  if (cfg.otpSubmitSelector) await page.locator(cfg.otpSubmitSelector).first().click();

  setStep('verify_auth');
  const okSel = cfg.successSelector, badSel = cfg.failureSelector || DEFAULT_FAILURE_SEL;
  const deadline = t0 + cfg.timeoutMs;
  let authenticated = false, errText = '';
  while (Date.now() < deadline) {
    const codeGone = !(await visible(page.locator(otpSel)));
    if (okSel ? await visible(page.locator(okSel)) : codeGone && !/sign-?in/i.test(page.url())) { authenticated = true; break; }
    if (await visible(page.locator(badSel))) { errText = (await page.locator(badSel).first().innerText().catch(() => '')) || 'Sign-in error shown'; break; }
    if (await blocked()) return bad('bot_protection', 'Cloudflare challenge shown during sign-in');
    await sleep(250);
  }
  const loginTotalMs = Date.now() - t0;
  if (!authenticated) return errText ? bad('auth_failure', errText) : bad('timeout', `Sign-in not confirmed within ${cfg.timeoutMs} ms`);
  if (cfg.authenticatedPath) { // a signed-in session must open the protected page without being sent back to sign-in
    setStep('authenticated_page');
    const ar = await page.goto(new URL(cfg.authenticatedPath, cfg.targetUrl).toString(), { waitUntil: 'load' });
    if (!ar || ar.status() >= 400 || (cfg.signedOutSelector && (await visible(page.locator(cfg.signedOutSelector))))) return bad('auth_failure', 'Protected page still shows signed-out state after sign-in');
  }
  return { ok: true, loginResponseMs, loginTotalMs };
}

export { scrub, categorize, sleep, visible };

/**
 * @param {import('playwright').Browser} browser
 * @param {{id:string,username:string,password:string,startOffsetMs:number}} spec
 * @param {object} cfg  targetUrl, loginPath, selectors, timeoutMs, authenticatedPath
 * @param {(e:object)=>void} emit
 * @param {{endAt:number, signal:AbortSignal}} run
 */

// Human-readable section/action shown next to the live video.
const STEP_INFO = {
  open_site: ['Homepage', 'Opening the website'], open_login: ['Login page', 'Opening the login page'], login: ['Login', 'Entering credentials and clicking Login'],
  verify_auth: ['Login', 'Verifying that sign-in worked'], authenticated_page: ['Signed in', 'Opening a page that needs sign-in'], send_code: ['Login', 'Requesting the sign-in code'],
  enter_code: ['Login', 'Entering the test code'], hold: ['Signed in', 'Staying active'],
};

export async function runSession(browser, spec, cfg, emit, run) {
  const ev = (type, data = {}) => emit({ t: Date.now(), sessionId: spec.id, type, ...data });
  let context, page, step = 'launch', failed = false, video = null;
  const track = (p) => run.track && run.track(spec.id, p);
  const setStep = (n) => { step = n; const i = STEP_INFO[n]; if (i) track({ section: i[0], action: i[1] }); };
  const fail = (category, message) => { failed = true; track({ status: 'failed', error: scrub(message, spec) }); ev('failed', { category, step, message: scrub(message, spec) }); };

  try {
    context = await browser.newContext(run.contextOptions ? run.contextOptions(spec) : {});
    page = await context.newPage();
    if (run.register) run.register(spec.id, page, context);
    if (spec.record) video = page.video();
    track({ status: 'running', section: 'Starting', action: 'Browser started', error: null });
    page.setDefaultTimeout(cfg.timeoutMs);
    page.setDefaultNavigationTimeout(cfg.timeoutMs);
    page.on('crash', () => { if (!failed) fail('browser_crash', 'Page crashed'); });
    ev('started');

    // 1. open the target website — real page load time from the browser's Navigation Timing
    setStep('open_site');
    const resp = await page.goto(cfg.targetUrl, { waitUntil: 'load' });
    const cf = await cloudflareGate(page, { resp, cfg: cfg.cloudflare, signal: run.signal, onState: (s) => track({ action: `Cloudflare verification: ${s.label}${s.manualWait ? ' (waiting for the authorized tester)' : ''}` }) });   // waited for, never clicked or retried
    if (cf.state !== 'none') ev('cloudflare', cfEventPayload(cf, spec.id));
    if (!cf.ok) return fail('bot_protection', cf.message);
    const pageLoadMs = await page.evaluate(() => {
      const n = performance.getEntriesByType('navigation')[0];
      return n ? Math.round(n.loadEventEnd - n.startTime) : null;
    });
    if (!resp || resp.status() >= 400) return fail('navigation_failure', `Site returned HTTP ${resp ? resp.status() : 'no response'}`);
    ev('page_loaded', { pageLoadMs, status: resp.status() });

    setStep('login');
    const lr = await performLogin(page, spec, cfg, setStep);
    if (!lr.ok) { if (lr.cloudflare) ev('cloudflare', cfEventPayload(lr.cloudflare, spec.id)); return fail(lr.category, lr.message); }
    ev('login_ok', { loginResponseMs: lr.loginResponseMs, loginTotalMs: lr.loginTotalMs });

    // 5. stay logged in & concurrently active until the test ends; detect freezes/crashes
    setStep('hold');
    while (Date.now() < run.endAt && !run.signal.aborted) {
      await sleep(Math.min(5000, Math.max(100, run.endAt - Date.now())));
      const alive = await Promise.race([page.evaluate(() => 1).then(() => true), sleep(cfg.timeoutMs).then(() => false)]);
      if (!alive) return fail('unresponsive', 'Browser tab stopped responding');
    }
  } catch (err) {
    if (!run.signal.aborted && !failed) fail(categorize(err), err.message);
  } finally {
    if (run.unregister) run.unregister(spec.id);
    try { if (context) await context.close(); } catch { /* browser may already be gone */ }
    if (video && run.recorded) { try { run.recorded(spec.id, await video.path(), { failed }); } catch { /* no video */ } }
    track({ status: failed ? 'failed' : 'finished', action: failed ? 'Stopped after an error' : 'Session finished' });
    ev('closed');
  }
}
