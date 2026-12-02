// Cloudflare verification handling for every runner. It is deliberately PASSIVE:
//   - it only LOOKS at the page (read-only evaluate calls) and WAITS for a legitimate verification to finish by itself, or for the authorized tester to complete it by hand;
//   - it never clicks, refreshes, retries, solves, spoofs, hides automation, or touches tokens, cookies or the browser's fingerprint;
//   - when the verification does not succeed it STOPS and says exactly why, with safe diagnostics (no cookie values, tokens or credentials).
// States: none (no verification) | pending | verified | failed | expired | widget-not-loaded.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const CF = { NONE: 'none', PENDING: 'pending', VERIFIED: 'verified', FAILED: 'failed', EXPIRED: 'expired', WIDGET: 'widget-not-loaded' };
export const CF_LABEL = { none: 'No verification required', pending: 'Verification still pending', verified: 'Verification successful', failed: 'Verification failed', expired: 'Challenge expired', 'widget-not-loaded': 'Verification widget not loaded' };

const FAILED_RE = /verification (has )?failed|verification unsuccessful|unable to verify|could not verify|failed to verify|sorry, you have been blocked|you have been blocked|access denied|error 1020|error code:?\s*(1\d{3}|6\d{5}|11\d{4})|your request was blocked/i;
const EXPIRED_RE = /challenge (has )?expired|verification (has )?expired|\bexpired\b.{0,30}(refresh|try again|check the box)|timed out.{0,30}(refresh|try again)/i;
const PENDING_RE = /just a moment|verifying you are human|checking (if the site connection is secure|your browser)|please (wait|stand by)|verify you are human|performing security verification|complete the security check/i;
const TITLE_RE = /just a moment|attention required|access denied|verification (failed|expired)/i;

/** Where the request for help goes: shown in the terminal, the dashboard and the report. */
export const ACCESS_REQUEST = 'This is never bypassed. Ask AsureMart support/admin for authorized staging access (for example allowing this machine\'s public IP on the staging site) or an approved testing environment. See docs/AUTHORIZED-STAGING-ACCESS.md.';

const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[A-Za-z0-9_\-+/=]{24,}/g, '***').trim().slice(0, 180);
const pathOf = (u) => { try { const x = new URL(u); return `${x.host}${x.pathname}`.slice(0, 90); } catch { return String(u).slice(0, 60); } };

