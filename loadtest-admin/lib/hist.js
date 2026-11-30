// Fixed-bucket latency histogram (geometric buckets, ~15% wide, 5 ms .. 60 s). Constant memory however many requests are recorded,
// mergeable across workers. Percentiles are therefore APPROXIMATE (reported as the bucket's upper bound, within ~15%); avg, min and max are exact.
const BOUNDS = (() => { const b = []; let v = 5; while (v < 60000) { b.push(v); v = Math.max(v + 1, Math.ceil(v * 1.15)); } b.push(60000); return b; })();

export const newHist = () => ({ c: new Array(BOUNDS.length + 1).fill(0), n: 0, sum: 0, max: 0, min: null });

export function histAdd(h, ms) {
  let lo = 0, hi = BOUNDS.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ms <= BOUNDS[mid]) hi = mid; else lo = mid + 1; }
  h.c[lo]++; h.n++; h.sum += ms; if (ms > h.max) h.max = ms; if (h.min === null || ms < h.min) h.min = ms;
}

export function histMerge(a, b) {
  if (!b) return a;
  for (let i = 0; i < a.c.length; i++) a.c[i] += b.c[i] || 0;
  a.n += b.n; a.sum += b.sum; if (b.max > a.max) a.max = b.max; if (b.min !== null && (a.min === null || b.min < a.min)) a.min = b.min;
  return a;
}

export function histPercentile(h, p) {
  if (!h || !h.n) return null;
  const target = Math.ceil((p / 100) * h.n); let acc = 0;
  for (let i = 0; i < h.c.length; i++) { acc += h.c[i]; if (acc >= target) return Math.round(Math.min(i < BOUNDS.length ? BOUNDS[i] : h.max, h.max)); }
  return h.max;
}

export const histStats = (h) => (h && h.n ? { n: h.n, avg: Math.round(h.sum / h.n), p50: histPercentile(h, 50), p95: histPercentile(h, 95), p99: histPercentile(h, 99), max: Math.round(h.max), min: Math.round(h.min) } : { n: 0, avg: null, p50: null, p95: null, p99: null, max: null, min: null });
