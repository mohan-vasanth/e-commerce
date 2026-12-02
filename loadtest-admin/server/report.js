const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ms = (v) => (v == null ? 'No data' : `${v} ms`);

import { codOutcome, codAdvice } from '../lib/cod-summary.js';
const STATUS_TEXT = (s) => (s === 'UNVERIFIED' ? 'NOT VERIFIED' : s);   // the stored status stays UNVERIFIED; readers see NOT VERIFIED

/** PASS only when the run completed, every session is accounted for, and all thresholds hold. */
const STEP_LABEL = { remove: 'Remove from cart', listing: 'Child category/product list', homepage: 'Homepage load', category: 'Category/listing load', listing: 'Product listing load', product: 'Product detail load', add_to_cart: 'Add-to-cart response', cart: 'Cart load', checkout: 'Checkout load', order: 'Order placement' };
const DEPTH_STEPS = { evidence: ['homepage', 'product', 'add_to_cart', 'remove'], browse: ['homepage', 'product'], cart: ['homepage', 'product', 'add_to_cart', 'cart'], checkout: ['homepage', 'product', 'add_to_cart', 'cart', 'checkout'], order: ['homepage', 'product', 'add_to_cart', 'cart', 'checkout', 'order'] };

function evaluateShopping(run, th0) {
  const th = th0.shopping, c = run.snapshot.counts, s = run.snapshot, depth = run.config.shop?.depth || 'browse';
  const reasons = [];
  if (run.status === 'stopped') reasons.push('Test was stopped before completion');
  if (run.status === 'failed') reasons.push(run.error || 'Test execution failed');
  if (c.workerLost > 0) reasons.push('A worker was lost during the run');
  if (c.usersReported < run.users) reasons.push(`Only ${c.usersReported} of ${run.users} customers produced a journey result`);
  const num = (v, ok) => (v == null ? { status: 'no-data' } : { status: ok(v) ? 'pass' : 'fail' });
  const p95Limit = { homepage: th.pageLoadP95Ms, product: th.pageLoadP95Ms, cart: th.pageLoadP95Ms, add_to_cart: th.addToCartP95Ms, remove: th.addToCartP95Ms, checkout: th.checkoutP95Ms, order: th.orderP95Ms };
  const checks = [{ name: 'Shopping journey success rate', value: s.successPct == null ? null : `${s.successPct}%`, threshold: `>= ${th.journeySuccessPct}%`, ...num(s.successPct, (v) => v >= th.journeySuccessPct) }];
  for (const st of DEPTH_STEPS[depth]) {
    const m = s.steps[st];
    checks.push({ name: `${STEP_LABEL[st]} P95`, value: ms(m?.p95), threshold: `< ${p95Limit[st]} ms`, ...num(m?.p95, (v) => v < p95Limit[st]) });
    if (['add_to_cart', 'remove', 'checkout', 'order'].includes(st)) checks.push({ name: `${STEP_LABEL[st]} success rate`, value: m?.successPct == null ? null : `${m.successPct}%`, threshold: `>= ${th.stepSuccessPct}%`, ...num(m?.successPct, (v) => v >= th.stepSuccessPct) });
  }
  checks.push({ name: 'Browser crashes', value: c.crashes, threshold: `<= ${th0.maxCrashes}`, status: c.crashes <= th0.maxCrashes ? 'pass' : 'fail' });
  checks.push({ name: 'Timeouts', value: c.timeouts, threshold: `<= ${th0.maxTimeouts}`, status: c.timeouts <= th0.maxTimeouts ? 'pass' : 'fail' });
  const missing = checks.filter((k) => k.status === 'no-data').map((k) => k.name);
  if (missing.length) reasons.push(`Missing validation data: ${missing.join(', ')}`);
  let result = reasons.length ? 'INCONCLUSIVE' : checks.every((k) => k.status === 'pass') ? 'PASS' : 'FAIL';
  if (checks.some((k) => k.status === 'fail') && result === 'INCONCLUSIVE' && run.status === 'completed') result = 'FAIL';
  return { result, checks, reasons };
}

/** COD order + cancellation: PASS only when EVERY user placed a COD order (found in My Orders) AND cancelled it (status Cancelled verified).
 *  FAIL beats everything; UNVERIFIED -> INCONCLUSIVE; BLOCKED (no account, no eligible product, COD unavailable) is reported as BLOCKED, never PASS. */
