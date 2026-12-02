// The manual sign-in flow used by scripts/save-session.mjs.
// A HUMAN does everything on the site: types the e-mail, completes Cloudflare's security check, requests and types the e-mailed code.
// This code only WATCHES the page (read-only evaluate calls). It never clicks, types, submits, refreshes, navigates the user's tab, retries a challenge,
// or touches tokens/cookies/fingerprints. A session is saved only after the REAL orders page confirms the sign-in.
import fs from 'node:fs';
import path from 'node:path';
import { checkSignedIn, authStatus } from '../../worker/auth-check.js';
import { analyzeStorageState, recordCheck } from '../../server/sessions.js';
import { observe as cfObserve, classify as cfClassify, watchChallenge, collectDiagnostics, cfMessage, CF, CF_LABEL } from '../../worker/cloudflare.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Passive look at the page the user is working in. Returns null while the page is navigating. */
export async function observePage(page) {
  return page.evaluate(() => {
    const vis = (e) => !!e && e.offsetParent !== null;
    const main = document.querySelector('main') || document.body, head = document.querySelector('header') || document.body;
    const text = (main.innerText || '').replace(/\s+/g, ' ').trim();
    const inputs = [...document.querySelectorAll('input')].filter(vis);
    return {
      path: location.pathname, title: document.title,
      interstitial: /just a moment|attention required|checking your browser before/i.test(`${document.title} ${text}`),
      securityMessage: /complete the security check|security check failed|verify you are human/i.test(text),
      turnstile: !!document.querySelector('.cf-turnstile, iframe[src*="challenges.cloudflare.com"]'),
      otpInput: inputs.some((i) => /one-time-code/.test(i.autocomplete || '') || (/code|otp/i.test(`${i.name} ${i.placeholder} ${i.autocomplete}`) && !/search|coupon|promo/i.test(`${i.name} ${i.placeholder}`))),
      emailInput: inputs.some((i) => i.type === 'email'),
      headerSignIn: [...head.querySelectorAll('a,button')].filter(vis).some((e) => /^(sign ?in|log ?in)$/i.test((e.innerText || e.getAttribute('aria-label') || '').trim())),
      onSignInPath: /\/(account\/)?(sign-?in|log-?in)(\/|$)/i.test(location.pathname),
    };
  }).catch(() => null);
}

/** What the user is doing right now, from what the page shows. */
export function classify(o) {
  if (!o) return 'navigating';
  if (o.interstitial) return 'cloudflare-interstitial';
  if (o.otpInput) return 'otp-step';
  if (o.securityMessage) return 'security-check';
  if (o.emailInput || o.onSignInPath) return 'sign-in-form';
  if (!o.headerSignIn) return 'looks-signed-in';
  return 'browsing';
}

/**
 * Watches the user's page until it LOOKS signed in (two polls in a row), the user asks to stop, or the time runs out.
 * Reports state changes through onEvent. Never touches the page.
 */
export async function waitForManualSignIn({ page, timeoutMs = 15 * 60000, pollMs = 2000, onEvent = () => {}, shouldStop = () => false, autoConfirm = true, persistAfterMs = 90000, widgetGraceMs = 7000 }) {
  const t0 = Date.now(); let last = null, signedPolls = 0, challengeSince = null, warned = false, cfLast = null, cfStable = 0, cfReported = new Set(); const watch = watchChallenge(page);   // read-only listeners
  while (Date.now() - t0 < timeoutMs) {
    if (shouldStop()) { watch.stop(); return { reason: 'stopped' }; }
    const o = await observePage(page); const st = classify(o);
    // Cloudflare's own widget: failed / expired / never loaded are reported as separate states (with safe diagnostics, once each). Nothing is clicked, refreshed or retried.
    const cfo = await cfObserve(page); const cfs = cfClassify(cfo, { elapsedMs: Date.now() - t0, watch, widgetGraceMs });
    cfStable = cfs.state === cfLast ? cfStable + 1 : 1; cfLast = cfs.state;
    if ([CF.FAILED, CF.EXPIRED, CF.WIDGET].includes(cfs.state) && cfStable >= 3 && !cfReported.has(cfs.state)) {
      cfReported.add(cfs.state); const diagnostics = await collectDiagnostics(page, watch, cfo, null);
      onEvent({ type: 'cloudflare-state', state: cfs.state, label: CF_LABEL[cfs.state], reason: cfs.reason, message: cfMessage(cfs.state, { manual: true }), diagnostics });
    }
    if (st !== last) { onEvent({ type: 'state', state: st, at: Date.now() }); last = st; }
    if (st === 'security-check' || st === 'cloudflare-interstitial') { challengeSince = challengeSince || Date.now(); if (!warned && Date.now() - challengeSince > persistAfterMs) { warned = true; onEvent({ type: 'challenge-persisting', state: st, afterMs: Date.now() - challengeSince }); } }
    else { challengeSince = null; }
    signedPolls = st === 'looks-signed-in' ? signedPolls + 1 : 0;
    if (autoConfirm && signedPolls >= 2) { watch.stop(); return { reason: 'candidate' }; }
    await sleep(pollMs);
  }
  watch.stop(); return { reason: 'timeout' };
}

