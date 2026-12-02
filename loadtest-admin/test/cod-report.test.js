// COD outcome wording, the approved-host guard and the report text. Pure logic: no browser, no website, no orders.
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../server/config.js';
import { validateRequest } from '../server/validate.js';
import { recommendations } from '../server/report.js';
import { codOutcome, codAdvice } from '../lib/cod-summary.js';
import { authStatus } from '../worker/auth-check.js';
import { analyzeStorageState } from '../server/sessions.js';

const env = (o = {}) => ({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: 'pp.asuremart.com', ORDER_ALLOWED_HOSTS: 'pp.asuremart.com', DB_FILE: ':memory:', ...o });
const cod = (o = {}) => ({ journey: 'cod', scenario: 'low', targetUrl: 'https://pp.asuremart.com', users: 1, mode: 'headless', rampUpMinutes: 0, durationMinutes: 0.5, timeoutSeconds: 30, authorized: true, recording: 'off',
  accounts: [{ username: 'session-1', sessionFile: 'session-1.json', storageState: { cookies: [{ name: 's', value: 'v', domain: 'pp.asuremart.com', path: '/' }], origins: [] } }], cod: { navLabel: 'Electrical', stagingApproved: true }, ...o });

describe('approved host for COD orders', () => {
  it('ORDER_ALLOWED_HOSTS is read from the environment; an approved host is accepted, others and an empty list are rejected', () => {
    expect(loadConfig(env()).orderHosts).toEqual(['pp.asuremart.com']);
    expect(validateRequest(cod(), loadConfig(env())).ok).toBe(true);
    const other = validateRequest(cod({ targetUrl: 'https://other.example.com' }), loadConfig(env({ ALLOWED_TARGET_HOSTS: 'pp.asuremart.com,other.example.com' })));
    expect(other.ok).toBe(false); expect(other.errors.join(' ')).toMatch(/Order placement is not enabled for host "other\.example\.com"/);
    const empty = validateRequest(cod(), loadConfig(env({ ORDER_ALLOWED_HOSTS: '' }))); expect(empty.ok).toBe(false); expect(empty.errors.join(' ')).toMatch(/Order placement is not enabled/);
    const notTarget = validateRequest(cod({ targetUrl: 'https://not-approved.example' }), loadConfig(env())); expect(notTarget.ok).toBe(false);            // not even an approved target
    expect(validateRequest(cod({ targetUrl: 'https://pp.asuremart.com.evil.example' }), loadConfig(env())).ok).toBe(false);                            // look-alike host
  });
  it('a readiness-only check (no account) never needs, and never uses, the order host', () => {
    expect(validateRequest(cod({ accounts: [] }), loadConfig(env({ ORDER_ALLOWED_HOSTS: '' }))).ok).toBe(true);
  });
  it('a saved-session name can only be a bare .json file name (never a path)', () => {
    for (const bad of ['../x.json', 'a/b.json', 'x.txt', '.hidden']) expect(validateRequest(cod({ accounts: [{ username: 's', sessionFile: bad, storageState: cod().accounts[0].storageState }] }), loadConfig(env())).ok, bad).toBe(false);
  });
});

describe('session statuses', () => {
  it('the four names, and a file that merely exists is never SIGNED_IN', () => {
    expect(authStatus({ state: 'valid' })).toBe('SIGNED_IN');
    expect(authStatus({ state: 'not-signed-in' }, { expiredCookies: 3 })).toBe('SESSION_EXPIRED');
    expect(authStatus({ state: 'not-signed-in' })).toBe('SIGN_IN_REQUIRED');
    for (const fileState of ['invalid', 'empty', 'wrong-site']) expect(authStatus({ state: 'unverified' }, { fileState })).toBe('SESSION_INVALID');
    expect(authStatus({ state: 'unverified' }, { fileState: 'ok' })).toBe('NOT_VERIFIED');
  });
  it('a session is checked against the approved website and its expiry', () => {
    const now = Date.now(), c = (domain, expires) => ({ name: 'n', value: 'v', domain, path: '/', expires });
    expect(analyzeStorageState({ cookies: [c('pp.asuremart.com', now / 1000 + 7200)] }, 'pp.asuremart.com').state).toBe('ok');
    expect(analyzeStorageState({ cookies: [c('pp.asuremart.com', now / 1000 + 7200)] }, 'pp.asuremart.com').expiresAt).toBeTruthy();
    expect(analyzeStorageState({ cookies: [c('pp.asuremart.com', now / 1000 - 60)] }, 'pp.asuremart.com').state).toBe('expired');
    expect(analyzeStorageState({ cookies: [c('other.example.com', -1)] }, 'pp.asuremart.com').state).toBe('wrong-site');
    expect(analyzeStorageState({ cookies: [] }, 'pp.asuremart.com').state).toBe('empty');
    expect(analyzeStorageState({ nope: 1 }, 'pp.asuremart.com').state).toBe('invalid');
  });
});

