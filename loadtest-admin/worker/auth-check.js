// Decides from the REAL page state whether a browser context is signed in. Used by the pre-run session check, the COD journey and the CLI tools.
// It only looks (one page load of the orders page): it never types, clicks, submits a code, or tries to get past a sign-in, OTP, CAPTCHA or Cloudflare screen.
// Evidence on https://pp.asuremart.com when signed out: /account/orders redirects to /account/sign-in?next=..., the page asks for an e-mailed code, and the header shows a "Sign in" link.
const SIGNIN_PATH = /\/(account\/)?(sign-?in|log-?in)(\/|$|\?)/i;
const INTERSTITIAL = /just a moment|checking your browser before|attention required|enable javascript and cookies to continue/i;   // a full-page Cloudflare challenge, not the site's own sign-in page
const SECURITY_MESSAGE = /complete the security check|security check failed|verify you are human/i;                                      // shown on the sign-in page by the site's Turnstile

/** The names shown to people: SIGNED_IN | SESSION_EXPIRED | SIGN_IN_REQUIRED (the site asks for sign-in) | SESSION_INVALID (the FILE is unusable: not a session, no cookies, or for another website) | CLOUDFLARE_BLOCKED | NOT_VERIFIED (could not be proven either way).
 *  A file existing never makes a session SIGNED_IN: only the real orders page decides. */
export function authStatus(live, { expiredCookies = 0, fileState = 'ok' } = {}) {
  if (live && live.state === 'valid') return 'SIGNED_IN';
  if (live && live.state === 'bot-protection') return 'CLOUDFLARE_BLOCKED';
  if (fileState === 'expired' || (live && live.state === 'not-signed-in' && expiredCookies > 0)) return 'SESSION_EXPIRED';
  if (['invalid', 'empty', 'wrong-site'].includes(fileState)) return 'SESSION_INVALID';
  if (live && live.state === 'not-signed-in') return 'SIGN_IN_REQUIRED';
  return 'NOT_VERIFIED';
}

/** state: valid | not-signed-in | bot-protection | unverified. Only `valid` may be used to start authenticated actions. */
export async function checkSignedIn(page, { targetUrl, ordersPath = '/account/orders', timeoutMs = 30000 } = {}) {
  const evidence = []; const url = new URL(ordersPath, targetUrl).toString();
  let resp = null;
  try { resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }); }
  catch (e) { return { state: 'unverified', reason: `The orders page could not be opened (${String(e.message).split('\n')[0].slice(0, 120)}), so sign-in could not be confirmed.`, evidence, finalPath: null }; }
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(600);
  const info = await page.evaluate(() => {
    const vis = (e) => !!e && e.offsetParent !== null;
    const head = document.querySelector('header') || document.body, main = document.querySelector('main') || document.body;
    const mainText = (main.innerText || '').replace(/\s+/g, ' ').trim();
    const heads = [...head.querySelectorAll('a,button')].filter(vis);
    const label = (e) => (e.innerText || e.getAttribute('aria-label') || '').trim();
    const signInLink = heads.some((e) => /^(sign ?in|log ?in)$/i.test(label(e)));
    const signedInHeader = heads.some((e) => /^(sign ?out|log ?out|my account|profile)$/i.test(label(e)) || (/\/account(\/|$)/.test(e.getAttribute('href') || '') && !/sign-?in|log-?in/i.test(e.getAttribute('href') || '')));
    const form = [...main.querySelectorAll('input')].filter(vis).some((i) => ['email', 'password'].includes(i.type) || /one-time-code/.test(i.autocomplete || ''));
    return { path: location.pathname, title: document.title, mainText: mainText.slice(0, 600), signInLink, signedInHeader, form };
  }).catch(() => null);
  const finalPath = info ? info.path : null;
  if (!info) return { state: 'unverified', reason: 'The page could not be read, so sign-in could not be confirmed.', evidence, finalPath };
  const mitigated = resp && String(resp.headers()['cf-mitigated'] || '').toLowerCase() === 'challenge';
  if (mitigated || INTERSTITIAL.test(`${info.title} ${info.mainText}`)) {
    return { state: 'bot-protection', reason: 'Cloudflare answered with a security challenge page instead of the site. It is never bypassed. Complete the check yourself in a normal browser; if automated runs are still challenged, AsureMart must allow this test machine (authorized staging access).', evidence, finalPath };
  }
  if (SIGNIN_PATH.test(info.path) || info.form || /sign in to (see|view|continue|access)/i.test(info.mainText)) {
    const sec = SECURITY_MESSAGE.test(info.mainText) ? ' The sign-in page is also asking for Cloudflare\'s security check, which you have to complete yourself.' : '';
    return { state: 'not-signed-in', reason: `The site sent the browser to its sign-in page (${info.path}). The saved session has expired, was never signed in, or was rejected. Sign in again yourself and save a new session; sign-in is never automated.${sec}`, evidence, finalPath };
  }
  if (resp && resp.status() >= 500) return { state: 'unverified', reason: `The site answered HTTP ${resp.status()}, so sign-in could not be confirmed.`, evidence, finalPath };
  const ordersContent = /\border(s)?\b/i.test(info.mainText);
  if (ordersContent && !info.signInLink) {
    evidence.push(`the orders page (${info.path}) opened without a sign-in prompt`); if (info.signedInHeader) evidence.push('the header shows an account / sign-out control'); evidence.push('the header has no "Sign in" link');
    return { state: 'valid', reason: 'Signed in: the orders page opened without any sign-in prompt.', evidence, finalPath };
  }
  if (info.signInLink) return { state: 'unverified', reason: 'The orders page did not redirect, but the header still offers "Sign in", so a signed-in state could not be proven.', evidence, finalPath };
  return { state: 'unverified', reason: 'The orders page opened but did not look like a signed-in orders page, so sign-in could not be proven.', evidence, finalPath };
}
