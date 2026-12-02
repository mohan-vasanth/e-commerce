// Decides whether a browser worker may be given work. Used before every run (preflight) and by the worker-health endpoint.
// A worker that is unreachable, rejects our token, has no browser, is busy, is overloaded or reports no safe capacity contributes ZERO capacity:
// the dashboard never starts more browsers than the healthy workers say they can safely host.
/** THE one definition of how a worker is asked for its safe browser capacity. The Workers panel, the Start dialog and the run itself all use it, so they can never show different limits.
 *  Every dashboard test is a shopping-type journey (heavier pages), so that estimate is used unless a legacy login-only run asks for 'login'. */
export const healthPath = (mode, journey) => `/health?mode=${mode === 'headed' ? 'headed' : 'headless'}&journey=${journey === 'login' ? 'login' : 'shopping'}`;
export const HEALTH_LIMITS = { cpuPct: 95, memPct: 95 };

/** res = { status, body, rttMs } from the worker's /health, or { error } when it could not be reached. */
export function classifyWorker(res, limits = HEALTH_LIMITS) {
  if (!res || res.error) return { state: 'down', usable: false, reason: `unreachable (${(res && res.error) || 'no response'})` };
  if (res.status === 401 || res.status === 403) return { state: 'unauthorized', usable: false, reason: 'rejected the access token (check that WORKER_TOKEN matches on both machines)' };
  if (res.status !== 200 || !res.body || !res.body.capacity) return { state: 'down', usable: false, reason: `unhealthy (HTTP ${res.status})` };
  const b = res.body;
  if (!b.browserInstalled) return { state: 'no-browser', usable: false, reason: 'Playwright Chromium is not installed (run: npx playwright install chromium)' };
  if (b.activeJobs > 0) return { state: 'busy', usable: false, reason: 'already running another test' };
  const r = b.resources || {};
  if ((r.cpuPct != null && r.cpuPct >= limits.cpuPct) || (r.memPct != null && r.memPct >= limits.memPct)) return { state: 'overloaded', usable: false, reason: `overloaded right now (CPU ${r.cpuPct}%, memory ${r.memPct}%)` };
  if (!(b.capacity.max > 0)) return { state: 'no-capacity', usable: false, reason: `no safe browser capacity right now (${b.capacity.freeMb} MB free memory)` };
  return { state: 'ok', usable: true, reason: '' };
}

/** Flat, token-free view of one worker for the dashboard. */
export function workerView(w, res, cls) {
  const b = (res && res.body) || {};
  return { id: w.id, kind: w.kind, state: cls.state, usable: cls.usable, reason: cls.reason, hostname: b.hostname || null, platform: b.platform || null, rttMs: res && res.rttMs != null ? res.rttMs : null,
    maxSessions: cls.usable ? b.capacity.max : 0, reportedMaxSessions: b.capacity ? b.capacity.max : null, cpus: b.capacity ? b.capacity.cpus : null, freeMb: b.capacity ? b.capacity.freeMb : null, totalMb: b.capacity ? b.capacity.totalMb : null,
    cpuPct: b.resources ? b.resources.cpuPct : null, memPct: b.resources ? b.resources.memPct : null, activeJobs: b.activeJobs ?? null, browsersOpen: b.browsersOpen ?? null, activeUsers: b.sessionsOpen ?? null, browserInstalled: b.browserInstalled ?? null, liveVideo: b.liveVideo ?? null, uptimeS: b.uptimeS ?? null };
}
