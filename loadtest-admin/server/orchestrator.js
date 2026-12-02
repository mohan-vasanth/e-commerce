import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { Aggregator } from './aggregator.js';
import { summarizeHttp, httpTotal } from './http-summary.js';
import { buildReport } from './report.js';
import { runs, artifactsDb } from './db.js';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { startOffsets, plannedMs as calcPlanned } from './scenarios.js';

const POLL_MS = 1000, SAMPLE_MS = 2000, GRACE_MS = 120000;
function customerFor(d, runId, i) { // unique test customer per session: prevents duplicate orders; never real customer data
  const n = String(i + 1).padStart(4, '0'), dom = d.shop?.emailDomain || 'example.test', c = d.shop?.customer || {};
  return { firstName: c.firstName || 'Load', lastName: c.lastName || `Test${n}`, email: `loadtest+${runId.slice(-9).toLowerCase()}-${n}@${dom}`,
    phone: c.phone || '5550100000', address: c.address || `${i + 1} Test Street`, city: c.city || 'Testville', state: c.state || 'CA', zip: c.zip || '90001', country: c.country || 'US', seq: n };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

async function wfetch(w, p, opts = {}, timeoutMs = 10000) {
  const r = await fetch(w.url + p, { ...opts, headers: { 'content-type': 'application/json', 'x-worker-token': w.token, ...(opts.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

import { classifyWorker, workerView, healthPath } from './worker-health.js';
import { codScenarioAllowed, COD_SCENARIO_ERROR } from '../lib/cod-policy.js';
import { analyzeStorageState, recordCheck } from './sessions.js';
import { authStatus } from '../worker/auth-check.js';

export class Orchestrator extends EventEmitter {
  constructor(cfg, db) {
    super();
    this.cfg = cfg; this.db = db; this.runsDb = runs(db); this.artifacts = artifactsDb(db); this.current = null; this.localWorker = null; this.snapshots = new Map();
  }

  // ---- workers ----
  /** Starts the local browser worker once. Concurrent callers (a run, a discovery and the health panel) share the same start-up instead of each spawning a worker. */
  ensureLocalWorker() {
    if (this.localWorker && this.localWorker.proc.exitCode === null) return Promise.resolve(this.localWorker.w);
    if (!this.localStarting) this.localStarting = this.startLocalWorker().finally(() => { this.localStarting = null; });
    return this.localStarting;
  }

  async startLocalWorker() {
    const token = crypto.randomBytes(24).toString('hex'), port = await freePort();
    const proc = spawn(process.execPath, [path.join(this.cfg.root, 'worker', 'agent.js')], {
      env: { ...process.env, WORKER_TOKEN: token, WORKER_PORT: String(port), WORKER_HOST: '127.0.0.1', WORKER_ALLOWED_HOSTS: this.cfg.allowedHosts.join(','), ...(this.cfg.workerMaxSessions ? { WORKER_MAX_SESSIONS: this.cfg.workerMaxSessions } : {}) },
      stdio: process.env.LT_WORKER_LOG ? 'inherit' : 'ignore', windowsHide: false,
    });
    const w = { id: 'local', kind: 'local', url: `http://127.0.0.1:${port}`, token };
    this.localStartingProc = proc;                       // known to shutdown(), but NOT handed to anyone until it answers
    for (let i = 0; i < 40; i++) {
      try { const r = await wfetch(w, '/health', {}, 1000); if (r.status === 200) { this.localWorker = { proc, w }; this.localStartingProc = null; return w; } } catch { /* starting */ }
      await sleep(250);
    }
    this.localStartingProc = null; proc.kill(); throw new Error('Local browser worker failed to start');
  }

  async resolveWorkers(mode) {
    if (mode === 'distributed') {
      if (!this.cfg.workerUrls.length) throw new Error('Distributed mode needs WORKER_URLS configured');
      return this.cfg.workerUrls.map((url, i) => ({ id: `worker-${i + 1}`, kind: 'remote', url: url.replace(/\/$/, ''), token: this.cfg.workerTokens[i] || this.cfg.workerToken }));
    }
    return [await this.ensureLocalWorker()];
  }

  /** Verifies workers are reachable, have Chromium, and can host the requested sessions. Never starts a run. */
  /** Multi-user COD runs stay locked until ONE user has completed a full COD order + cancellation (PASS) on the same website. */
  codUnlocked(host) {
    const rows = this.db.prepare("SELECT config_json FROM test_runs WHERE target_host=? AND result='PASS' AND status='completed' ORDER BY started_at DESC LIMIT 200").all(host);
    return rows.some((r) => { try { const c = JSON.parse(r.config_json); return c.journey === 'cod' && c.cod && c.cod.mode === 'full' && c.users === 1; } catch { return false; } });
  }
  codGateIssues(d) {
    if (d.journey === 'cod' && !codScenarioAllowed(d.scenario)) return [COD_SCENARIO_ERROR];   // checked again here (preflight and start), not only in validation
    if (d.journey !== 'cod' || !d.accounts || d.accounts.length === 0 || d.users <= 1) return [];
    let host = ''; try { host = new URL(d.targetUrl).hostname; } catch { return []; }
    return this.codUnlocked(host) ? [] : ['Multi-user COD testing is locked. Run ONE user first: it unlocks for this website only after a single-user COD order and cancellation run PASSES.'];
  }

  /** Live check that a saved session is really signed in (one read-only page load on the local worker). Returns { state, reason, evidence } and never throws. */
  async validateSession({ targetUrl, storageState }) {
    try {
      const w = await this.ensureLocalWorker();
      const r = await wfetch(w, '/validate-session', { method: 'POST', body: JSON.stringify({ targetUrl, storageState }) }, 70000);
      if (r.status === 200) return r.body;
      return { state: 'unverified', reason: r.status === 409 ? 'The browser worker is busy with another test or discovery. Try again when it has finished.' : `The sign-in check could not run (${r.body.error || 'HTTP ' + r.status}).`, evidence: [] };
    } catch (e) { return { state: 'unverified', reason: 'The sign-in check could not reach the browser worker.', evidence: [] }; }
  }

  async preflight(d, { sessions = true } = {}) {
    const issues = [...this.codGateIssues(d)], info = [];
    let workers;
    try { workers = await this.resolveWorkers(d.mode); } catch (e) { return { ok: false, issues: [e.message], workers: [] }; }
    let total = 0; const excluded = [];
    for (const w of workers) {
      const t = Date.now(); let res;
      try { const r = await wfetch(w, healthPath(d.mode), {}, 5000); res = { status: r.status, body: r.body, rttMs: Date.now() - t }; }
      catch (e) { res = { error: (e.cause && e.cause.code) || e.message }; }
      const cls = classifyWorker(res); const view = workerView(w, res, cls);
      w.health = cls; w.hostname = view.hostname;
      if (res.body && res.body.capacity) { w.capacity = res.body.capacity; w.resources = res.body.resources; w.browserInstalled = res.body.browserInstalled; }
      if (cls.state === 'no-browser') issues.push(`${w.id}: ${cls.reason}`);
      if (cls.usable) total += w.capacity.max; else excluded.push(`${w.id}: ${cls.reason}`);
      info.push(view);
    }
    // A worker that cannot be used simply adds no capacity. The run goes ahead only if the HEALTHY workers can safely host every browser.
    if (total < d.users) issues.push(`Insufficient browser capacity: ${d.users} sessions requested but the healthy workers can safely host ${total}.${excluded.length ? ` Not usable: ${excluded.join('; ')}.` : ''} Add workers (distributed mode) or reduce users.`);
    try { const r = await fetch(d.targetUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10000) }); info.push({ target: 'reachable', httpStatus: r.status }); }
    catch (e) { issues.push(`Target URL not reachable (${e.cause?.code || e.message})`); }
    // COD with saved sessions: show the sign-in result BEFORE anything starts. A bad session is reported as BLOCKED by the journey itself; here it is a clear warning.
    const sessionInfo = []; const warnings = excluded.length && total >= d.users ? excluded.map((x) => `${x} (not used for this run)`) : [];
    if (sessions && d.journey === 'cod' && issues.length === 0) {
      let host = ''; try { host = new URL(d.targetUrl).hostname; } catch { /* validated elsewhere */ }
      for (const a of (d.accounts || []).filter((x) => x.storageState).slice(0, 5)) {
        const st = analyzeStorageState(a.storageState, host);
        const live = st.state === 'ok' ? await this.validateSession({ targetUrl: d.targetUrl, storageState: a.storageState }) : { state: st.state === 'expired' ? 'not-signed-in' : 'unverified', reason: st.reason, evidence: [] };
        const status = authStatus(live, { expiredCookies: st.expiredCookies, fileState: st.state });
        sessionInfo.push({ account: a.username, fileCheck: st.state, state: live.state, status, reason: live.reason, evidence: live.evidence || [] });
        recordCheck(this.cfg.sessionsDir, `${a.username}.json`, { status, state: live.state, reason: live.reason });
        if (live.state !== 'valid') warnings.push(`Sign-in session "${a.username}" is ${status}: ${live.reason} The COD journey will be BLOCKED and nothing will be ordered.`);
      }
    }
    return { ok: issues.length === 0, issues, warnings, sessions: sessionInfo, checkedAt: new Date().toISOString(), workers: info, totalCapacity: total, _workers: workers };
  }

  // ---- run lifecycle ----
  get active() { return this.current && !this.current.finished; }

  async start(d) {
    if (this.active) { const e = new Error('A test is already running'); e.status = 409; throw e; }
    if (this.discovery && this.discovery.active) { const e = new Error('A site discovery is running; wait for it to finish'); e.status = 409; throw e; }
    const gate = this.codGateIssues(d); if (gate.length) { const e = new Error(gate.join('; ')); e.status = 400; e.issues = gate; throw e; }
    this.current = { finished: false, starting: true }; // lock immediately (prevents duplicate concurrent starts)
    try {
      const pf = await this.preflight(d, { sessions: false });   // capacity is re-checked right now; the sign-in check ran in the dialog and the journey verifies it again
      if (!pf.ok) { const e = new Error(pf.issues.join('; ')); e.status = 422; e.issues = pf.issues; throw e; }
      const id = `T-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
      const rampMs = Math.round(d.rampUpMinutes * 60000), durationMs = Math.round(d.durationMinutes * 60000), timeoutMs = d.timeoutSeconds * 1000;
      const url = new URL(d.targetUrl);
      const config = { // credential-free view stored in DB / reports
        journey: d.journey || 'login', scenario: d.scenario || 'custom', targetUrl: d.targetUrl, mode: d.mode, users: d.users, rampUpMinutes: d.rampUpMinutes, durationMinutes: d.durationMinutes, timeoutSeconds: d.timeoutSeconds,
        loginMode: d.loginMode || 'password', otpSelector: d.otpSelector || '', otpSubmitSelector: d.otpSubmitSelector || '', signedOutSelector: d.signedOutSelector || '', loginUrl: d.loginUrl || '', loginPath: d.loginPath || '', authenticatedPath: d.authenticatedPath || '', usernameSelector: d.usernameSelector || '', passwordSelector: d.passwordSelector || '',
        submitSelector: d.submitSelector || '', successSelector: d.successSelector || '', failureSelector: d.failureSelector || '', accountsProvided: d.accounts.length, recording: d.recording, recordSample: d.recording === 'sample' ? d.recordSample : undefined, liveView: d.liveView,
        ...(d.journey === 'cod' ? { cod: { ...(d.cod || {}), mode: (d.accounts || []).length ? 'full' : 'readiness' }, shop: { depth: 'cod' } } : {}),
        ...(d.journey === 'evidence' ? { evidence: d.evidence, shop: { depth: 'evidence' } } : {}),
        ...(d.journey === 'shopping' ? { shop: { ...d.shop, paymentFields: (d.shop.paymentFields || []).map((f) => ({ selector: f.selector, value: '***' })) }, sandboxConfirmed: !!d.sandboxConfirmed } : {}),
      };
      const workers = pf._workers.filter((w) => w.health && w.health.usable).map((w) => ({ ...w, assigned: 0, cap: w.capacity.max, cursor: 0, rcursor: 0, done: false, failures: 0, sessions: [], ids: new Set(), jOk: 0, jFail: 0, lastOkAt: Date.now(), rttMs: null }));
      const recordN = d.recording === 'all' ? d.users : d.recording === 'sample' ? Math.min(d.recordSample, d.users) : 0;
      const limits = { ...this.cfg.thresholdLimits, ...(d.thresholdLimits || {}) };
      const offsets = startOffsets(d.scenario || 'custom', d.users, rampMs, { stepSize: limits.stepSize });
      // weighted spread so every worker ramps up in step
      for (let i = 0; i < d.users; i++) {
        const w = workers.filter((x) => x.assigned < x.cap).sort((a, b) => a.assigned / a.cap - b.assigned / b.cap)[0];
        w.assigned++; w.ids.add(`u${String(i + 1).padStart(4, '0')}`);
        w.sessions.push({ id: `u${String(i + 1).padStart(4, '0')}`, index: i, username: d.accounts[i]?.username || '', password: d.accounts[i]?.password || '', ...(d.accounts[i]?.storageState ? { storageState: d.accounts[i].storageState } : {}), ...(d.accounts[i]?.sessionFile ? { sessionFile: d.accounts[i].sessionFile } : {}), startOffsetMs: offsets[i], record: i < recordN, customer: customerFor(d, id, i) });
      }
      const run = {
        id, config, users: d.users, mode: d.mode, status: 'running', startedAt: new Date().toISOString(), t0: Date.now(), endedAt: null, durationS: null,
        plannedMs: calcPlanned(d.scenario, rampMs, durationMs), timeoutMs, agg: new Aggregator(['shopping', 'evidence', 'cod'].includes(d.journey) ? 'shopping' : 'login'), workers, resources: {}, procs: {}, reqLog: [], reqDropped: 0, httpSnaps: {}, lastHttp: { n: 0, t: Date.now() }, stopRequested: false, finished: false, error: null, scenario: d.scenario || 'custom', limits, threshold: null,
      };
      this.current = run;
      this.runsDb.insert({ id, testType: d.scenario || 'custom', mode: d.mode, users: d.users, status: 'running', targetHost: url.hostname, startedAt: run.startedAt, config });
      const jobCfg = { runId: id, cloudflare: { waitMs: this.cfg.cloudflareWaitSeconds * 1000, manual: d.mode === 'headed', manualMs: this.cfg.cloudflareManualMinutes * 60000 }, cod: { ...(d.cod || {}), scenario: d.scenario, readiness: (d.accounts || []).length === 0, fullApproved: (d.accounts || []).length > 0 && !!d.cod && d.cod.stagingApproved === true }, evidence: d.evidence, evidenceLevel: d.users > 50 ? 'key' : 'all', recording: d.recording, liveView: d.liveView, loginMode: d.loginMode, otpSelector: d.otpSelector, otpSubmitSelector: d.otpSubmitSelector, signedOutSelector: d.signedOutSelector, journey: d.journey || 'login', shop: d.shop, thinkTimeMs: 1000, targetUrl: d.targetUrl, mode: d.mode === 'headed' ? 'headed' : 'headless', rampUpMs: rampMs + (d.scenario === 'spike' ? 5000 : 0), durationMs, timeoutMs,
        loginPath: d.loginUrl || d.loginPath || '', authenticatedPath: d.authenticatedPath || '', usernameSelector: d.usernameSelector, passwordSelector: d.passwordSelector,
        submitSelector: d.submitSelector, successSelector: d.successSelector, failureSelector: d.failureSelector };
      try {
        for (const w of workers) {
          const r = await wfetch(w, '/jobs', { method: 'POST', body: JSON.stringify({ runId: id, config: jobCfg, sessions: w.sessions }) }, 30000);
          if (r.status !== 202) throw new Error(`${w.id} rejected job: ${r.body.error || r.status}`);
          w.sessions = null; // drop credentials from orchestrator memory once dispatched
        }
      } catch (err) {
        await this.stopWorkers(run);
        await this.finish(run, 'failed', err.message);
        const e = new Error(err.message); e.status = 502; throw e;
      }
      this.loop(run); // background
      return { id };
    } catch (err) { if (this.current && this.current.starting) this.current = null; throw err; }
  }

  async stopWorkers(run) {
    await Promise.all(run.workers.map((w) => wfetch(w, `/jobs/${run.id}/stop`, { method: 'POST' }, 10000).catch(() => {})));
  }

  async stop(id) {
    const run = this.current;
    if (!run || run.id !== id || run.finished) { const e = new Error('No active test with this id'); e.status = 404; throw e; }
    run.stopRequested = true; run.status = 'stopping'; this.runsDb.setStatus(id, 'stopping');
    await this.stopWorkers(run);
    return { stopping: true };
  }

  /** When a run is terminated for exceeding its maximum runtime. In Visible windows mode an authorized tester may be given up to CLOUDFLARE_MANUAL_MINUTES to tick a human-verification
   *  check by hand (two waits allowed, e.g. sign-in and checkout): that time must not count against the limit, or the run is killed while it is correctly waiting for the person. */
  deadlineFor(run) {
    const manualAllowanceMs = run.mode === 'headed' ? 2 * this.cfg.cloudflareManualMinutes * 60000 : 0;
    return run.t0 + run.plannedMs + run.timeoutMs + GRACE_MS + manualAllowanceMs;
  }

  async loop(run) {
    let lastSample = 0;
    const deadline = this.deadlineFor(run);
    try {
      for (;;) {
        await sleep(POLL_MS);
        for (const w of run.workers.filter((x) => !x.done)) {
          try {
            const tPoll = Date.now(); const { status, body } = await wfetch(w, `/jobs/${run.id}/events?since=${w.cursor}&rseq=${w.rcursor || 0}`, {}, 8000);
            if (status !== 200) throw new Error(`HTTP ${status}`);
            w.failures = 0; w.lastOkAt = Date.now(); w.rttMs = w.lastOkAt - tPoll; w.cursor = body.next; body.events.forEach((e) => { run.agg.ingest(e); this.tally(w, e); });
            if (body.requests && body.requests.length && body.requests[0].seq > (w.rcursor || 0) + 1) run.reqDropped += body.requests[0].seq - (w.rcursor || 0) - 1;   // the recent-request window moved past entries before we polled: counters stay exact, the table is a window
            if (body.requests && body.requests.length) { for (const r of body.requests) run.reqLog.push({ ...r, w: w.id }); if (run.reqLog.length > 5000) run.reqLog.splice(0, run.reqLog.length - 5000); } w.rcursor = body.rnext || w.rcursor || 0; if (body.procs) run.procs[w.id] = body.procs;
            run.resources[w.id] = body.resources; if (body.http) run.httpSnaps[w.id] = body.http; if (body.done) w.done = true;
          } catch {
            if (++w.failures >= 5) { // worker is gone: account for the sessions it can no longer report
              w.done = true; w.lost = true;
              const missing = w.assigned - [...run.agg.loggedIn, ...run.agg.failedLogin].filter((s) => w.ids.has(s)).length;
              run.agg.cat.worker_lost += Math.max(1, missing);
              run.agg.errors.push({ t: Date.now(), category: 'worker_lost', step: 'worker', message: `${w.id} stopped responding` });
            }
          }
        }
        await this.checkThreshold(run);
        const now = Date.now();
        if (now - lastSample >= SAMPLE_MS) {
          lastSample = now;
          const rs = Object.values(run.resources).filter(Boolean);
          const tot = httpTotal(run.httpSnaps), rps = (tot - run.lastHttp.n) / Math.max(0.5, (now - run.lastHttp.t) / 1000); run.lastHttp = { n: tot, t: now };
          run.agg.sample(now, { cpuPct: rs.length ? Math.max(...rs.map((r) => r.cpuPct ?? 0)) : null, memPct: rs.length ? Math.max(...rs.map((r) => r.memPct ?? 0)) : null, rps: Math.round(rps * 10) / 10 });
          this.emit('update', run.id, this.snapshot(run));
        }
        if (run.workers.every((w) => w.done)) break;
        if (now > deadline) { run.error = 'Test exceeded its maximum allowed runtime and was terminated'; await this.stopWorkers(run); await sleep(2000); break; }
      }
      const lost = run.workers.some((w) => w.lost);
      await this.finish(run, run.error ? 'failed' : run.stopRequested ? 'stopped' : lost ? 'failed' : 'completed', run.error || (lost ? 'A worker was lost' : null));
    } catch (err) { await this.finish(run, 'failed', err.message); }
  }

  /** Threshold test: stop adding users (and end the test) the moment a limit is crossed; remember the last stable level. */
  async checkThreshold(run) {
    if (run.scenario !== 'threshold' || run.threshold || run.stopRequested) return;
    const a = run.agg, L = run.limits, shop = a.mode === 'shopping';
    const ok = shop ? a.journeysOk : a.loggedIn.size, bad = shop ? a.journeysFailed : a.failedLogin.size, n = ok + bad;
    const recent = a.pageLoadWarm.slice(-L.window); // ignores each user's first page load (browser cold start) so start-up cost never looks like site strain
    const sorted = [...recent].sort((x, y) => x - y), p95 = sorted.length >= 15 ? sorted[Math.ceil(0.95 * sorted.length) - 1] : null;
    const crashes = a.cat.browser_crash + a.browserDisconnects;
    let reason = null;
    if (n >= L.minResults && (bad / n) * 100 > L.failurePct) reason = `more than ${L.failurePct}% of users failed (${bad} of ${n})`;
    else if (p95 != null && p95 > L.p95Ms) reason = `page loads became slow (recent P95 ${p95} ms, limit ${L.p95Ms} ms)`;
    else if (crashes >= L.crashes) reason = `${crashes} browser crash(es) (the test machine may be overloaded, so this may not be your site)`;
    if (!reason) return;
    const launched = a.started.size, stable = Math.max(0, Math.floor((launched - 1) / L.stepSize) * L.stepSize);
    run.threshold = { hit: true, reason, launchedUsers: launched, stableUsers: stable, maxUsers: run.users, stepSize: L.stepSize, limits: L,
      summary: stable > 0 ? `Your site handled about ${stable} users. At ${launched} users it showed strain: ${reason}.` : `The limit was already reached at the first step (${launched} users): ${reason}.` };
    await Promise.all(run.workers.map((w) => wfetch(w, `/jobs/${run.id}/halt`, { method: 'POST' }, 5000).catch(() => {})));
    await this.stopWorkers(run); // end the test now; the result is a completed Threshold test, not a user stop
  }

  snapshot(run) {
    const s = run.agg.snapshot(), now = run.finished ? Date.parse(run.endedAt) : Date.now();
    const elapsed = Math.max(0, now - run.t0);
    return {
      id: run.id, status: run.status, mode: run.mode, users: run.users, startedAt: run.startedAt, endedAt: run.endedAt, error: run.error, config: run.config,
      elapsedS: Math.round(elapsed / 1000), plannedS: Math.round(run.plannedMs / 1000), progressPct: run.finished ? 100 : Math.min(99, Math.round((elapsed / run.plannedMs) * 100)),
      threshold: run.threshold || (run.scenario === 'threshold' ? { hit: false, maxUsers: run.users, stepSize: run.limits.stepSize, limits: run.limits, summary: run.finished ? `No limit found up to ${run.agg.started.size} users: every step stayed within the limits.` : 'Adding users step by step...' } : null),
      ...s, http: summarizeHttp(run.httpSnaps, Math.max(1, elapsed / 1000)), navigations: run.agg.pageLoad.length, series: run.agg.series,
      procs: { browsers: Object.values(run.procs).reduce((n, x) => n + (x.browsers || 0), 0), sessionsOpen: Object.values(run.procs).reduce((n, x) => n + (x.sessionsOpen || 0), 0) },
      workers: run.workers.map((w) => ({ id: w.id, kind: w.kind, hostname: w.hostname || null, assigned: w.assigned, capacity: w.cap, lost: !!w.lost, state: w.lost ? 'lost' : w.done ? 'finished' : w.failures > 0 ? 'degraded' : 'running', failures: w.failures, lastSeenMs: run.finished ? null : Date.now() - w.lastOkAt, rttMs: w.rttMs,
        requests: run.httpSnaps[w.id] && run.httpSnaps[w.id].target ? run.httpSnaps[w.id].target.requests : 0, sessionsOpen: run.procs[w.id] ? run.procs[w.id].sessionsOpen : null, journeysOk: w.jOk, journeysFailed: w.jFail, browsers: run.procs[w.id] ? run.procs[w.id].browsers : null, cpuPct: run.resources[w.id]?.cpuPct ?? null, memPct: run.resources[w.id]?.memPct ?? null })),
    };
  }

  async finish(run, status, error) {
    if (run.finished) return;
    (this.reqLogs ||= new Map()).set(run.id, run.reqLog); if (this.reqLogs.size > 10) this.reqLogs.delete(this.reqLogs.keys().next().value);
    run.status = status; run.error = error || null; run.finished = true;
    run.endedAt = new Date().toISOString(); run.durationS = Math.round((Date.parse(run.endedAt) - run.t0) / 1000);
    run.evidenceData = await this.collectEvidence(run);
    await this.collectArtifacts(run);   // sessions, recordings and evidence are stored BEFORE the run is reported as finished
    const snap = this.snapshot(run);
    const view = { id: run.id, status, error: run.error, users: run.threshold ? run.agg.started.size : run.users, config: run.config, startedAt: run.startedAt, endedAt: run.endedAt, durationS: run.durationS,
      workers: run.workers.map((w) => ({ id: w.id, kind: w.kind, assigned: w.assigned })), snapshot: snap,
      evidence: run.evidenceData ? run.evidenceData.users : null, evidenceEmbed: run.evidenceData ? run.evidenceData.embed : null, cloudflare: run.agg.cloudflareFull() };
    const rep = buildReport(view, this.cfg.thresholds);
    snap.result = rep.evaluation.result; snap.checks = rep.evaluation.checks; snap.findings = rep.json.findings;
    this.snapshots.set(run.id, snap);
    this.runsDb.finish(run.id, {
      status, result: rep.evaluation.result, endedAt: run.endedAt, durationS: run.durationS, successful: snap.counts.successful, failed: snap.counts.failed, crashes: snap.counts.crashes,
      avgPageLoadMs: snap.pageLoad.avg, avgLoginMs: snap.login.avg, reportJson: JSON.stringify(rep.json), reportHtml: rep.html, error: run.error,
    });
    this.emit('update', run.id, snap);
    await Promise.all(run.workers.map((w) => wfetch(w, `/jobs/${run.id}`, { method: 'DELETE' }, 5000).catch(() => {})));
  }

  /** Download every user's screenshot evidence from the workers into data/evidence/<run>/<user>/ (kept per run and per user, never mixed). */
  async collectEvidence(run) {
    if (!run.config || !['evidence', 'cod'].includes(run.config.journey)) return null;
    const users = [], embed = {}; let total = 0, embedBytes = 0; const cap = this.cfg.maxEvidenceMb * 1048576;
    for (const w of run.workers) {
      if (w.lost) continue;
      try {
        const r = await wfetch(w, `/jobs/${run.id}/evidence`, {}, 20000);
        for (const man of r.body.users || []) {
          man.workerId = w.id;
          const dir = this.evidenceFolder(run.id, man); fs.mkdirSync(dir, { recursive: true });
          for (const sh of man.screenshots || []) {
            if (total + sh.size > cap) { sh.skipped = 'evidence size limit reached'; continue; }
            try {
              const resp = await fetch(`${w.url}/jobs/${run.id}/evidence/${man.sessionId}/${sh.file}`, { headers: { 'x-worker-token': w.token }, signal: AbortSignal.timeout(30000) });
              if (!resp.ok) { sh.skipped = `download failed (HTTP ${resp.status})`; continue; }
              const buf = Buffer.from(await resp.arrayBuffer()); fs.writeFileSync(path.join(dir, sh.file), buf); total += buf.length; sh.size = buf.length;
              if (embedBytes + buf.length < (man.journey === 'cod' ? 14 : 6) * 1048576) { embed[`${man.sessionId}/${sh.file}`] = `data:image/${sh.file.endsWith('.png') ? 'png' : 'jpeg'};base64,${buf.toString('base64')}`; embedBytes += buf.length; }
            } catch { sh.skipped = 'download failed'; }
          }
          man.worker = w.id; users.push(man);
          if (man.journey === 'cod') { try { fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify(man, null, 2)); } catch { /* best effort */ } }
        }
      } catch { /* worker gone: its users have no evidence, and the report says so */ }
    }
    users.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    return { users, embed };
  }

  /** COD evidence lives at test-results/run-<runId>/user-<userId>/ ; the other evidence journey keeps its own folder. */
  evidenceFolder(runId, man) { return man.journey === 'cod' ? path.join(this.cfg.testResultsDir, `run-${runId}`, `user-${man.sessionId}`) : path.join(this.cfg.evidenceDir, runId, man.sessionId); }
  evidence(id) { const a = this.artifacts.get(id); return a ? a.evidence : null; }
  evidencePath(id, sid, file) {
    const ev = this.evidence(id); const man = ev && ev.find((m) => m.sessionId === sid);
    if (!man || !man.screenshots.some((x) => x.file === file && !x.skipped)) return null;
    const p = path.join(this.evidenceFolder(id, man), file); return fs.existsSync(p) ? p : null;
  }

  /** Keep each session's final state and download recordings from the workers before they clean up. */
  async collectArtifacts(run) {
    const sessions = [], recs = []; let total = 0; const cap = this.cfg.maxRecordingMb * 1048576;
    for (const w of run.workers) {
      if (w.lost) continue;
      try { const r = await wfetch(w, `/jobs/${run.id}/sessions`, {}, 8000); sessions.push(...(r.body.sessions || []).map((x) => ({ ...x, live: false }))); } catch { /* worker gone */ }
      try {
        const r = await wfetch(w, `/jobs/${run.id}/recordings`, {}, 8000);
        for (const rec of r.body.recordings || []) {
          if (total + rec.size > cap) { recs.push({ ...rec, skipped: 'recording size limit reached' }); continue; }
          const dir = path.join(this.cfg.recordingsDir, run.id); fs.mkdirSync(dir, { recursive: true });
          const resp = await fetch(`${w.url}/jobs/${run.id}/recordings/${rec.file}`, { headers: { 'x-worker-token': w.token }, signal: AbortSignal.timeout(120000) });
          if (!resp.ok) { if (process.env.LT_WORKER_LOG) console.error('recording download HTTP', resp.status, rec.file); continue; }
          await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(path.join(dir, rec.file)));
          total += rec.size; recs.push({ ...rec, worker: w.id });
        }
      } catch (e) { if (process.env.LT_WORKER_LOG) console.error('recording download failed:', e); /* recordings are best effort */ }
    }
    const seen = new Set(sessions.map((x) => x.id));
    for (const w of run.workers) for (const id of w.ids) if (!seen.has(id)) sessions.push({ id, status: 'not-started', section: '', action: '', error: null, url: '' });
    this.artifacts.save(run.id, sessions, recs, run.evidenceData ? run.evidenceData.users : null);
  }

  /** Live or final per-session status for the monitoring view. */
  async sessionList(id, { status, q, limit = 200, offset = 0 } = {}) {
    let all;
    if (this.current && this.current.id === id && !this.current.finished) {
      const run = this.current; all = [];
      await Promise.all(run.workers.map(async (w) => {
        try { const r = await wfetch(w, `/jobs/${id}/sessions`, {}, 5000); all.push(...(r.body.sessions || [])); } catch { /* worker busy */ }
      }));
      const seen = new Set(all.map((x) => x.id));
      for (const w of run.workers) for (const sid of w.ids) if (!seen.has(sid)) all.push({ id: sid, status: 'waiting', section: '', action: 'Waiting for its turn to join', error: null, url: '' });
    } else { const a = this.artifacts.get(id); if (!a) return null; all = a.sessions; }
    all.sort((x, y) => x.id.localeCompare(y.id));
    const counts = all.reduce((m, x) => { m[x.status] = (m[x.status] || 0) + 1; return m; }, {});
    let list = all;
    if (status && status !== 'all') list = list.filter((x) => x.status === status);
    if (q) list = list.filter((x) => `${x.id} ${x.url} ${x.section} ${x.action} ${x.error || ''}`.toLowerCase().includes(String(q).toLowerCase()));
    return { total: all.length, counts, filtered: list.length, sessions: list.slice(offset, offset + limit), live: !!(this.current && this.current.id === id && !this.current.finished) };
  }

  /** Authenticated proxy of one session's live WebM video from the worker that runs it. */
  async liveProxy(id, sid, res) {
    const run = this.current;
    if (!run || run.id !== id || run.finished) return res.status(404).json({ error: 'Live video is only available while the test is running' });
    const w = run.workers.find((x) => x.ids.has(sid));
    if (!w) return res.status(404).json({ error: 'Unknown session' });
    const ac = new AbortController(); res.on('close', () => ac.abort());
    try {
      const r = await fetch(`${w.url}/jobs/${id}/live/${sid}`, { headers: { 'x-worker-token': w.token }, signal: ac.signal });
      if (!r.ok) { const b = await r.json().catch(() => ({})); return res.status(r.status).json({ error: b.error || 'Live video unavailable' }); }
      res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store' });
      Readable.fromWeb(r.body).on('error', () => res.end()).pipe(res);
    } catch (e) { if (!res.headersSent) res.status(502).json({ error: 'Live video unavailable' }); else res.end(); }
  }


  /** Per-worker journey progress, counted from the events that worker really sent. */
  tally(w, e) {
    if (e.type === 'journey_ok' || e.type === 'login_ok' || (e.type === 'cod_done' && e.verdict === 'PASS')) w.jOk++;
    else if (e.type === 'journey_failed' || e.type === 'failed' || (e.type === 'cod_done' && e.verdict === 'FAIL')) w.jFail++;
  }

  /** Live health of every configured worker (local and remote). Never includes tokens. */
  async workerHealth({ mode = 'headless' } = {}) {
    const targets = this.cfg.workerUrls.length ? await this.resolveWorkers('distributed') : [];
    try { targets.unshift(await this.ensureLocalWorker()); } catch { /* local worker could not start: reported below */ }
    return Promise.all(targets.map(async (w) => {
      const t = Date.now(); let res;
      try { const r = await wfetch(w, healthPath(mode), {}, 5000); res = { status: r.status, body: r.body, rttMs: Date.now() - t }; } catch (e) { res = { error: (e.cause && e.cause.code) || e.message }; }
      return workerView(w, res, classifyWorker(res));
    }));
  }

  /** Cloudflare verification results with their diagnostics and screenshots (live, or from the saved report). */
  cloudflareList(id, storedReportJson) {
    if (this.current && this.current.id === id) return this.current.agg.cloudflareFull();
    try { return (JSON.parse(storedReportJson || 'null') || {}).cloudflare || []; } catch { return []; }
  }

  /** Recent real browser requests (live or after the run) for the API monitor. Method, path and status only: never headers, cookies, tokens or bodies. */
  requestList(id, { user, status, q, failedOnly, limit = 200 } = {}) {
    const dropped = this.current && this.current.id === id ? this.current.reqDropped : 0;
    const log = this.current && this.current.id === id ? this.current.reqLog : (this.reqLogs && this.reqLogs.get(id));
    if (!log) return null;
    const scrub = (p) => String(p).replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '***').replace(/[A-Za-z0-9_-]{40,}/g, '***');
    let list = log.filter((r) => r.target !== false);
    if (user) list = list.filter((r) => r.sid === user);
    if (status) { const st = String(status); list = list.filter((r) => (/^\dxx$/i.test(st) ? String(r.status).startsWith(st[0]) : st === 'failed' ? !r.ok : String(r.status) === st)); }
    if (failedOnly) list = list.filter((r) => !r.ok);
    if (q) list = list.filter((r) => `${r.method} ${r.path}`.toLowerCase().includes(String(q).toLowerCase()));
    return { total: log.length, dropped, matched: list.length, failedInLog: log.filter((r) => !r.ok && r.target !== false).length, requests: list.slice(-Math.min(500, limit)).reverse().map((r) => ({ seq: r.seq, t: r.t, user: r.sid, method: r.method, path: scrub(r.path), status: r.status, ms: r.ms, ok: r.ok, type: r.type })),
      note: 'Requests made by the real browsers to the site under test (pages, scripts, API calls). This is a rolling window of recent requests; the totals in the metrics are exact. Headers, cookies, tokens and bodies are never recorded.' };
  }

  /** One user's current page as a screenshot, from the worker that runs it. */
  async snapshotProxy(id, sid, res) {
    const run = this.current;
    if (!run || run.id !== id || run.finished) return res.status(404).json({ error: 'Screenshots are only available while the test is running' });
    const w = run.workers.find((x) => x.ids.has(sid)); if (!w) return res.status(404).json({ error: 'Unknown session' });
    try {
      const r = await fetch(`${w.url}/jobs/${id}/snapshot/${sid}`, { headers: { 'x-worker-token': w.token }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) { const b = await r.json().catch(() => ({})); return res.status(r.status).json({ error: b.error || 'Screenshot unavailable' }); }
      res.set({ 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-captured-at': r.headers.get('x-captured-at') || String(Date.now()) }).send(Buffer.from(await r.arrayBuffer()));
    } catch { res.status(502).json({ error: 'Screenshot unavailable' }); }
  }

  recordings(id) { const a = this.artifacts.get(id); return a ? a.recordings : null; }
  recordingPath(id, file) {
    const a = this.artifacts.get(id); const rec = a && a.recordings.find((r) => r.file === file && !r.skipped);
    if (!rec) return null;
    const p = path.join(this.cfg.recordingsDir, id, file); return fs.existsSync(p) ? p : null;
  }

  status(id) {
    if (this.current && this.current.id === id) return this.current.finished ? this.snapshots.get(id) : this.snapshot(this.current);
    return this.snapshots.get(id) || null;
  }

  async shutdown() {
    if (this.active && this.current.workers) { this.current.stopRequested = true; await this.stopWorkers(this.current); }
    if (this.localStartingProc) this.localStartingProc.kill();
    if (this.localWorker) this.localWorker.proc.kill();
  }
}