function evaluateCod(run, th0) {
  const s = run.snapshot, c = s.counts, n = run.users || 0, cod = s.cod, reasons = [], th = th0.shopping;
  const v = cod ? cod.verdicts : { PASS: 0, FAIL: 0, UNVERIFIED: 0, BLOCKED: 0 };
  const cc = cod ? cod.counts : { ordersOk: 0, ordersFailed: 0, cancelOk: 0, cancelFailed: 0, eligibilityFailures: 0 };
  if (run.status === 'stopped') reasons.push('Test was stopped before completion');
  if (run.status === 'failed') reasons.push(run.error || 'Test execution failed');
  if (c.workerLost > 0) reasons.push('A worker was lost during the run');
  if (c.usersReported < n) reasons.push(`Only ${c.usersReported} of ${n} users produced a result`);
  if (run.config.cod && run.config.cod.mode === 'readiness') reasons.push('READINESS CHECK ONLY: no approved staging test account was provided, so no cart, checkout or order action was performed.');
  for (const e of (s.errorSummary || []).filter((x) => x.category === 'blocked')) reasons.push(`BLOCKED: ${e.message}`);
  const p95 = (o, lim) => (o && o.p95 != null ? { status: o.p95 < lim ? 'pass' : 'fail' } : { status: 'no-data' });
  const checks = [
    { name: 'Every user: COD order placed and found in My Orders', value: `${cc.ordersOk}/${n} verified, ${cc.ordersFailed} failed`, threshold: 'every user', status: cc.ordersFailed ? 'fail' : cc.ordersOk === n && n > 0 ? 'pass' : 'no-data' },
    { name: 'Every user: order cancelled and status "Cancelled" verified', value: `${cc.cancelOk}/${n} verified, ${cc.cancelFailed} failed`, threshold: 'every user', status: cc.cancelFailed ? 'fail' : cc.cancelOk === n && n > 0 ? 'pass' : 'no-data' },
    { name: 'Product price strictly below ₹10,000 verified', value: `${cc.eligibilityFailures} user(s) without an eligible product`, threshold: '0', status: cc.eligibilityFailures ? 'no-data' : 'pass' },
    { name: 'Order creation response time P95', value: ms(cod && cod.orderCreate.p95), threshold: `< ${th.orderP95Ms} ms`, ...p95(cod && cod.orderCreate, th.orderP95Ms) },
    { name: 'Cancellation response time P95', value: ms(cod && cod.cancel.p95), threshold: `< ${th.orderP95Ms} ms`, ...p95(cod && cod.cancel, th.orderP95Ms) },
    { name: 'Browser crashes', value: c.crashes, threshold: `<= ${th0.maxCrashes}`, status: c.crashes <= th0.maxCrashes ? 'pass' : 'fail' },
    { name: 'Timeouts', value: c.timeouts, threshold: `<= ${th0.maxTimeouts}`, status: c.timeouts <= th0.maxTimeouts ? 'pass' : 'fail' },
  ];
  let result;
  if (v.FAIL || cc.ordersFailed || cc.cancelFailed || checks.some((k) => k.status === 'fail')) result = 'FAIL';
  else if (v.UNVERIFIED) { result = 'INCONCLUSIVE'; reasons.push(`${v.UNVERIFIED} user journey(s) could not be fully verified, so they are not reported as passed`); }
  else if (v.BLOCKED) result = 'BLOCKED';
  else if (n > 0 && v.PASS === n && !reasons.length) result = 'PASS';
  else result = 'INCONCLUSIVE';
  return { result, checks, reasons };
}

