// Explains WHY a page navigation failed, from evidence the browser actually observed. Pure functions (no I/O) so they can be unit tested.
// It never names Cloudflare as a cause: bot-protection is decided only by worker/cloudflare.js from the page itself.
//
// kind:
//   site_http_error      the site answered with HTTP 5xx/4xx                          -> website/server side (evidence: the status code)
//   site_no_response     timed out and NO response headers were ever received         -> the site (or the network path) did not answer; the cause is NOT known from here
//   site_slow_load       response headers arrived but the page did not finish loading -> slow site / slow assets
//   network_error        the connection failed (reset, refused, closed, DNS, TLS ...) -> network or server side, errorText shows which
//   browser_failure      the browser/page was closed, crashed or disconnected         -> Playwright / load generator side
//   generator_suspected  a timeout while this machine was short of memory             -> the load generator may be the bottleneck, not the site
//   unknown              nothing conclusive
export const NAV_KINDS = {
  site_http_error: 'Website returned an HTTP error',
  site_no_response: 'Timed out: the site gave no response',
  site_slow_load: 'Timed out: the page started but never finished loading',
  network_error: 'Network / connection error',
  browser_failure: 'Browser (Playwright) failure',
  generator_suspected: 'Timed out while the test machine was low on memory (generator may be the bottleneck)',
  unknown: 'Cause not determined',
};
export const SITE_SIDE = new Set(['site_http_error', 'site_no_response', 'site_slow_load', 'network_error']);

const NET = /net::ERR_(CONNECTION_RESET|CONNECTION_REFUSED|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|TIMED_OUT|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|SSL_[A-Z_]+|CERT_[A-Z_]+|EMPTY_RESPONSE|HTTP2_[A-Z_]+|NETWORK_CHANGED|ABORTED)/i;
const BROWSER = /(Target (page, context or browser )?has been closed|Browser has been closed|browser.*(crash|disconnected)|Page crashed|Protocol error|Execution context was destroyed|Connection closed while reading from the driver)/i;

/** input: { errorText, status, timedOut, gotResponse, ms, timeoutMs, memPct, requestFailures } */
export function classifyNavFailure(i = {}) {
  const text = String(i.errorText || ''), ev = [];
  if (i.ms != null) ev.push(`after ${Math.round(i.ms)} ms${i.timeoutMs ? ` (limit ${Math.round(i.timeoutMs)} ms)` : ''}`);
  if (BROWSER.test(text)) return { kind: 'browser_failure', label: NAV_KINDS.browser_failure, evidence: [...ev, text.slice(0, 160)] };
  if (i.status >= 400) return { kind: 'site_http_error', label: NAV_KINDS.site_http_error, evidence: [...ev, `HTTP ${i.status}`] };
  const net = text.match(NET);
  if (net && !i.timedOut) return { kind: 'network_error', label: NAV_KINDS.network_error, evidence: [...ev, net[0]] };
  const timedOut = i.timedOut || /timeout .*exceeded|Timeout \d+ms exceeded/i.test(text);
  if (timedOut) {
    if (i.memPct != null && i.memPct >= 92) return { kind: 'generator_suspected', label: NAV_KINDS.generator_suspected, evidence: [...ev, `test machine memory ${i.memPct}% used`, i.gotResponse ? 'response headers were received' : 'no response headers were received'] };
    if (i.gotResponse) return { kind: 'site_slow_load', label: NAV_KINDS.site_slow_load, evidence: [...ev, 'response headers were received but the load event never fired'] };
    const extra = (i.requestFailures || []).slice(0, 3).map((f) => `request failed: ${f}`);
    return { kind: 'site_no_response', label: NAV_KINDS.site_no_response, evidence: [...ev, 'no response headers were received', ...extra, 'this alone does not show whether the site, a proxy or the network caused it'] };
  }
  if (net) return { kind: 'network_error', label: NAV_KINDS.network_error, evidence: [...ev, net[0]] };
  return { kind: 'unknown', label: NAV_KINDS.unknown, evidence: [...ev, text.slice(0, 160)].filter(Boolean) };
}

/** Folds navigation events into per-page response times, status counts and failure classes. */
export class NavLog {
  constructor() { this.pages = new Map(); this.kinds = {}; this.recent = []; this.total = 0; this.failed = 0; }
  add(e) {
    const path = String(e.path || '/').slice(0, 120); let p = this.pages.get(path);
    if (!p) { if (this.pages.size >= 60) return; p = { path, n: 0, ok: 0, failed: 0, ms: [], statuses: {}, kinds: {} }; this.pages.set(path, p); }
    this.total++; p.n++;
    if (e.status) p.statuses[e.status] = (p.statuses[e.status] || 0) + 1;
    if (e.ok) { p.ok++; if (e.ms >= 0) p.ms.push(e.ms); return; }
    this.failed++; p.failed++; const k = e.kind || 'unknown'; this.kinds[k] = (this.kinds[k] || 0) + 1; p.kinds[k] = (p.kinds[k] || 0) + 1;
    if (this.recent.length < 40) this.recent.push({ t: e.t, sessionId: e.sessionId, path, status: e.status || null, ms: e.ms ?? null, kind: k, label: NAV_KINDS[k] || k, evidence: e.evidence || [], errorText: String(e.errorText || '').slice(0, 200) });
  }
  summary() {
    const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
    return {
      note: 'Per-page main-document navigations seen by the browsers (one user makes many). Failure kinds come from what the browser observed; they say where the failure showed up, not always its root cause. Cloudflare is only reported when the bot-protection check itself detects it.',
      total: this.total, failed: this.failed, kinds: { ...this.kinds },
      siteSide: Object.entries(this.kinds).filter(([k]) => SITE_SIDE.has(k)).reduce((n, [, v]) => n + v, 0),
      generatorSide: (this.kinds.browser_failure || 0) + (this.kinds.generator_suspected || 0),
      pages: [...this.pages.values()].map((p) => ({ path: p.path, n: p.n, ok: p.ok, failed: p.failed, avgMs: avg(p.ms), maxMs: p.ms.length ? Math.max(...p.ms) : null, statuses: p.statuses, kinds: p.kinds })).sort((a, b) => b.failed - a.failed || (b.maxMs ?? 0) - (a.maxMs ?? 0)),
      recent: this.recent.map((r) => ({ ...r })),
    };
  }
}
