// Merges the browser-observed HTTP request counters from all workers into one clearly-labelled summary.
import { newHist, histMerge, histStats } from '../lib/hist.js';

const emptyB = () => ({ requests: 0, s2: 0, s3: 0, s4: 0, s5: 0, failed: 0, cached: 0, aborted: 0, hist: newHist() });
function mergeB(into, b) { if (!b) return into; for (const k of ['requests', 's2', 's3', 's4', 's5', 'failed', 'cached', 'aborted']) into[k] += b[k] || 0; histMerge(into.hist, b.hist); return into; }
const view = (b, elapsedS) => { const errors = b.s4 + b.s5 + b.failed; return { requests: b.requests, status: { '2xx': b.s2, '3xx': b.s3, '4xx': b.s4, '5xx': b.s5, failed: b.failed }, errors, errorRate: b.requests ? Math.round((errors / b.requests) * 1000) / 10 : null, cached: b.cached, aborted: b.aborted, rps: elapsedS > 0 ? Math.round((b.requests / elapsedS) * 10) / 10 : null, ...histStats(b.hist) }; };

export function summarizeHttp(snaps, elapsedS) {
  const target = emptyB(), third = emptyB(), secs = new Map();
  for (const s of Object.values(snaps)) {
    if (!s) continue;
    mergeB(target, s.target); mergeB(third, s.third);
    for (const [name, b] of Object.entries(s.sections || {})) { if (!secs.has(name)) secs.set(name, emptyB()); mergeB(secs.get(name), b); }
  }
  return {
    note: 'Requests made by the real browsers (pages, scripts, images, XHR/fetch). Not server-side logs, and not one request per user. Requests the browser itself cancelled (for example when a user moved to the next page) are not counted as errors.',
    target: view(target, elapsedS), thirdParty: { requests: third.requests, errors: third.s4 + third.s5 + third.failed },
    sections: [...secs.entries()].map(([section, b]) => ({ section, ...view(b, elapsedS) })).sort((a, b) => b.requests - a.requests),
  };
}
export const httpTotal = (snaps) => Object.values(snaps).reduce((n, s) => n + (s && s.target ? s.target.requests : 0), 0);