const hostOf = (u) => new URL(u).hostname;
/**
 * Captures the session, then proves it on the REAL orders page (one extra tab, one page load). Saves only when the page confirms SIGNED_IN
 * (or force). Returns { saved, status, reason, path, cookies, expiresAt }. Never returns or prints cookie contents.
 */
export async function confirmAndSave({ context, url, out, force = false }) {
  const host = hostOf(url), state = await context.storageState();
  state.cookies = state.cookies.filter((c) => { const d = c.domain.replace(/^\./, '').toLowerCase(); return host === d || host.endsWith('.' + d); });
  state.origins = state.origins.filter((o) => { try { return new URL(o.origin).hostname === host; } catch { return false; } });
  const fc = analyzeStorageState(state, host);
  let live;
  if (fc.state === 'ok') { const tab = await context.newPage(); try { live = await checkSignedIn(tab, { targetUrl: url }); } finally { await tab.close().catch(() => {}); } }
  else live = { state: fc.state === 'expired' ? 'not-signed-in' : 'unverified', reason: fc.reason, evidence: [] };
  // a browser that holds no cookies at all has simply not been signed in yet (a STORED file with no cookies is SESSION_INVALID instead)
  const status = fc.state === 'empty' ? 'SIGN_IN_REQUIRED' : authStatus(live, { expiredCookies: fc.expiredCookies, fileState: fc.state });
  const res = { saved: false, status, reason: live.reason, evidence: live.evidence || [], path: out, cookies: state.cookies.length, expiresAt: fc.expiresAt || null };
  if (status !== 'SIGNED_IN' && !force) return res;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ username: process.env.SESSION_LABEL || path.basename(out, '.json'), savedAt: new Date().toISOString(), storageState: state }, null, 2), { mode: 0o600 });
  recordCheck(path.dirname(out), path.basename(out), { status, state: live.state, reason: live.reason });
  return { ...res, saved: true };
}

/** One line of guidance per state, shown in the terminal. */
export const GUIDE = {
  'sign-in-form': 'Sign-in page is showing. Enter YOUR e-mail yourself and ask for the code (use the existing-account sign-in, do not create an account).',
  'security-check': "Cloudflare's security check is showing. Complete it yourself in the browser window. This tool will NOT refresh, retry or touch it.",
  'cloudflare-interstitial': 'A full-page Cloudflare check is showing. Complete it yourself in the browser window. This tool will NOT refresh, retry or touch it.',
  'otp-step': 'Enter the 6-digit code from YOUR e-mail yourself. This tool never reads e-mail or enters codes.',
  'looks-signed-in': 'The page looks signed in. Verifying on the real orders page...',
};
export const CHALLENGE_PERSISTS = 'The security check has been showing for a while. Keep trying by hand if the site allows it. If it keeps failing, Cloudflare is rejecting this browser: stop, and ask AsureMart support/admin for authorized staging access (see docs/AUTHORIZED-STAGING-ACCESS.md). Nothing here will bypass it.';