/** Listens (read-only) for failed requests to Cloudflare's challenge hosts and challenge-related console errors. */
export function watchChallenge(page) {
  const failedRequests = [], consoleErrors = [];
  const onFail = (r) => { try { const u = new URL(r.url()); if (/challenges\.cloudflare\.com|\/cdn-cgi\//.test(u.host + u.pathname)) failedRequests.push({ url: `${u.host}${u.pathname.slice(0, 60)}`, error: ((r.failure() && r.failure().errorText) || '').slice(0, 60) }); } catch { /* ignore */ } };
  const onConsole = (m) => { try { if (['error', 'warning'].includes(m.type()) && /turnstile|cloudflare|challenge|cf-/i.test(m.text()) && consoleErrors.length < 6) consoleErrors.push(clean(m.text())); } catch { /* ignore */ } };
  page.on('requestfailed', onFail); page.on('console', onConsole);
  return { failedRequests, consoleErrors, stop() { page.off('requestfailed', onFail); page.off('console', onConsole); } };
}

/** One passive look. Returns null while the page is navigating. */
export async function observe(page) {
  const main = await page.evaluate(() => {
    const body = document.body; if (!body) return null;
    const text = (body.innerText || '').replace(/\s+/g, ' ').trim();
    const box = document.querySelector('.cf-turnstile, [data-sitekey], #cf-turnstile');
    const stage = document.querySelector('#challenge-stage, #challenge-form, #cf-challenge-running');
    const cfFrame = [...document.querySelectorAll('iframe')].find((f) => /challenges\.cloudflare\.com/.test(f.src || ''));
    const token = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
    return { title: document.title || '', text: text.slice(0, 900), textLen: text.length, turnstileBox: !!box, boxHasFrame: !!(box && box.querySelector('iframe')), stage: !!stage, cfFrame: !!cfFrame, tokenFilled: !!(token && token.value), turnstileApi: typeof window.turnstile !== 'undefined' };
  }).catch(() => null);
  if (!main) return null;
  let frameText = '';
  if (main.cfFrame || main.boxHasFrame) {   // the widget's own words ("Verifying...", "Success!", "Verification failed"), read-only
    for (const f of page.frames()) { if (f === page.mainFrame()) continue; try { frameText += ' ' + String(await Promise.race([f.evaluate(() => (document.body && document.body.innerText) || ''), sleep(1200).then(() => '')])).replace(/\s+/g, ' ').slice(0, 200); } catch { /* cross-origin or closed */ } }
  }
  return { ...main, frameText: frameText.trim() };
}

/** Decides the state from one look. elapsedMs lets a widget that never starts be told apart from one that is merely slow. */
export function classify(o, { elapsedMs = 0, watch = null, widgetGraceMs = 7000 } = {}) {
  if (!o) return { state: CF.NONE, reason: '' };
  const words = `${o.title} ${o.text} ${o.frameText}`;
  const challengeLike = TITLE_RE.test(o.title) || o.stage || o.cfFrame || o.turnstileBox || (o.textLen < 700 && (PENDING_RE.test(words) || FAILED_RE.test(words) || EXPIRED_RE.test(words)));
  if (!challengeLike) return { state: CF.NONE, reason: '' };
  if (FAILED_RE.test(words)) return { state: CF.FAILED, reason: 'The page says the verification failed.' };
  if (EXPIRED_RE.test(words)) return { state: CF.EXPIRED, reason: 'The page says the challenge expired before it was completed.' };
  if (o.tokenFilled || /^\s*success/i.test(o.frameText)) return { state: CF.VERIFIED, reason: 'The widget reports success.' };
  const broken = watch && watch.failedRequests.length > 0;
  if (o.turnstileBox && !o.boxHasFrame && !o.cfFrame && (broken || (elapsedMs >= widgetGraceMs && !o.turnstileApi))) {
    return { state: CF.WIDGET, reason: broken ? `The challenge widget never started: ${watch.failedRequests.length} request(s) to Cloudflare's challenge service failed (${watch.failedRequests[0].url}: ${watch.failedRequests[0].error || 'blocked'}).` : 'The page asks for a security check but its widget never appeared (no challenge frame and no Turnstile script after several seconds).' };
  }
  return { state: CF.PENDING, reason: 'The verification is running or waiting to be completed.' };
}

/** Safe diagnostics: what happened, never what secrets were involved. */
export async function collectDiagnostics(page, watch, obs, resp) {
  const d = { at: new Date().toISOString(), page: pathOf(page.url()), title: clean(obs && obs.title), httpStatus: resp ? resp.status() : null };
  try { const h = resp ? resp.headers() : {}; d.cloudflareHeaders = { server: /cloudflare/i.test(h.server || ''), rayId: (h['cf-ray'] || '').slice(0, 24) || null, mitigated: h['cf-mitigated'] || null }; } catch { /* ignore */ }
  d.widget = obs ? { turnstileBox: obs.turnstileBox, challengeFrame: obs.cfFrame || obs.boxHasFrame, tokenPresent: obs.tokenFilled, turnstileScriptLoaded: obs.turnstileApi, challengeStage: obs.stage } : null;   // booleans only: the token itself is never read
  d.pageText = clean(obs && `${obs.text} ${obs.frameText || ''}`);
  d.frames = page.frames().map((f) => pathOf(f.url())).slice(0, 6);
  d.failedChallengeRequests = (watch ? watch.failedRequests : []).slice(0, 6); d.consoleErrors = watch ? watch.consoleErrors : [];
  try { const cks = await page.context().cookies(page.url()); d.cookies = { count: cks.length, cf_clearance: cks.some((c) => c.name === 'cf_clearance'), __cf_bm: cks.some((c) => c.name === '__cf_bm') }; } catch { d.cookies = null; }   // names as yes/no only, never values
  try { d.browser = await page.evaluate(() => ({ userAgent: navigator.userAgent, webdriver: navigator.webdriver })); d.browser.note = d.browser.webdriver ? 'Playwright browsers announce themselves as automated (navigator.webdriver is true). This is not changed or hidden.' : ''; } catch { d.browser = null; }
  try { let q = 50; let buf = await page.screenshot({ type: 'jpeg', quality: q, timeout: 5000 }); if (buf.length > 160000) buf = await page.screenshot({ type: 'jpeg', quality: 30, timeout: 5000 }); if (buf.length <= 220000) d.screenshot = `data:image/jpeg;base64,${buf.toString('base64')}`; } catch { /* page closing */ }
  return d;
}

/** What to tell people, by state. */
export function cfMessage(state, { waitedMs = 0, manual = false } = {}) {
  const s = Math.round(waitedMs / 1000);
  const hand = manual ? '' : ' If an authorized tester can complete the check by hand, run in Visible windows mode so they can do it in the browser; the test waits for them and never touches the check.';
  switch (state) {
    case CF.VERIFIED: return `Cloudflare verification completed successfully (waited ${s} s). The test continued.`;
    case CF.FAILED: return `Cloudflare verification FAILED: the site's security check rejected this test browser, so the journey was stopped.${hand} ${ACCESS_REQUEST}`;
    case CF.EXPIRED: return `The Cloudflare challenge EXPIRED before it was completed, so the journey was stopped.${hand} ${ACCESS_REQUEST}`;
    case CF.WIDGET: return `The Cloudflare verification widget did NOT LOAD, so the journey was stopped. A firewall, network rule, content blocker or a blocked request to Cloudflare's challenge service can cause this; the page was not altered.${hand} ${ACCESS_REQUEST}`;
    case CF.PENDING: return `Cloudflare verification was still PENDING after ${s} s, so the journey was stopped.${hand} ${ACCESS_REQUEST}`;
    default: return '';
  }
}

/**
 * Looks at the page and, when a verification is present, WAITS for it to complete legitimately.
 * - A self-completing check (pending -> the site loads) is simply waited for, up to waitMs.
 * - failed / expired / widget-not-loaded must persist for 3 looks in a row before they count (the page may recover by itself).
 * - With manual = true (visible windows) the authorized tester gets manualMs to complete the check by hand; nothing is clicked or refreshed for them.
 * Returns { state, ok, reason, message, waitedMs, history, diagnostics?, manualWait }. ok is true only for none/verified.
 */
export async function cloudflareGate(page, { resp = null, cfg = {}, onState = () => {}, signal = null } = {}) {
  const waitMs = Number(cfg.waitMs) || 45000, manual = !!cfg.manual, manualMs = Number(cfg.manualMs) || 5 * 60000, pollMs = Number(cfg.pollMs) || 1000;
  const t0 = Date.now(); const watch = watchChallenge(page);
  let sawChallenge = false, last = null, stable = 0, manualPhase = false, deadline = t0 + (manual ? Math.max(waitMs, manualMs) : waitMs), obs = null, cur = { state: CF.NONE, reason: '' }; const history = [];
  const mitigated = resp && (String(resp.headers()['cf-mitigated'] || '').toLowerCase() === 'challenge');
  try {
    for (;;) {
      if (signal && signal.aborted) throw new Error('aborted');
      obs = await observe(page);
      cur = classify(obs, { elapsedMs: Date.now() - t0, watch, widgetGraceMs: Number(cfg.widgetGraceMs) || 7000 });
      if (cur.state === CF.NONE && mitigated && !sawChallenge && Date.now() - t0 < 4000) cur = { state: CF.PENDING, reason: 'Cloudflare answered with a challenge response; waiting for the page.' };
      if (cur.state !== CF.NONE) sawChallenge = true;
      if (cur.state === CF.NONE && sawChallenge) cur = { state: CF.VERIFIED, reason: 'The verification completed and the site loaded.' };
      stable = cur.state === last ? stable + 1 : 1;
      if (cur.state !== last) { history.push({ state: cur.state, at: new Date().toISOString(), reason: cur.reason }); last = cur.state; onState({ ...cur, label: CF_LABEL[cur.state], manualWait: manualPhase }); }
      const waitedMs = Date.now() - t0;
      if (cur.state === CF.NONE) return { state: CF.NONE, ok: true, reason: '', message: '', waitedMs, history, manualWait: false };
      if (cur.state === CF.VERIFIED) return { state: CF.VERIFIED, ok: true, reason: cur.reason, message: cfMessage(CF.VERIFIED, { waitedMs }), waitedMs, history, manualWait: manualPhase };
      const settled = cur.state === CF.PENDING || stable >= 3;      // a failure has to persist for 3 looks before it counts
      if (manual && cur.state === CF.PENDING && !manualPhase && waitedMs > waitMs) { manualPhase = true; onState({ ...cur, label: CF_LABEL[cur.state], manualWait: true, note: 'Waiting for the authorized tester to complete the verification in the visible browser. Nothing is clicked or refreshed.' }); }
      if (cur.state !== CF.PENDING && settled && manual && !manualPhase) { manualPhase = true; deadline = Date.now() + manualMs; onState({ ...cur, label: CF_LABEL[cur.state], manualWait: true, note: 'Waiting for the authorized tester to complete the verification in the visible browser. Nothing is clicked or refreshed.' }); }
      if (cur.state !== CF.PENDING && settled && !manual) break;
      if (Date.now() > deadline) break;
      await sleep(pollMs);
    }
    const waitedMs = Date.now() - t0;
    const diagnostics = await collectDiagnostics(page, watch, obs, resp);
    return { state: cur.state, ok: false, reason: cur.reason, message: cfMessage(cur.state, { waitedMs, manual }), waitedMs, history, diagnostics, manualWait: manualPhase };
  } finally { watch.stop(); }
}

/** Event payload for the dashboard and report (the screenshot only for non-success states). */
export function cfEventPayload(res, sessionId) {
  return { sessionId, state: res.state, label: CF_LABEL[res.state], ok: res.ok, reason: res.reason, message: res.message, waitedMs: res.waitedMs, manualWait: res.manualWait, history: res.history, diagnostics: res.diagnostics || null, at: new Date().toISOString() };
}
