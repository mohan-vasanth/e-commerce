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

export class Orchestrator extends EventEmitter {
  constructor(cfg, db) {
    super();
    this.cfg = cfg; this.runsDb = runs(db); this.artifacts = artifactsDb(db); this.current = null; this.localWorker = null; this.snapshots = new Map();
  }

  // ---- workers ----
  async ensureLocalWorker() {
    if (this.localWorker && this.localWorker.proc.exitCode === null) return this.localWorker.w;
    const token = crypto.randomBytes(24).toString('hex'), port = await freePort();
    const proc = spawn(process.execPath, [path.join(this.cfg.root, 'worker', 'agent.js')], {
      env: { ...process.env, WORKER_TOKEN: token, WORKER_PORT: String(port), WORKER_HOST: '127.0.0.1', WORKER_ALLOWED_HOSTS: this.cfg.allowedHosts.join(','), ...(this.cfg.workerMaxSessions ? { WORKER_MAX_SESSIONS: this.cfg.workerMaxSessions } : {}) },
      stdio: process.env.LT_WORKER_LOG ? 'inherit' : 'ignore', windowsHide: false,
    });
    const w = { id: 'local', kind: 'local', url: `http://127.0.0.1:${port}`, token };
    this.localWorker = { proc, w };
    for (let i = 0; i < 40; i++) { try { const r = await wfetch(w, '/health', {}, 1000); if (r.status === 200) return w; } catch { /* starting */ } await sleep(250); }
    proc.kill(); throw new Error('Local browser worker failed to start');
  }

  async resolveWorkers(mode) {
    if (mode === 'distributed') {
      if (!this.cfg.workerUrls.length) throw new Error('Distributed mode needs WORKER_URLS configured');
      return this.cfg.workerUrls.map((url, i) => ({ id: `worker-${i + 1}`, kind: 'remote', url: url.replace(/\/$/, ''), token: this.cfg.workerToken }));
    }
    return [await this.ensureLocalWorker()];
  }

