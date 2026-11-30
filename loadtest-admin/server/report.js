const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ms = (v) => (v == null ? 'No data' : `${v} ms`);

/** PASS only when the run completed, every session is accounted for, and all thresholds hold. */
const STEP_LABEL = { homepage: 'Homepage load', category: 'Category/listing load', listing: 'Product listing load', product: 'Product detail load', add_to_cart: 'Add-to-cart response', cart: 'Cart load', checkout: 'Checkout load', order: 'Order placement' };
const DEPTH_STEPS = { browse: ['homepage', 'product'], cart: ['homepage', 'product', 'add_to_cart', 'cart'], checkout: ['homepage', 'product', 'add_to_cart', 'cart', 'checkout'], order: ['homepage', 'product', 'add_to_cart', 'cart', 'checkout', 'order'] };

function evaluateShopping(run, th0) {
  const th = th0.shopping, c = run.snapshot.counts, s = run.snapshot, depth = run.config.shop?.depth || 'browse';
  const reasons = [];
  if (run.status === 'stopped') reasons.push('Test was stopped before completion');
  if (run.status === 'failed') reasons.push(run.error || 'Test execution failed');
  if (c.workerLost > 0) reasons.push('A worker was lost during the run');
  if (c.usersReported < run.users) reasons.push(`Only ${c.usersReported} of ${run.users} customers produced a journey result`);
  const num = (v, ok) => (v == null ? { status: 'no-data' } : { status: ok(v) ? 'pass' : 'fail' });
  const p95Limit = { homepage: th.pageLoadP95Ms, product: th.pageLoadP95Ms, cart: th.pageLoadP95Ms, add_to_cart: th.addToCartP95Ms, checkout: th.checkoutP95Ms, order: th.orderP95Ms };
  const checks = [{ name: 'Shopping journey success rate', value: s.successPct == null ? null : `${s.successPct}%`, threshold: `>= ${th.journeySuccessPct}%`, ...num(s.successPct, (v) => v >= th.journeySuccessPct) }];
  for (const st of DEPTH_STEPS[depth]) {
    const m = s.steps[st];
    checks.push({ name: `${STEP_LABEL[st]} P95`, value: ms(m?.p95), threshold: `< ${p95Limit[st]} ms`, ...num(m?.p95, (v) => v < p95Limit[st]) });
    if (['add_to_cart', 'checkout', 'order'].includes(st)) checks.push({ name: `${STEP_LABEL[st]} success rate`, value: m?.successPct == null ? null : `${m.successPct}%`, threshold: `>= ${th.stepSuccessPct}%`, ...num(m?.successPct, (v) => v >= th.stepSuccessPct) });
  }
  checks.push({ name: 'Browser crashes', value: c.crashes, threshold: `<= ${th0.maxCrashes}`, status: c.crashes <= th0.maxCrashes ? 'pass' : 'fail' });
  checks.push({ name: 'Timeouts', value: c.timeouts, threshold: `<= ${th0.maxTimeouts}`, status: c.timeouts <= th0.maxTimeouts ? 'pass' : 'fail' });
  const missing = checks.filter((k) => k.status === 'no-data').map((k) => k.name);
  if (missing.length) reasons.push(`Missing validation data: ${missing.join(', ')}`);
  let result = reasons.length ? 'INCONCLUSIVE' : checks.every((k) => k.status === 'pass') ? 'PASS' : 'FAIL';
  if (checks.some((k) => k.status === 'fail') && result === 'INCONCLUSIVE' && run.status === 'completed') result = 'FAIL';
  return { result, checks, reasons };
}

