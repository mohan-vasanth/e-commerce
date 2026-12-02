// Counts the HTTP requests that the real browsers actually made (Playwright request events). These are BROWSER-OBSERVED requests:
// they include page documents, scripts, images, XHR/fetch, and third-party hosts. They are not server-side logs and not "one request per user".
import { newHist, histAdd } from '../lib/hist.js';

const bucket = () => ({ requests: 0, s2: 0, s3: 0, s4: 0, s5: 0, failed: 0, cached: 0, aborted: 0, hist: newHist() });

export class HttpStats {
  constructor(targetUrl) { this.host = new URL(targetUrl).hostname.toLowerCase(); this.target = bucket(); this.third = bucket(); this.sections = new Map(); this.startedAt = Date.now(); this.seq = 0; this.recent = []; }

  isTarget(url) { try { const h = new URL(url).hostname.toLowerCase(), root = (x) => x.split('.').slice(-2).join('.'); return h === this.host || root(h) === root(this.host); } catch { return false; } }

  /** Recent requests for the live API monitor. Only method, host, path (NO query string), status and time are kept: no headers, cookies, tokens or bodies. */
  log(e) {
    let path = ''; try { const u = new URL(e.url); path = u.pathname.slice(0, 160); } catch { return; }
    this.recent.push({ seq: ++this.seq, t: Date.now(), sid: e.sid || '', method: e.method || 'GET', path, status: e.status || 0, ms: e.ms > 0 ? Math.round(e.ms) : null, ok: !e.failed && e.status > 0 && e.status < 400, failed: !!e.failed, target: e.target, type: e.type || '' });
    if (this.recent.length > 3000) this.recent.splice(0, this.recent.length - 3000);
  }
  recentSince(seq) { return this.recent.filter((r) => r.seq > seq); }

  record({ url, status, ms, failed, aborted, section, sid, method, type }) {
    if (!/^https?:/i.test(url)) return;                         // data:, blob:, etc. are not network requests
    const tgt = this.isTarget(url), b = tgt ? this.target : this.third;
    if (aborted) { b.aborted++; return; }
    this.log({ url, status, ms, failed, sid, method, target: tgt, type });                       // cancelled by the browser (e.g. user navigated away): not a site error, not counted as a request
    b.requests++;
    if (failed) b.failed++; else if (status >= 500) b.s5++; else if (status >= 400) b.s4++; else if (status >= 300) b.s3++; else if (status >= 200) b.s2++;
    if (!failed && ms > 0) histAdd(b.hist, ms); else if (!failed) b.cached++;   // ms<=0: served from cache, no network time to report
    if (tgt) {                                                  // per-section view is for the site under test only
      const key = section || 'Other'; let s = this.sections.get(key); if (!s) { s = bucket(); this.sections.set(key, s); }
      s.requests++; if (failed) s.failed++; else if (status >= 500) s.s5++; else if (status >= 400) s.s4++;
      if (!failed && ms > 0) histAdd(s.hist, ms);
    }
  }

  /** Attach to a Playwright page; `getSection()` returns the user's current website section. */
  attach(page, getSection, sid = '') {
    page.on('requestfinished', async (req) => {
      try { const resp = await req.response(); const t = req.timing(); this.record({ url: req.url(), status: resp ? resp.status() : 0, ms: t && t.responseEnd > 0 ? t.responseEnd : 0, section: getSection(), sid, method: req.method(), type: req.resourceType() }); } catch { /* page closed */ }
    });
    page.on('requestfailed', (req) => { const err = (req.failure() && req.failure().errorText) || ''; this.record({ url: req.url(), failed: true, aborted: /ABORTED/i.test(err), ms: 0, section: getSection(), sid, method: req.method(), type: req.resourceType() }); });
  }

  snapshot() { return { target: this.target, third: this.third, sections: Object.fromEntries(this.sections), since: this.startedAt }; }
}