  /** Verifies workers are reachable, have Chromium, and can host the requested sessions. Never starts a run. */
  async preflight(d) {
    const issues = [], info = [];
    let workers;
    try { workers = await this.resolveWorkers(d.mode); } catch (e) { return { ok: false, issues: [e.message], workers: [] }; }
    let total = 0;
    for (const w of workers) {
      try {
        const { status, body } = await wfetch(w, `/health?mode=${d.mode === 'headed' ? 'headed' : 'headless'}&journey=${d.journey || 'login'}`, {}, 5000);
        if (status !== 200) throw new Error(`HTTP ${status}`);
        w.capacity = body.capacity; w.resources = body.resources; w.browserInstalled = body.browserInstalled;
        if (!body.browserInstalled) issues.push(`${w.id}: Playwright Chromium not installed (npx playwright install chromium)`);
        else total += body.capacity.max;
        info.push({ id: w.id, kind: w.kind, maxSessions: body.capacity.max, cpus: body.capacity.cpus, freeMb: body.capacity.freeMb, cpuPct: body.resources.cpuPct, memPct: body.resources.memPct });
      } catch (e) { issues.push(`${w.id}: unreachable (${e.message})`); }
    }
    if (total < d.users) issues.push(`Insufficient browser capacity: ${d.users} sessions requested but workers can safely host ${total}. Add workers (distributed mode) or reduce users.`);
    try { const r = await fetch(d.targetUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10000) }); info.push({ target: 'reachable', httpStatus: r.status }); }
    catch (e) { issues.push(`Target URL not reachable (${e.cause?.code || e.message})`); }
    return { ok: issues.length === 0, issues, workers: info, totalCapacity: total, _workers: workers };
  }

  // ---- run lifecycle ----
  get active() { return this.current && !this.current.finished; }

  async start(d) {
    if (this.active) { const e = new Error('A test is already running'); e.status = 409; throw e; }
    if (this.discovery && this.discovery.active) { const e = new Error('A site discovery is running; wait for it to finish'); e.status = 409; throw e; }
    this.current = { finished: false, starting: true }; // lock immediately (prevents duplicate concurrent starts)
    try {
      const pf = await this.preflight(d);
      if (!pf.ok) { const e = new Error(pf.issues.join('; ')); e.status = 422; e.issues = pf.issues; throw e; }
      const id = `T-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
      const rampMs = Math.round(d.rampUpMinutes * 60000), durationMs = Math.round(d.durationMinutes * 60000), timeoutMs = d.timeoutSeconds * 1000;
      const url = new URL(d.targetUrl);
      const config = { // credential-free view stored in DB / reports
        journey: d.journey || 'login', scenario: d.scenario || 'custom', targetUrl: d.targetUrl, mode: d.mode, users: d.users, rampUpMinutes: d.rampUpMinutes, durationMinutes: d.durationMinutes, timeoutSeconds: d.timeoutSeconds,
        loginMode: d.loginMode || 'password', otpSelector: d.otpSelector || '', otpSubmitSelector: d.otpSubmitSelector || '', signedOutSelector: d.signedOutSelector || '', loginUrl: d.loginUrl || '', loginPath: d.loginPath || '', authenticatedPath: d.authenticatedPath || '', usernameSelector: d.usernameSelector || '', passwordSelector: d.passwordSelector || '',
        submitSelector: d.submitSelector || '', successSelector: d.successSelector || '', failureSelector: d.failureSelector || '', accountsProvided: d.accounts.length, recording: d.recording, recordSample: d.recording === 'sample' ? d.recordSample : undefined, liveView: d.liveView,
        ...(d.journey === 'shopping' ? { shop: { ...d.shop, paymentFields: (d.shop.paymentFields || []).map((f) => ({ selector: f.selector, value: '***' })) }, sandboxConfirmed: !!d.sandboxConfirmed } : {}),
      };
      const workers = pf._workers.filter((w) => w.browserInstalled).map((w) => ({ ...w, assigned: 0, cap: w.capacity.max, cursor: 0, done: false, failures: 0, sessions: [], ids: new Set() }));
      const recordN = d.recording === 'all' ? d.users : d.recording === 'sample' ? Math.min(d.recordSample, d.users) : 0;
      const limits = { ...this.cfg.thresholdLimits, ...(d.thresholdLimits || {}) };
      const offsets = startOffsets(d.scenario || 'custom', d.users, rampMs, { stepSize: limits.stepSize });
      // weighted spread so every worker ramps up in step
      for (let i = 0; i < d.users; i++) {
        const w = workers.filter((x) => x.assigned < x.cap).sort((a, b) => a.assigned / a.cap - b.assigned / b.cap)[0];
        w.assigned++; w.ids.add(`u${String(i + 1).padStart(4, '0')}`);
        w.sessions.push({ id: `u${String(i + 1).padStart(4, '0')}`, index: i, username: d.accounts[i]?.username || '', password: d.accounts[i]?.password || '', startOffsetMs: offsets[i], record: i < recordN, customer: customerFor(d, id, i) });
      }
      const run = {
        id, config, users: d.users, mode: d.mode, status: 'running', startedAt: new Date().toISOString(), t0: Date.now(), endedAt: null, durationS: null,
        plannedMs: calcPlanned(d.scenario, rampMs, durationMs), timeoutMs, agg: new Aggregator(d.journey === 'shopping' ? 'shopping' : 'login'), workers, resources: {}, httpSnaps: {}, lastHttp: { n: 0, t: Date.now() }, stopRequested: false, finished: false, error: null, scenario: d.scenario || 'custom', limits, threshold: null,
      };
      this.current = run;
      this.runsDb.insert({ id, testType: d.scenario || 'custom', mode: d.mode, users: d.users, status: 'running', targetHost: url.hostname, startedAt: run.startedAt, config });
      const jobCfg = { recording: d.recording, liveView: d.liveView, loginMode: d.loginMode, otpSelector: d.otpSelector, otpSubmitSelector: d.otpSubmitSelector, signedOutSelector: d.signedOutSelector, journey: d.journey || 'login', shop: d.shop, thinkTimeMs: 1000, targetUrl: d.targetUrl, mode: d.mode === 'headed' ? 'headed' : 'headless', rampUpMs: rampMs + (d.scenario === 'spike' ? 5000 : 0), durationMs, timeoutMs,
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

  async loop(run) {
    let lastSample = 0;
    const deadline = run.t0 + run.plannedMs + run.timeoutMs + GRACE_MS;
    try {
      for (;;) {
        await sleep(POLL_MS);
        for (const w of run.workers.filter((x) => !x.done)) {
          try {
            const { status, body } = await wfetch(w, `/jobs/${run.id}/events?since=${w.cursor}`, {}, 8000);
            if (status !== 200) throw new Error(`HTTP ${status}`);
            w.failures = 0; w.cursor = body.next; body.events.forEach((e) => run.agg.ingest(e));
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
      workers: run.workers.map((w) => ({ id: w.id, kind: w.kind, assigned: w.assigned, lost: !!w.lost, cpuPct: run.resources[w.id]?.cpuPct ?? null, memPct: run.resources[w.id]?.memPct ?? null })),
    };
  }

  async finish(run, status, error) {
    if (run.finished) return;
    run.status = status; run.error = error || null; run.finished = true;
    run.endedAt = new Date().toISOString(); run.durationS = Math.round((Date.parse(run.endedAt) - run.t0) / 1000);
    const snap = this.snapshot(run);
    const view = { id: run.id, status, error: run.error, users: run.threshold ? run.agg.started.size : run.users, config: run.config, startedAt: run.startedAt, endedAt: run.endedAt, durationS: run.durationS,
      workers: run.workers.map((w) => ({ id: w.id, kind: w.kind, assigned: w.assigned })), snapshot: snap };
    const rep = buildReport(view, this.cfg.thresholds);
    snap.result = rep.evaluation.result; snap.checks = rep.evaluation.checks; snap.findings = rep.json.findings;
    this.snapshots.set(run.id, snap);
    this.runsDb.finish(run.id, {
      status, result: rep.evaluation.result, endedAt: run.endedAt, durationS: run.durationS, successful: snap.counts.successful, failed: snap.counts.failed, crashes: snap.counts.crashes,
      avgPageLoadMs: snap.pageLoad.avg, avgLoginMs: snap.login.avg, reportJson: JSON.stringify(rep.json), reportHtml: rep.html, error: run.error,
    });
    this.emit('update', run.id, snap);
    await this.collectArtifacts(run);
    await Promise.all(run.workers.map((w) => wfetch(w, `/jobs/${run.id}`, { method: 'DELETE' }, 5000).catch(() => {})));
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
    this.artifacts.save(run.id, sessions, recs);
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
    if (this.localWorker) this.localWorker.proc.kill();
  }
}