export function evaluate(run, th) {
  const ev = evaluateBase(run, th), t = run.snapshot.threshold;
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
  if (run.config && run.config.journey === 'shopping') return evaluateShopping(run, th);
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
export function recommendations(run) {
  const out = [], c = run.snapshot.counts, h = run.snapshot.http && run.snapshot.http.target;
  if (h && h.errorRate != null && h.errorRate > 5) out.push({ level: 'high', text: `${h.errorRate}% of the requests the browsers made to your site failed (${h.status['4xx']} client errors, ${h.status['5xx']} server errors, ${h.status.failed} connection failures). Check your server logs for those time windows.` });
  if (h && h.p95 != null && h.p95 > 2000) out.push({ level: 'medium', text: `Slow responses: 5% of requests took longer than ${h.p95} ms. Look at slow API calls, database queries and uncached assets.` });
  if (c.crashes) out.push({ level: 'high', text: `${c.crashes} browser crash(es): the test machine may be overloaded. Use fewer users per machine or add worker machines before trusting these results.` });
  if (c.timeouts) out.push({ level: 'high', text: `${c.timeouts} page(s) timed out. Your site did not answer in time under this load.` });
  if (c.authFailures) out.push({ level: 'medium', text: 'Some sign-ins failed. Check the test accounts, any account lockout or rate-limit rules, and the sign-in code.' });
  if (c.botProtection) out.push({ level: 'high', text: 'Bot protection (Cloudflare) blocked some sessions. Ask your team to allow the load-test machine, or test against a staging setup without the challenge. This tool does not bypass it.' });
  const maxCpu = Math.max(0, ...run.snapshot.series.map((p) => p.cpuPct || 0));
  if (maxCpu > 85) out.push({ level: 'medium', text: `The test machine's CPU reached ${maxCpu}%, which can make your site look slower than it is. Add worker machines or use fewer users per machine.` });
  if (!out.length) out.push({ level: 'info', text: 'No problems were found in this run. To learn the real limit, run a Threshold test next.' });
  return out;
}

export function findings(run) {
  const c = run.snapshot.counts, s = run.snapshot, out = [];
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
    if (b > a * 1.5) out.push(`${run.config && run.config.journey === 'shopping' ? 'Journey' : 'Login'} time degraded as concurrency increased (early avg ${Math.round(a)} ms -> late avg ${Math.round(b)} ms): ${run.config && run.config.journey === 'shopping' ? 'check page rendering, backend/API latency, CDN/WAF throttling and database load.' : 'look at auth service, DB connections and session store.'}`);
  }
  if (run.config && run.config.journey === 'shopping') {
    const st = run.snapshot.steps || {}, worst = Object.entries(st).filter(([, v]) => v.p95 != null).sort((a, b) => b[1].p95 - a[1].p95)[0];
    if (worst) out.push(`Slowest step by P95: ${STEP_LABEL[worst[0]] || worst[0]} (${worst[1].p95} ms).`);
    if (c.functional) out.push(`${c.functional} functional failure(s) (missing products, empty cart, wrong cart total, selector mismatch): verify the configured selectors against the real page, and check stock/pricing data on staging.`);
    for (const k of ['add_to_cart', 'checkout', 'order']) if (st[k] && st[k].fail) out.push(`${st[k].fail} failed ${STEP_LABEL[k]} step(s): inspect the error table for causes (timeouts, stock exhaustion, payment sandbox limits).`);
  }
  if (!out.length) out.push('No bottlenecks identified by the automated rules for this run.');
  return out;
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
    journeys: { completed: run.snapshot.counts.successful, failed: run.snapshot.counts.failed, note: 'A journey is one user finishing the whole configured flow.' },
    sectionResults: sectionResults(run), recommendations: recommendations(run), threshold: run.snapshot.threshold || null,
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
<h2>Results by website section</h2><table><tr><th>Section</th><th>Steps OK</th><th>Steps failed</th><th>Avg step</th><th>HTTP requests</th><th>Request errors</th><th>Avg request</th><th>P95 request</th></tr>
${rows(sectionResults(run), (r) => `<tr><td>${esc(r.section)}</td><td>${r.stepsOk}</td><td>${r.stepsFailed}</td><td>${ms(r.avgStepMs)}</td><td>${r.requests}</td><td>${r.requestErrors}${r.requestErrorRate != null ? ' (' + r.requestErrorRate + '%)' : ''}</td><td>${ms(r.avgRequestMs)}</td><td>${ms(r.p95RequestMs)}</td></tr>`)}</table>
${run.snapshot.threshold ? `<h2>Capacity (Threshold test)</h2><p><b>${esc(run.snapshot.threshold.summary)}</b></p>` : ''}
<h2>Recommendations</h2><ul>${rows(recommendations(run), (r) => `<li><b>${esc(r.level)}:</b> ${esc(r.text)}</li>`)}</ul>
<h2>Pass/Fail checks</h2><table><tr><th>Check</th><th>Value</th><th>Threshold</th><th>Status</th></tr>${rows(ev.checks, (k) => `<tr><td>${esc(k.name)}</td><td>${esc(k.value ?? 'No data')}</td><td>${esc(k.threshold)}</td><td class="${k.status}">${k.status}</td></tr>`)}</table>
<h2>Workers</h2><table><tr><th>Worker</th><th>Kind</th><th>Sessions</th></tr>${rows(run.workers, (w) => `<tr><td>${esc(w.id)}</td><td>${esc(w.kind)}</td><td>${w.assigned}</td></tr>`)}</table>
<h2>Errors</h2>${run.snapshot.errorSummary.length ? `<table><tr><th>Category</th><th>Step</th><th>Message</th><th>Count</th></tr>${rows(run.snapshot.errorSummary, (e) => `<tr><td>${esc(e.category)}</td><td>${esc(e.step)}</td><td>${esc(e.message)}</td><td>${e.count}</td></tr>`)}</table>` : '<p>No errors recorded.</p>'}
<h2>Bottlenecks &amp; recommendations</h2><ul>${rows(json.findings, (f) => `<li>${esc(f)}</li>`)}</ul>
<p><small>Server-side (target) CPU/memory are not measured by this tool. Credentials are never stored in reports.</small></p></body></html>`;
  return { json, html, evaluation: ev };
}