const step = (id, status, extra = {}) => ({ id, status, label: id, ...extra });
const full = (over = {}) => ({ verdict: 'PASS', mode: 'full', orderStatus: 'Cancelled', order: { id: 'ORD-1' }, product: { limitInr: 10000 }, cartSummary: { items: 2, totalInr: 3671, limitInr: 10000 },
  steps: ['login', 'discovery', 'eligibility', 'details', 'add_to_cart', 'cod_available', 'place_order', 'verify_order', 'cancel_order', 'verify_cancel'].map((id) => step(id, 'PASS')), ...over });
const withStep = (m, id, status, extra) => ({ ...m, steps: m.steps.map((s) => (s.id === id ? { ...s, status, ...extra } : s)) });

describe('COD outcome wording (never PASS unless everything is verified)', () => {
  it('PASS only when every area is verified (or genuinely not required), with the order and its cancellation', () => {
    const o = codOutcome(full()); expect(o.overall).toBe('PASS'); expect(o.areas.map((a) => a.status)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'NOT_REQUIRED', 'PASS', 'PASS', 'PASS']);   // no human check was shown: NOT_REQUIRED expect(o.message).toMatch(/ORD-1.*Cancelled/);
    expect(o.areas.map((a) => a.id)).toEqual(['session', 'discovery', 'eligibility', 'cart', 'payment', 'verification', 'button', 'order', 'cancel']);   // reported separately
    expect(o.areas.find((a) => a.id === 'cart').detail).toMatch(/₹3671 for 2 item\(s\)/);
  });
  it('readiness-only is BLOCKED: no order, session not reached, never PASS', () => {
    const m = { verdict: 'BLOCKED', mode: 'readiness', blockedReason: 'No approved staging test account was provided.', order: null, product: { limitInr: 10000 },
      steps: [step('discovery', 'PASS'), step('eligibility', 'PASS'), step('details', 'PASS'), ...['add_to_cart', 'cod_available', 'place_order', 'verify_order', 'cancel_order', 'verify_cancel'].map((id) => step(id, 'SKIPPED'))] };
    const o = codOutcome(m); expect(o.overall).toBe('BLOCKED'); expect(o.message).toMatch(/no order was placed/i); expect(o.message).toMatch(/No approved staging test account/);
    expect(o.areas.find((a) => a.id === 'discovery').status).toBe('PASS'); expect(o.areas.find((a) => a.id === 'session').status).toBe('NOT_REACHED');
    expect(o.areas.find((a) => a.id === 'order').status).toBe('NOT_REACHED'); expect(o.areas.find((a) => a.id === 'cancel').status).toBe('NOT_REACHED');
    expect(codAdvice(o)[0].text).toMatch(/BLOCKED/); expect(codAdvice(o).map((x) => x.text).join(' ')).not.toMatch(/No problems/); expect(codAdvice(o).map((x) => x.text).join(' ')).toMatch(/saved sign-in session/);
  });
  it('a cart total at or above the limit, or an unreadable total, is a BLOCKED cart; the order is not reached', () => {
    for (const [total, why] of [[10000, /not below ₹10000/], [10500, /not below ₹10000/], [null, /could not be read/]]) {
      const m = withStep(withStep(full({ verdict: 'BLOCKED', order: null, orderStatus: null, blockedReason: 'blocked', cartSummary: { items: 2, totalInr: total, limitInr: 10000 } }), 'place_order', 'BLOCKED'), 'verify_order', 'SKIPPED');
      m.steps = m.steps.map((s) => (['cancel_order', 'verify_cancel'].includes(s.id) ? { ...s, status: 'SKIPPED' } : s));
      const o = codOutcome(m); expect(o.overall, String(total)).toBe('BLOCKED'); expect(o.areas.find((a) => a.id === 'cart')).toMatchObject({ status: 'BLOCKED' }); expect(o.areas.find((a) => a.id === 'cart').detail).toMatch(why);
    }
    expect(codOutcome(full({ cartSummary: { items: 1, totalInr: 9999, limitInr: 10000 } })).areas.find((a) => a.id === 'cart').status).toBe('PASS');   // 9,999 is allowed
  });
  it('FAILED and PARTIAL are distinct and never PASS; an order whose cancellation is not verified carries a warning', () => {
    expect(codOutcome(withStep(full({ verdict: 'FAIL' }), 'place_order', 'FAIL', { error: 'HTTP 500' })).overall).toBe('FAILED');
    const partial = codOutcome(withStep(full({ verdict: 'UNVERIFIED', orderStatus: 'Placed' }), 'verify_cancel', 'UNVERIFIED', { error: 'status unreadable' }));
    expect(partial.overall).toBe('PARTIAL'); expect(partial.message).toMatch(/did not finish|could not be verified/); expect(partial.orderMayBeActive).toBe(true); expect(partial.message).toMatch(/ORD-1.*may still be ACTIVE/);
    expect(codAdvice(partial).some((x) => x.level === 'high' && /may still be active/.test(x.text))).toBe(true);
    // a PASS verdict that lacks the evidence is downgraded, not trusted
    expect(codOutcome(full({ orderStatus: 'Placed' })).overall).not.toBe('PASS'); expect(codOutcome(full({ order: null })).overall).not.toBe('PASS'); expect(codOutcome(full({ cartSummary: undefined })).overall).not.toBe('PASS');
  });
});