export function evaluate(run, th) {
  const ev = evaluateBase(run, th), t = run.snapshot.threshold;
  // a Cloudflare verification that did not succeed stops the journeys: reported as BLOCKED (never PASS, never a generic failure) with the exact reason
  const cfBad = (run.cloudflare || []).filter((c) => !c.ok);
  if (cfBad.length) { ev.reasons.unshift(`BLOCKED by Cloudflare verification (${cfBad[0].label}): ${cfBad[0].message}`); if (!(run.snapshot.counts.successful > 0)) ev.result = 'BLOCKED'; }
  if (run.config && run.config.journey === 'evidence') {
    const e = run.snapshot.evidence, n = run.users || 0;
    for (const [k, label] of [['add', 'Add to cart verified (API + cart)'], ['remove', 'Remove from cart verified (API + cart)']]) {
      const m = e ? e.counts[k] : { PASS: 0, FAILED: 0, UNVERIFIED: 0, SKIPPED: 0 };
      const status = m.FAILED ? 'fail' : (m.UNVERIFIED || m.SKIPPED || m.PASS < n) ? 'no-data' : 'pass';
      ev.checks.push({ name: label, value: `${m.PASS}/${n} verified, ${m.FAILED} failed, ${m.UNVERIFIED} not verified, ${m.SKIPPED} skipped`, threshold: 'every user verified', status });
    }
    const bad = ev.checks.filter((c) => /verified \(API/.test(c.name));
    if (bad.some((c) => c.status === 'fail')) { ev.result = 'FAIL'; }
    else if (bad.some((c) => c.status === 'no-data') && ev.result === 'PASS') { ev.result = 'INCONCLUSIVE'; ev.reasons.push('Some add/remove steps could not be verified, so they are not reported as passed'); }
    if (run.snapshot.counts.unverified) ev.reasons.push(`${run.snapshot.counts.unverified} user journey(s) could not be fully verified`);
  }
  // Requests the browsers made to the site under test: a high error rate is a failure even when every page "loaded".
  const h = run.snapshot.http && run.snapshot.http.target;
  if (h && h.requests > 0 && h.errorRate != null && th.httpErrorPct != null) {
    const bad = h.errorRate > th.httpErrorPct;
    ev.checks.push({ name: 'HTTP request error rate', value: `${h.errorRate}%`, threshold: `<= ${th.httpErrorPct}%`, status: bad ? 'fail' : 'pass' });
    if (bad && ev.result === 'PASS') ev.result = 'FAIL';
  }
  if (t && t.hit) { // a crossed limit IS the measured answer; users that never launched must not make the run inconclusive
    ev.reasons = ev.reasons.filter((r) => !/produced a (journey|login) result|Missing validation data|stopped before completion/.test(r));
    ev.result = 'FAIL'; ev.reasons.unshift(t.summary);
  }
  return ev;
}

function evaluateBase(run, th) {
  if (run.config && run.config.journey === 'cod') return evaluateCod(run, th);
  if (run.config && (run.config.journey === 'shopping' || run.config.journey === 'evidence')) return evaluateShopping(run, th);
  const c = run.snapshot.counts, s = run.snapshot;
  const reasons = [];
  if (run.status === 'stopped') reasons.push('Test was stopped before completion');
  if (run.status === 'failed') reasons.push(run.error || 'Test execution failed');
  if (c.workerLost > 0) reasons.push('A worker was lost during the run');
  if (c.attempts < run.users) reasons.push(`Only ${c.attempts} of ${run.users} sessions produced a login result`);
  if (!s.login.n && !c.failed) reasons.push('No login results were recorded');
  const num = (v, lim, cmp) => (v == null ? { status: 'no-data' } : { status: cmp(v, lim) ? 'pass' : 'fail' });
  const checks = [
    { name: 'Login success rate', value: s.successPct == null ? null : `${s.successPct}%`, threshold: `>= ${th.loginSuccessPct}%`, ...num(s.successPct, th.loginSuccessPct, (v, l) => v >= l) },
    { name: 'Login time P95', value: ms(s.login.p95), threshold: `< ${th.loginP95Ms} ms`, ...num(s.login.p95, th.loginP95Ms, (v, l) => v < l) },
    { name: 'Login time P99', value: ms(s.login.p99), threshold: `< ${th.loginP99Ms} ms`, ...num(s.login.p99, th.loginP99Ms, (v, l) => v < l) },
    { name: 'Page load time P95', value: ms(s.pageLoad.p95), threshold: `< ${th.pageLoadP95Ms} ms`, ...num(s.pageLoad.p95, th.pageLoadP95Ms, (v, l) => v < l) },
    { name: 'Browser crashes', value: c.crashes, threshold: `<= ${th.maxCrashes}`, status: c.crashes <= th.maxCrashes ? 'pass' : 'fail' },
    { name: 'Timeouts', value: c.timeouts, threshold: `<= ${th.maxTimeouts}`, status: c.timeouts <= th.maxTimeouts ? 'pass' : 'fail' },
    { name: 'Unresponsive tabs', value: c.unresponsive, threshold: '0', status: c.unresponsive === 0 ? 'pass' : 'fail' },
  ];
  const missing = checks.filter((k) => k.status === 'no-data').map((k) => k.name);
  if (missing.length) reasons.push(`Missing validation data: ${missing.join(', ')}`);
  let result;
  if (reasons.length) result = 'INCONCLUSIVE';
  else result = checks.every((k) => k.status === 'pass') ? 'PASS' : 'FAIL';
  // A failed threshold is a real FAIL even if the run was also incomplete
  if (checks.some((k) => k.status === 'fail') && result === 'INCONCLUSIVE' && run.status === 'completed') result = 'FAIL';
  return { result, checks, reasons };
}

const STEP_SECTION = { homepage: 'Homepage', category: 'Category', listing: 'Product list', product: 'Product page', add_to_cart: 'Product page', cart: 'Cart', checkout: 'Checkout', order: 'Order' };
/** One row per website section: journey steps (browser-measured) next to the HTTP requests made while users were in that section. */
export function sectionResults(run) {
  const rows = new Map();
  const row = (name) => { if (!rows.has(name)) rows.set(name, { section: name, steps: 0, stepsOk: 0, stepsFailed: 0, avgStepMs: null, p95StepMs: null, requests: 0, requestErrors: 0, requestErrorRate: null, avgRequestMs: null, p95RequestMs: null }); return rows.get(name); };
  for (const [step, v] of Object.entries(run.snapshot.steps || {})) {
    const r = row(STEP_SECTION[step] || step);
    r.stepsOk += v.ok; r.stepsFailed += v.fail; r.steps += v.ok + v.fail;
    if (v.avg != null) { r.avgStepMs = r.avgStepMs == null ? v.avg : Math.round((r.avgStepMs + v.avg) / 2); r.p95StepMs = Math.max(r.p95StepMs || 0, v.p95 || 0) || null; }
  }
  for (const h of (run.snapshot.http && run.snapshot.http.sections) || []) {
    const name = ['Starting', 'Other', ''].includes(h.section) ? 'Other' : h.section;
    const r = row(name); r.requests += h.requests; r.requestErrors += h.errors; r.avgRequestMs = h.avg; r.p95RequestMs = h.p95;
    r.requestErrorRate = r.requests ? Math.round((r.requestErrors / r.requests) * 1000) / 10 : null;
  }
  return [...rows.values()];
}

/** Plain-language, actionable advice derived from the measured results. */
export function recommendations(run, ev) {
  const out = [], c = run.snapshot.counts, h = run.snapshot.http && run.snapshot.http.target;
  if (h && h.errorRate != null && h.errorRate > 5) out.push({ level: 'high', text: `${h.errorRate}% of the requests the browsers made to your site failed (${h.status['4xx']} client errors, ${h.status['5xx']} server errors, ${h.status.failed} connection failures). Check your server logs for those time windows.` });
  if (h && h.p95 != null && h.p95 > 2000) out.push({ level: 'medium', text: `Slow responses: 5% of requests took longer than ${h.p95} ms. Look at slow API calls, database queries and uncached assets.` });
  if (c.crashes) out.push({ level: 'high', text: `${c.crashes} browser crash(es): the test machine may be overloaded. Use fewer users per machine or add worker machines before trusting these results.` });
  if (c.timeouts) out.push({ level: 'high', text: `${c.timeouts} page(s) timed out. Your site did not answer in time under this load.` });
  if (c.authFailures) out.push({ level: 'medium', text: 'Some sign-ins failed. Check the test accounts, any account lockout or rate-limit rules, and the sign-in code.' });
  if (c.botProtection) out.push({ level: 'high', text: 'Bot protection (Cloudflare) blocked some sessions. Ask your team to allow the load-test machine, or test against a staging setup without the challenge. This tool does not bypass it.' });
  const maxCpu = Math.max(0, ...run.snapshot.series.map((p) => p.cpuPct || 0));
  if (maxCpu > 85) out.push({ level: 'medium', text: `The test machine's CPU reached ${maxCpu}%, which can make your site look slower than it is. Add worker machines or use fewer users per machine.` });
  // COD runs: say exactly what happened (PASS / BLOCKED / FAILED / PARTIAL); this comes first
  for (const m of (run.evidence || []).filter((x) => x.journey === 'cod')) out.unshift(...codAdvice(codOutcome(m)));
  // "No problems" is only ever said for a run that actually passed
  if (!out.length) out.push(ev && ev.result && ev.result !== 'PASS' ? { level: 'medium', text: `This run did not pass (result: ${ev.result}). See the reasons above and the checks below; this is not a clean bill of health.` } : { level: 'info', text: 'No problems were found in this run. To learn the real limit, run a Threshold test next.' });
  return out;
}

export function findings(run) {
  const c = run.snapshot.counts, s = run.snapshot, out = [];
  const nd = s.navigationDiagnostics;
  if (nd && nd.failed) { const k = nd.kinds || {}; out.push(`Navigation failures observed by the browsers: ${Object.entries(k).map(([a, b]) => `${b} x ${a.replace(/_/g, ' ')}`).join(', ')}. ${nd.siteSide} showed up on the site/network side and ${nd.generatorSide} on the browser/test-machine side; see "Page response times and failures" for the evidence. This does not by itself prove the root cause.`); }
  const maxCpu = Math.max(0, ...run.snapshot.series.map((p) => p.cpuPct || 0));
  if (maxCpu > 85) out.push(`Load generator CPU peaked at ${maxCpu}%: results may under-report the site's capacity. Add browser workers (distributed mode) or reduce sessions per worker.`);
  if (c.crashes) out.push(`${c.crashes} browser crash/disconnect event(s): reduce sessions per worker or add workers; check worker memory.`);
  if (c.timeouts) out.push(`${c.timeouts} timeout(s): the site (or login backend) did not respond within the configured timeout under this load.`);
  if (c.authFailures) out.push(`${c.authFailures} authentication failure(s): verify test accounts, account lockout / rate-limiting / CAPTCHA settings on staging, and the success/failure selectors.`);
  if (c.navFailures) out.push(`${c.navFailures} navigation failure(s): site returned errors (4xx/5xx), could not be reached, or the login page/link was not found.`);
  if (s.counts.botProtection) out.push(`${s.counts.botProtection} request(s) were stopped by bot protection (Cloudflare challenge/Turnstile): allow-list the load-generator IPs or use Turnstile test keys on staging; these results do not measure site capacity.`);
  if (c.unresponsive) out.push(`${c.unresponsive} tab(s) became unresponsive after login: the page may freeze under load (heavy client-side work or stalled requests).`);
  const pts = run.snapshot.series.filter((p) => p.avgLoginMs != null);
  if (pts.length >= 6) {
    const third = Math.floor(pts.length / 3);
    const a = pts.slice(0, third).reduce((x, p) => x + p.avgLoginMs, 0) / third;
    const b = pts.slice(-third).reduce((x, p) => x + p.avgLoginMs, 0) / third;
    if (b > a * 1.5) out.push(`${run.config && run.config.journey !== 'login' ? 'Journey' : 'Login'} time degraded as concurrency increased (early avg ${Math.round(a)} ms -> late avg ${Math.round(b)} ms): ${run.config && run.config.journey === 'shopping' ? 'check page rendering, backend/API latency, CDN/WAF throttling and database load.' : 'look at auth service, DB connections and session store.'}`);
  }
  if (run.config && run.config.journey !== 'login') {
    const st = run.snapshot.steps || {}, worst = Object.entries(st).filter(([, v]) => v.p95 != null).sort((a, b) => b[1].p95 - a[1].p95)[0];
    if (worst) out.push(`Slowest step by P95: ${STEP_LABEL[worst[0]] || worst[0]} (${worst[1].p95} ms).`);
    if (c.functional) out.push(`${c.functional} functional failure(s) (missing products, empty cart, wrong cart total, selector mismatch): verify the configured selectors against the real page, and check stock/pricing data on staging.`);
    for (const k of ['add_to_cart', 'checkout', 'order']) if (st[k] && st[k].fail) out.push(`${st[k].fail} failed ${STEP_LABEL[k]} step(s): inspect the error table for causes (timeouts, stock exhaustion, payment sandbox limits).`);
  }
  if (!out.length) out.push('No bottlenecks identified by the automated rules for this run.');
  return out;
}

const SHOT_LABEL = { 'product-details': 'Product details', 'cart-after-add': 'Add to cart (cart contents)', 'cart-after-remove': 'After Remove', 'final-cart': 'Final cart state', homepage: 'Homepage', 'navigation-electrical': 'Electrical navigation', 'parent-category': 'Parent category', 'child-category': 'Child category' };
function evidenceHtml(run) {
  const embed = run.evidenceEmbed || {}; let n = 0;
  const img = (sid, sh) => { const k = `${sid}/${sh.file}`; if (!embed[k]) return `<div class="ph">${esc(SHOT_LABEL[sh.name] || sh.name)}: <code>evidence/${esc(k)}</code> (in the evidence download)</div>`; n++;
    return `<figure><input type="checkbox" id="z${n}" class="zoom"><label for="z${n}"><img src="${embed[k]}" alt="${esc(SHOT_LABEL[sh.name] || sh.name)}"></label><figcaption>${esc(SHOT_LABEL[sh.name] || sh.name)} <small>${esc(sh.at)}</small></figcaption></figure>`; };
  const byName = (m, ...names) => names.map((nm) => m.screenshots.find((x) => x.name === nm && !x.skipped)).filter(Boolean);
  const stepRow = (m, id) => { const s = m.steps.find((x) => x.id === id); if (!s) return ''; const a = s.api;
    return `<tr><td>${esc(s.label)}</td><td class="${esc(s.status)}">${esc(STATUS_TEXT(s.status))}</td><td>${a ? `${esc(a.method)} ${esc(a.url)} &rarr; HTTP ${a.status}` : '-'}</td><td>${a ? esc(a.ms) + ' ms' : '-'}</td><td>${esc(s.at)}</td><td>${(s.checks || []).map((c) => `${esc(c.name)}: <b class="${esc(c.status)}">${esc(STATUS_TEXT(c.status))}</b>${c.detail ? ' (' + esc(c.detail) + ')' : ''}`).join('<br>') || esc(s.error || s.details || '')}</td></tr>`; };
  return `<h2>Shopping Journey Evidence</h2><p><small>One independent record per virtual user. A screenshot never decides PASS: each step is verified from the backend response and the real cart state. Click an image to enlarge.</small></p>
<style>figure{display:inline-block;margin:4px;vertical-align:top;max-width:240px}figure img{max-width:230px;border:1px solid #d0d7de;cursor:zoom-in}.zoom{display:none}.zoom:checked + label img{position:fixed;inset:2%;max-width:96%;max-height:96%;margin:auto;z-index:9;background:#fff;cursor:zoom-out;box-shadow:0 0 0 100vmax rgba(0,0,0,.6)}.PASS{color:#1a7f37}.FAILED{color:#cf222e}.UNVERIFIED{color:#9a6700}.SKIPPED{color:#6e7781}.INFO{color:#6e7781}.ph{border:1px dashed #d0d7de;padding:6px;margin:4px;font-size:.8rem}</style>
${run.evidence.map((m) => `<h3>User ${esc(m.sessionId)} &middot; <span class="${esc(m.verdict)}">${esc(STATUS_TEXT(m.verdict))}</span> &middot; ${esc(m.product ? m.product.name : '(no product reached)')}</h3>
<div>${byName(m, 'product-details', 'cart-after-add', 'cart-after-remove', 'final-cart').map((sh) => img(m.sessionId, sh)).join('')}</div>
<details><summary>Other screenshots (${m.screenshots.length} total)</summary>${m.screenshots.filter((x) => !['product-details', 'cart-after-add', 'cart-after-remove', 'final-cart'].includes(x.name) && !x.skipped).map((sh) => img(m.sessionId, sh)).join('')}</details>
<table><tr><th>Step</th><th>Result</th><th>API endpoint</th><th>API time</th><th>Timestamp</th><th>Verification</th></tr>${['login', 'homepage', 'navigation', 'parent_category', 'child_category', 'product', 'add_to_cart', 'remove'].map((id) => stepRow(m, id)).join('')}</table>
${m.cleanup && m.cleanup.status !== 'PASS' ? `<p class="${esc(m.cleanup.status)}">Cleanup ${esc(m.cleanup.status)}: ${esc(m.cleanup.note)}</p>` : ''}`).join('')}`;
}

const COD_SHOT = { 'product-details': 'Product details', 'cart-added': 'Product added to cart', 'cod-checkout': 'COD selected at checkout', 'order-placed': 'COD order placed', 'my-orders': 'My Orders showing the order', 'order-cancelled': 'Cancelled order status' };
/** Cloudflare verification: each state reported separately, with safe diagnostics (never cookie values, tokens or credentials). */
function cloudflareHtml(run) {
  const list = run.cloudflare || []; if (!list.length) return '';
  const row = (c) => `<tr><td>${esc(c.sessionId)}</td><td class="${c.ok ? 'PASS' : 'FAIL'}"><b>${esc(c.label)}</b></td><td>${esc(c.at)}</td><td>${esc(Math.round((c.waitedMs || 0) / 1000))} s${c.manualWait ? ' (waited for the authorized tester)' : ''}</td><td>${esc(c.ok ? c.reason : c.message)}</td></tr>`;
  const diag = list.filter((c) => c.diagnostics).map((c) => `<details><summary>Diagnostics for ${esc(c.sessionId)}: ${esc(c.label)}</summary><pre>${esc(JSON.stringify({ ...c.diagnostics, screenshot: undefined }, null, 2))}</pre>${c.diagnostics.screenshot ? `<img src="${c.diagnostics.screenshot}" alt="Screenshot of the verification page" style="max-width:100%;border:1px solid #d0d7de">` : ''}</details>`).join('');
  return `<h2>Cloudflare verification</h2><p><small>The test waits for a legitimate verification and never clicks, refreshes, retries, solves or bypasses it. When it does not succeed the journey stops. Diagnostics never contain cookie values, tokens or credentials.</small></p>
<table><tr><th>User</th><th>State</th><th>Time</th><th>Waited</th><th>What happened</th></tr>${list.map(row).join('')}</table>${diag}`;
}

const codBanner = (m) => { const o = codOutcome(m); return `<p class="${o.overall === 'PASS' ? 'PASS' : o.overall === 'PARTIAL' ? 'UNVERIFIED' : 'BLOCKED'}"><b>${esc(o.overall)}:</b> ${esc(o.message)}</p><table><tr><th>Area</th><th>Status</th><th>Detail</th></tr>${o.areas.map((a) => `<tr><td>${esc(a.label)}</td><td class="${a.status === 'PASS' ? 'PASS' : a.status === 'NOT_REACHED' || a.status === 'NOT_REQUIRED' ? '' : a.status === 'UNVERIFIED' ? 'UNVERIFIED' : 'BLOCKED'}"><b>${esc(a.status === 'UNVERIFIED' ? 'NOT VERIFIED' : a.status.replace('_', ' '))}</b></td><td>${esc(a.detail)}</td></tr>`).join('')}</table>${m.cartSummary ? `<p><small>Cart at checkout: ${m.cartSummary.items != null ? esc(m.cartSummary.items) + ' item(s), ' : ''}total ${m.cartSummary.totalInr != null ? '&#8377;' + esc(m.cartSummary.totalInr) : 'not readable'} (limit: strictly below &#8377;${esc(m.cartSummary.limitInr)}).</small></p>` : ''}${m.session || m.host ? `<p><small>Website: ${esc(m.host || '-')}${m.session ? ' &middot; saved session: ' + esc(m.session.file || 'uploaded session') + (m.session.expiresAt ? ' (expires ' + esc(m.session.expiresAt) + ')' : '') : ''}</small></p>` : ''}`; };
function codHtml(run) {
  const embed = run.evidenceEmbed || {}; let n = 0;
  const list = run.evidence.filter((m) => m.journey === 'cod'), cs = run.snapshot.cod;
  const img = (m, sh) => { const k = `${m.sessionId}/${sh.file}`; const cap = `${esc(COD_SHOT[sh.name] || sh.name)} &middot; run ${esc(sh.runId)} &middot; user ${esc(sh.userId)} &middot; ${esc(sh.at)}${sh.productId ? ' &middot; product ' + esc(sh.productId) : ''}${sh.orderId ? ' &middot; order ' + esc(sh.orderId) : ''}`;
    if (!embed[k]) return `<div class="ph">${cap}<br><code>test-results/run-${esc(run.id)}/user-${esc(m.sessionId)}/${esc(sh.file)}</code> (in the evidence download)</div>`; n++;
    return `<figure><input type="checkbox" id="c${n}" class="zoom"><label for="c${n}"><img src="${embed[k]}" alt="${esc(COD_SHOT[sh.name] || sh.name)}"></label><figcaption>${cap}</figcaption></figure>`; };
  const stepRow = (s) => { const a = s.api; return `<tr><td>${esc(s.label)}</td><td class="${esc(s.status)}">${esc(STATUS_TEXT(s.status))}</td><td>${a ? `${esc(a.method)} ${esc(a.url)}` : '-'}</td><td>${a ? a.status : '-'}</td><td>${a ? esc(a.ms) + ' ms' : '-'}</td><td>${esc(s.at)}</td>
    <td>${(s.checks || []).map((c) => `${esc(c.name)}: <b class="${esc(c.status)}">${esc(c.status)}</b>${c.detail ? ' (' + esc(c.detail) + ')' : ''}`).join('<br>') || esc(s.error || s.reason || s.details || '')}</td></tr>`; };
  return `<h2>COD Order &amp; Cancellation Evidence</h2><p><small>Orders are placed ONLY with Cash on Delivery, ONLY for products displayed below ₹10,000, with approved staging test accounts, and each user cancels only the order it created. A screenshot never decides pass or fail.</small></p>
${cs ? `<table><tr><th>COD orders verified</th><td>${cs.counts.ordersOk}</td><th>COD orders failed</th><td>${cs.counts.ordersFailed}</td></tr><tr><th>Cancellations verified</th><td>${cs.counts.cancelOk}</td><th>Cancellations failed</th><td>${cs.counts.cancelFailed}</td></tr>
<tr><th>Product eligibility failures</th><td>${cs.counts.eligibilityFailures}</td><th>Order creation time (avg / P95)</th><td>${ms(cs.orderCreate.avg)} / ${ms(cs.orderCreate.p95)}</td></tr><tr><th>Cancellation time (avg / P95)</th><td>${ms(cs.cancel.avg)} / ${ms(cs.cancel.p95)}</td><th>Journey time (avg)</th><td>${ms(cs.journey.avg)}</td></tr></table>` : ''}
<style>figure{display:inline-block;margin:4px;vertical-align:top;max-width:250px}figure img{max-width:240px;border:1px solid #d0d7de;cursor:zoom-in}.zoom{display:none}.zoom:checked + label img{position:fixed;inset:2%;max-width:96%;max-height:96%;margin:auto;z-index:9;background:#fff;cursor:zoom-out;box-shadow:0 0 0 100vmax rgba(0,0,0,.6)}.PASS{color:#1a7f37}.FAIL{color:#cf222e}.UNVERIFIED{color:#9a6700}.BLOCKED{color:#8250df}.SKIPPED{color:#6e7781}.INFO{color:#6e7781}.ph{border:1px dashed #d0d7de;padding:6px;margin:4px;font-size:.78rem}figcaption{font-size:.7rem;color:#57606a}</style>
${list.map((m) => `<h3>User ${esc(m.sessionId)} &middot; <span class="${esc(m.verdict)}">${esc(STATUS_TEXT(m.verdict))}</span> &middot; ${esc(m.mode)} mode &middot; account ${esc(m.account)}</h3>
${codBanner(m)}<table><tr><th>Product</th><td>${m.product ? esc(m.product.name) : '-'}</td><th>Product ID</th><td>${m.product ? esc(m.product.id) : '-'}</td></tr>
<tr><th>Displayed price</th><td>${m.product ? '&#8377;' + esc(m.product.priceInr) + ' (limit: below &#8377;' + esc(m.product.limitInr) + ')' : '-'}</td><th>Payment method</th><td>${esc(m.paymentMethod || '-')}</td></tr>
<tr><th>Order ID</th><td>${m.order ? esc(m.order.id) : '-'}</td><th>Final order status</th><td>${esc(m.orderStatus || '-')}</td></tr>
<tr><th>Browser / worker</th><td>${esc(m.browser || '-')} on ${esc(m.workerHost || '-')}${m.workerId ? ' (' + esc(m.workerId) + ')' : ''}</td><th>Authentication check</th><td>${m.auth ? `<b class="${m.auth.state === 'valid' ? 'PASS' : m.auth.state === 'unverified' ? 'UNVERIFIED' : 'BLOCKED'}">${esc(m.auth.status || (m.auth.state === 'valid' ? 'SIGNED_IN' : 'NOT_VERIFIED'))}</b> at ${esc(m.auth.checkedAt)}<br><small>${esc(m.auth.reason)}</small>` : (m.mode === 'readiness' ? 'not performed (no approved session)' : '-')}</td></tr></table>
<div>${['product-details', 'cart-added', 'cod-checkout', 'order-placed', 'my-orders', 'order-cancelled'].map((nm) => m.screenshots.find((x) => x.name === nm && !x.skipped)).filter(Boolean).map((sh) => img(m, sh)).join('')}</div>
<details><summary>Other screenshots</summary>${m.screenshots.filter((x) => !(x.name in COD_SHOT) && !x.skipped).map((sh) => img(m, sh)).join('')}</details>
<table><tr><th>Step</th><th>Result</th><th>API endpoint</th><th>HTTP</th><th>API time</th><th>Timestamp</th><th>Reason / verification</th></tr>${m.steps.map(stepRow).join('')}</table>
${m.cleanup && m.cleanup.status !== 'PASS' ? `<p class="${esc(m.cleanup.status)}"><b>Cleanup ${esc(STATUS_TEXT(m.cleanup.status))}:</b> ${esc(m.cleanup.note)}</p>` : ''}${m.blockedReason ? `<p class="BLOCKED"><b>BLOCKED:</b> ${esc(m.blockedReason)}</p>` : ''}`).join('')}`;
}

export function buildReport(run, th) {
  const ev = evaluate(run, th);
  const json = {
    testId: run.id, testType: 'Low Testing (real browser sessions)', result: ev.result, resultReasons: ev.reasons, status: run.status,
    startedAt: run.startedAt, endedAt: run.endedAt, durationSeconds: run.durationS,
    config: run.config, workers: run.workers, measurementNotes: {
      realBrowserSessions: 'Each user is a real Playwright Chromium session (isolated context + tab).',
      simulatedVirtualUsers: 'None - no simulated users are counted.',
      httpApiRequests: 'Not used in this run (optional k6 HTTP load is separate).',
      serverSideMetrics: 'Target-server CPU/memory are not collected by this tool; load-generator resources are shown from the workers.',
    },
    navigationMetrics: { note: 'Full page navigations measured in the browser (Navigation Timing). One user makes many of these.', pageNavigations: run.snapshot.navigations ?? run.snapshot.pageLoad.n, pageLoad: run.snapshot.pageLoad },
    httpMetrics: run.snapshot.http || null,
    navigationDiagnostics: run.snapshot.navigationDiagnostics || null,
    journeys: { completed: run.snapshot.counts.successful, failed: run.snapshot.counts.failed, note: 'A journey is one user finishing the whole configured flow.' },
    evidence: (run.evidence || []).map((m) => ({ ...m, screenshots: m.screenshots.map((x) => ({ ...x, path: m.journey === 'cod' ? `test-results/run-${run.id}/user-${m.sessionId}/${x.file}` : `evidence/${m.sessionId}/${x.file}` })) })),
    cloudflare: run.cloudflare || [],
    codSummary: run.snapshot.cod ? { mode: run.config.cod && run.config.cod.mode, counts: run.snapshot.cod.counts, verdicts: run.snapshot.cod.verdicts, orderCreate: run.snapshot.cod.orderCreate, cancel: run.snapshot.cod.cancel, addToCart: run.snapshot.cod.addToCart, journey: run.snapshot.cod.journey } : null,
    sectionResults: sectionResults(run), recommendations: recommendations(run, ev), codOutcomes: (run.evidence || []).filter((m) => m.journey === 'cod').map((m) => ({ sessionId: m.sessionId, ...codOutcome(m) })), threshold: run.snapshot.threshold || null,
    summary: { users: run.users, ...run.snapshot.counts, successPct: run.snapshot.successPct, pageLoad: run.snapshot.pageLoad, loginResponse: run.snapshot.loginResponse, login: run.snapshot.login },
    steps: run.snapshot.steps, funnel: run.snapshot.funnel, journeyType: (run.config && run.config.journey) || 'login',
    checks: ev.checks, errorSummary: run.snapshot.errorSummary, errors: run.snapshot.errors, findings: findings(run), series: run.snapshot.series,
  };
  const rows = (arr, f) => arr.map(f).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Load Test Report ${esc(run.id)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#1b1f24}table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}td,th{border:1px solid #d0d7de;padding:6px 10px;text-align:left}th{background:#f6f8fa}
.PASS{color:#1a7f37}.FAIL{color:#cf222e}.INCONCLUSIVE{color:#9a6700}.badge{font-size:1.4rem;font-weight:700}.pass{color:#1a7f37}.fail{color:#cf222e}.no-data{color:#9a6700}</style></head><body>
<h1>Low Load Test Report</h1><p>Test <b>${esc(run.id)}</b> &middot; real browser sessions (Playwright) &middot; ${esc(run.startedAt)} &rarr; ${esc(run.endedAt || '')}</p>
<p class="badge ${ev.result}">Overall: ${ev.result}</p>${ev.reasons.length ? `<ul>${rows(ev.reasons, (r) => `<li>${esc(r)}</li>`)}</ul>` : ''}
<h2>Configuration</h2><table>${rows(Object.entries(run.config), ([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(typeof v === "object" && v !== null ? JSON.stringify(v) : v)}</td></tr>`)}</table>
<h2>Results</h2><table>
<tr><th>Users (real browser sessions)</th><td>${run.users}</td></tr><tr><th>${run.snapshot.funnel ? 'Journeys attempted' : 'Login attempts'}</th><td>${run.snapshot.counts.attempts}</td></tr>
<tr><th>${run.snapshot.funnel ? 'Completed shopping journeys' : 'Successful logins'}</th><td>${run.snapshot.counts.successful}</td></tr><tr><th>${run.snapshot.funnel ? 'Failed shopping journeys' : 'Failed logins'}</th><td>${run.snapshot.counts.failed}</td></tr>
<tr><th>Success rate</th><td>${run.snapshot.successPct == null ? 'No data' : run.snapshot.successPct + '%'}</td></tr>
<tr><th>Browser crashes</th><td>${run.snapshot.counts.crashes}</td></tr><tr><th>Timeouts</th><td>${run.snapshot.counts.timeouts}</td></tr>
<tr><th>Navigation failures</th><td>${run.snapshot.counts.navFailures}</td></tr><tr><th>Authentication failures</th><td>${run.snapshot.counts.authFailures}</td></tr>
<tr><th>Page load (avg / P95 / max)</th><td>${ms(run.snapshot.pageLoad.avg)} / ${ms(run.snapshot.pageLoad.p95)} / ${ms(run.snapshot.pageLoad.max)}</td></tr>
<tr><th>${run.snapshot.funnel ? 'Journey duration' : 'Login time to authenticated'} (avg / P90 / P95 / P99 / max)</th><td>${ms(run.snapshot.login.avg)} / ${ms(run.snapshot.login.p90)} / ${ms(run.snapshot.login.p95)} / ${ms(run.snapshot.login.p99)} / ${ms(run.snapshot.login.max)}</td></tr>
<tr><th>Login request response (avg / P95)</th><td>${ms(run.snapshot.loginResponse.avg)} / ${ms(run.snapshot.loginResponse.p95)}</td></tr></table>
${run.snapshot.funnel ? `<h2>Shopping funnel (real browser customers)</h2><table><tr><th>Step</th><th>Successful</th><th>Failed</th><th>Success %</th><th>Avg</th><th>P95</th><th>P99</th><th>Max</th></tr>${rows(Object.entries(run.snapshot.steps), ([k, v]) => `<tr><td>${esc(STEP_LABEL[k] || k)}</td><td>${v.ok}</td><td>${v.fail}</td><td>${v.successPct == null ? 'No data' : v.successPct + '%'}</td><td>${ms(v.avg)}</td><td>${ms(v.p95)}</td><td>${ms(v.p99)}</td><td>${ms(v.max)}</td></tr>`)}</table><p>Products selected: ${run.snapshot.funnel.productSelections} &middot; Added to cart: ${run.snapshot.funnel.addToCart} &middot; Checkouts reached: ${run.snapshot.funnel.checkouts} &middot; Sandbox test orders: ${run.snapshot.funnel.orders}</p>` : ''}
<h2>Browser navigation metrics</h2><p><small>Full page loads measured in the browser. One user makes many of them.</small></p>
<table><tr><th>Page navigations</th><td>${run.snapshot.navigations ?? run.snapshot.pageLoad.n}</td></tr><tr><th>Completed user journeys</th><td>${run.snapshot.counts.successful}</td></tr><tr><th>Failed user journeys</th><td>${run.snapshot.counts.failed}</td></tr>
<tr><th>Page load (avg / P95 / P99 / max)</th><td>${ms(run.snapshot.pageLoad.avg)} / ${ms(run.snapshot.pageLoad.p95)} / ${ms(run.snapshot.pageLoad.p99)} / ${ms(run.snapshot.pageLoad.max)}</td></tr></table>
${run.snapshot.http && run.snapshot.http.target.requests ? `<h2>HTTP request metrics</h2><p><small>${esc(run.snapshot.http.note)} Percentiles are approximate (within about 15%).</small></p>
<table><tr><th>Requests to your site</th><td>${run.snapshot.http.target.requests}</td></tr><tr><th>Requests per second (average)</th><td>${run.snapshot.http.target.rps ?? 'No data'}</td></tr>
<tr><th>Error rate</th><td>${run.snapshot.http.target.errorRate == null ? 'No data' : run.snapshot.http.target.errorRate + '%'} (4xx: ${run.snapshot.http.target.status['4xx']}, 5xx: ${run.snapshot.http.target.status['5xx']}, connection failures: ${run.snapshot.http.target.status.failed})</td></tr>
<tr><th>Response time (avg / P50 / P95 / P99 / max)</th><td>${ms(run.snapshot.http.target.avg)} / ${ms(run.snapshot.http.target.p50)} / ${ms(run.snapshot.http.target.p95)} / ${ms(run.snapshot.http.target.p99)} / ${ms(run.snapshot.http.target.max)}</td></tr>
<tr><th>Third-party requests (not counted above)</th><td>${run.snapshot.http.thirdParty.requests}</td></tr></table>` : ''}
${cloudflareHtml(run)}${run.evidence && run.evidence.some((m) => m.journey !== 'cod') ? evidenceHtml({ ...run, evidence: run.evidence.filter((m) => m.journey !== 'cod') }) : ''}
${run.evidence && run.evidence.some((m) => m.journey === 'cod') ? codHtml(run) : ''}
<h2>Results by website section</h2><table><tr><th>Section</th><th>Steps OK</th><th>Steps failed</th><th>Avg step</th><th>HTTP requests</th><th>Request errors</th><th>Avg request</th><th>P95 request</th></tr>
${rows(sectionResults(run), (r) => `<tr><td>${esc(r.section)}</td><td>${r.stepsOk}</td><td>${r.stepsFailed}</td><td>${ms(r.avgStepMs)}</td><td>${r.requests}</td><td>${r.requestErrors}${r.requestErrorRate != null ? ' (' + r.requestErrorRate + '%)' : ''}</td><td>${ms(r.avgRequestMs)}</td><td>${ms(r.p95RequestMs)}</td></tr>`)}</table>
${run.snapshot.threshold ? `<h2>Capacity (Threshold test)</h2><p><b>${esc(run.snapshot.threshold.summary)}</b></p>` : ''}
<h2>Recommendations</h2><ul>${rows(recommendations(run, ev), (r) => `<li><b>${esc(r.level)}:</b> ${esc(r.text)}</li>`)}</ul>
<h2>Pass/Fail checks</h2><table><tr><th>Check</th><th>Value</th><th>Threshold</th><th>Status</th></tr>${rows(ev.checks, (k) => `<tr><td>${esc(k.name)}</td><td>${esc(k.value ?? 'No data')}</td><td>${esc(k.threshold)}</td><td class="${k.status}">${k.status}</td></tr>`)}</table>
<h2>Workers</h2><table><tr><th>Worker</th><th>Kind</th><th>Sessions</th></tr>${rows(run.workers, (w) => `<tr><td>${esc(w.id)}</td><td>${esc(w.kind)}</td><td>${w.assigned}</td></tr>`)}</table>
<h2>Errors</h2>${run.snapshot.errorSummary.length ? `<table><tr><th>Category</th><th>Step</th><th>Message</th><th>Count</th></tr>${rows(run.snapshot.errorSummary, (e) => `<tr><td>${esc(e.category)}</td><td>${esc(e.step)}</td><td>${esc(e.message)}</td><td>${e.count}</td></tr>`)}</table>` : '<p>No errors recorded.</p>'}
<h2>Bottlenecks &amp; recommendations</h2><ul>${rows(json.findings, (f) => `<li>${esc(f)}</li>`)}</ul>
<p><small>Server-side (target) CPU/memory are not measured by this tool. Credentials are never stored in reports.</small></p></body></html>`;
  return { json, html, evaluation: ev };
}