describe('the report never says "No problems" for a run that did not pass', () => {
  const run = (evidence) => ({ snapshot: { counts: {}, http: null, series: [] }, evidence });
  it('a BLOCKED COD run gets a BLOCKED message, not "No problems"', () => {
    const blocked = { verdict: 'BLOCKED', mode: 'readiness', blockedReason: 'No session.', journey: 'cod', steps: [step('discovery', 'PASS')], product: { limitInr: 10000 } };
    const r = recommendations(run([blocked]), { result: 'BLOCKED' }); expect(r[0].text).toMatch(/^This run was BLOCKED\. No order was placed/); expect(r.map((x) => x.text).join(' ')).not.toMatch(/No problems/);
  });
  it('any other non-PASS result is not called clean; only a real PASS with nothing to report says so', () => {
    expect(recommendations(run([]), { result: 'FAIL' })[0].text).toMatch(/did not pass \(result: FAIL\)/);
    expect(recommendations(run([]), { result: 'INCONCLUSIVE' })[0].text).not.toMatch(/No problems/);
    expect(recommendations(run([]), { result: 'PASS' })[0].text).toMatch(/No problems were found/);
  });
  it('a verified COD PASS says so', () => {
    const r = recommendations(run([{ ...full(), journey: 'cod' }]), { result: 'PASS' }); expect(r[0].text).toMatch(/All required checks completed successfully/); expect(r.map((x) => x.text).join(' ')).not.toMatch(/No problems/);
  });
});

describe('maximum runtime and the tester wait (Visible windows)', () => {
  it('a run that waits for a person to tick the human check is not killed after ~3 minutes; invisible runs keep the old limit', async () => {
    const { createApp } = await import('../server/app.js');
    const made = createApp(loadConfig(env({ CLOUDFLARE_MANUAL_MINUTES: '5' })));
    try {
      const base = { t0: 1000, plannedMs: 36000, timeoutMs: 30000 };                       // the 2026-12-02 run: ramp 6 s + duration 30 s, page timeout 30 s
      const headless = made.orch.deadlineFor({ ...base, mode: 'headless' }), headed = made.orch.deadlineFor({ ...base, mode: 'headed' });
      expect(headless - 1000).toBe(36000 + 30000 + 120000);                                // unchanged: ~186 s (that is where the real run was cut off)
      expect(headed - 1000).toBeGreaterThan(36000 + 30000 + 120000 + 5 * 60000);          // Visible mode allows at least the full 5-minute tester wait on top
      expect(headed - headless).toBe(2 * 5 * 60000);
    } finally { await made.orch.shutdown(); }
  });
});

import { classifyWidgetText } from '../lib/human-check.js';
describe('human verification: status wording (read from the widget, never clicked)', () => {
  it('classifies what the widget says', () => {
    expect(classifyWidgetText('Verify you are human')).toBe('waiting'); expect(classifyWidgetText('Verifying...')).toBe('verifying'); expect(classifyWidgetText('Just a moment')).toBe('verifying');
    expect(classifyWidgetText('Success!')).toBe('verified'); expect(classifyWidgetText('Verification failed. Try again.')).toBe('failed'); expect(classifyWidgetText('Error: unable to verify')).toBe('failed');
    expect(classifyWidgetText('')).toBe('unknown'); expect(classifyWidgetText('something else')).toBe('unknown');
  });
  const base = () => ({ verdict: 'BLOCKED', mode: 'full', order: null, orderStatus: null, product: { limitInr: 10000 }, cartSummary: { items: 1, totalInr: 1471, limitInr: 10000 },
    steps: [...['login', 'discovery', 'eligibility', 'details', 'add_to_cart', 'cod_available'].map((id) => step(id, 'PASS')), step('place_order', 'BLOCKED', { reason: 'Human verification required: not completed' }), ...['verify_order', 'cancel_order', 'verify_cancel'].map((id) => step(id, 'SKIPPED'))],
    checkout: { payment: { status: 'PASS' }, verification: { status: 'BLOCKED', state: 'waiting' }, button: { status: 'BLOCKED', detail: 'disabled after 300 s' } } });
  it('a check that was not completed is reported as "BLOCKED – Human verification required"; payment and cart stay PASS; order and cancellation are NOT REACHED', () => {
    const o = codOutcome({ ...base(), blockedReason: 'Human verification required: the check was not completed within 300 seconds.' });
    expect(o.overall).toBe('BLOCKED'); expect(o.message).toMatch(/^BLOCKED – Human verification required: no order was placed\./); expect(o.humanVerificationRequired).toBe(true);
    const a = Object.fromEntries(o.areas.map((x) => [x.id, x.status])); expect(a).toMatchObject({ session: 'PASS', discovery: 'PASS', cart: 'PASS', payment: 'PASS', verification: 'BLOCKED', button: 'BLOCKED', order: 'BLOCKED', cancel: 'NOT_REACHED' });
    expect(codAdvice(o).map((x) => x.text).join(' ')).toMatch(/Visible windows.*tick the box yourself/); expect(codAdvice(o).map((x) => x.text).join(' ')).not.toMatch(/No problems/);
  });
  it('a failed Cloudflare check is named as failed (not just "not completed"), still BLOCKED, still no order', () => {
    const m = base(); m.checkout.verification = { status: 'FAILED', state: 'failed' }; const o = codOutcome(m);
    expect(o.overall).toBe('BLOCKED'); expect(o.message).toMatch(/Cloudflare check reported that verification failed/); expect(o.areas.find((x) => x.id === 'verification').status).toBe('FAILED');
  });
  it('payment not confirmed or the button not clickable can never reach PASS, even if every step says PASS', () => {
    const ok = { verdict: 'PASS', mode: 'full', orderStatus: 'Cancelled', order: { id: 'ORD-7' }, product: { limitInr: 10000 }, cartSummary: { items: 1, totalInr: 1471, limitInr: 10000 },
      steps: ['login', 'discovery', 'eligibility', 'details', 'add_to_cart', 'cod_available', 'place_order', 'verify_order', 'cancel_order', 'verify_cancel'].map((id) => step(id, 'PASS')),
      checkout: { payment: { status: 'PASS' }, verification: { status: 'PASS' }, button: { status: 'PASS' } } };
    expect(codOutcome(ok).overall).toBe('PASS'); expect(codOutcome(ok).areas.find((x) => x.id === 'verification').status).toBe('PASS');
    expect(codOutcome({ ...ok, checkout: { ...ok.checkout, button: { status: 'BLOCKED' } } }).overall).not.toBe('PASS');
    expect(codOutcome({ ...ok, checkout: { ...ok.checkout, payment: { status: 'UNVERIFIED' } } }).overall).not.toBe('PASS');
    expect(codOutcome({ ...ok, checkout: { ...ok.checkout, verification: { status: 'BLOCKED' } } }).overall).not.toBe('PASS');
  });
});
