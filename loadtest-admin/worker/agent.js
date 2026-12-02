// Browser worker agent. Run one per machine:  WORKER_TOKEN=secret WORKER_PORT=4001 node worker/agent.js
// The admin server dispatches shards of browser sessions to one or more agents (local or remote).
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { computeCapacity, sampleResources, browserInstalled } from './capacity.js';
import { runSession } from './session.js';
import { runShoppingSession } from './shopping.js';
import { runEvidenceSession } from './evidence.js';
import { runCodSession } from './cod.js';
import { discoverSite } from './discover.js';
import { checkSignedIn } from './auth-check.js';
import { streamLive, findFfmpeg } from './live.js';
import { HttpStats } from './http-stats.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const MAX_BODY = 8 * 1024 * 1024;
const SESSIONS_PER_BROWSER = Number(process.env.SESSIONS_PER_BROWSER || 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createAgent({ token, allowedHosts = [] } = {}) {
  const discoveries = new Map(); // id -> { events, done, result, ac }
  const jobs = new Map(); // runId -> { events, done, ac, resources, browsers }

  function hostAllowed(url) {
    if (!allowedHosts.length) return true; // server-side allow-list is authoritative; worker list is optional extra guard
    const h = new URL(url).hostname.toLowerCase();
    return allowedHosts.some((a) => (a.startsWith('*.') ? h.endsWith(a.slice(1)) : h === a));
  }

  // CPU % is measured since the previous reading, so it must come from ONE steady sampler: two readings a few ms apart can show a bogus 100%.
  let resNow = (() => { const r = sampleResources(); return { cpuPct: null, memPct: r.memPct }; })();   // the first reading covers only milliseconds: report CPU as unknown until a real 2 s reading exists
  const resTimer = setInterval(() => { resNow = sampleResources(); }, 2000); resTimer.unref();

  async function runJob(runId, cfg, sessions) {
    const job = jobs.get(runId);
    const emit = (e) => job.events.push(e);
    const headed = cfg.mode === 'headed';
    const run = { endAt: Date.now() + cfg.rampUpMs + cfg.durationMs, signal: job.ac.signal, workerInfo: { host: os.hostname(), platform: `${os.platform()} ${os.arch()}` } };
    // ---- per-session registry (live status + page handle for live video) and recording hooks ----
    job.http = new HttpStats(cfg.targetUrl);
    const reg = job.sessions;
    const entry = (sid) => { let e = reg.get(sid); if (!e) { e = { state: { status: 'starting', section: '', action: '', error: null }, page: null, context: null }; reg.set(sid, e); } return e; };
    run.register = (sid, page, context) => { const e = entry(sid); e.page = page; e.context = context; job.http.attach(page, () => e.state.section, sid); };
    run.unregister = (sid) => { const e = entry(sid); const v = job.viewers.get(sid); if (v) { v.stop(); job.viewers.delete(sid); } e.page = null; e.context = null; };
    run.track = (sid, patch) => { Object.assign(entry(sid).state, patch, { lastActivity: Date.now() }); };
    run.contextOptions = (spec) => (spec.record ? { recordVideo: { dir: job.recDir, size: { width: 640, height: 360 } } } : {});
    run.recorded = (sid, file, meta) => { try { const st = fs.statSync(file); job.recordings.push({ sid, file: path.basename(file), size: st.size, ...meta }); } catch { /* video not written */ } };
    // per-user screenshot evidence lives in its own folder, separate from video recording / live video
    run.evidenceDir = (sid) => { const d = path.join(job.recDir, 'evidence', sid); fs.mkdirSync(d, { recursive: true }); return d; };
    run.evidenceDone = (sid, manifest) => { job.evidence.set(sid, manifest); };
    run.discardRecording = (file) => { try { fs.unlinkSync(file); } catch { /* ignore */ } };
    if (cfg.recording && cfg.recording !== 'off') fs.mkdirSync(job.recDir, { recursive: true });
    const sampler = setInterval(() => { job.resources = resNow; }, 2000);
    try {
      const groups = [];
      const per = headed ? 1 : SESSIONS_PER_BROWSER;
      for (let i = 0; i < sessions.length; i += per) groups.push(sessions.slice(i, i + per));
      const t0 = Date.now();
      await Promise.all(groups.map(async (group, gi) => {
        let browser, closing = false;
        const launch = async () => {
          browser = await chromium.launch({
            headless: !headed,
            args: headed ? [`--window-size=480,640`, `--window-position=${(gi % 4) * 490},${Math.floor(gi / 4) * 90}`] : [],
          });
          job.browsers.push(browser);
          browser.on('disconnected', () => { if (!closing && !job.closing && !job.ac.signal.aborted) emit({ t: Date.now(), type: 'browser_disconnected', browserIndex: gi }); });
        };
        try { await launch(); } catch (err) {
          group.forEach((s) => emit({ t: Date.now(), sessionId: s.id, type: 'failed', category: 'browser_crash', step: 'launch', message: `Browser failed to launch: ${String(err.message).split('\n')[0]}` }));
          return;
        }
        await Promise.all(group.map(async (s) => {
          const wait = t0 + s.startOffsetMs - Date.now();
          if (wait > 0) await new Promise((r) => { const t = setTimeout(r, wait); const wake = () => { clearTimeout(t); r(); }; job.ac.signal.addEventListener('abort', wake, { once: true }); job.halt.signal.addEventListener('abort', wake, { once: true }); });
          if (job.halt.signal.aborted && !job.ac.signal.aborted) { emit({ t: Date.now(), type: 'skipped', sessionId: s.id }); return; } // threshold reached: this user never launches
          if (job.ac.signal.aborted) return;
          await (cfg.journey === 'cod' ? runCodSession : cfg.journey === 'evidence' ? runEvidenceSession : cfg.journey === 'shopping' ? runShoppingSession : runSession)(browser, s, cfg, emit, run);
          s.password = ''; // drop credential from memory once the session is done
        }));
        closing = true; // orderly shutdown is not a crash
        try { await browser.close(); } catch { /* already closed */ }
      }));
    } catch (err) {
      emit({ t: Date.now(), type: 'worker_error', message: String(err.message).split('\n')[0] });
    } finally {
      clearInterval(sampler); job.closing = true;
      await Promise.all(job.browsers.map((b) => b.close().catch(() => {})));
      job.done = true;
      job.stopped = job.ac.signal.aborted;
    }
  }

  async function runDiscovery(id, cfg) {
    const d = discoveries.get(id);
    let browser;
    try {
      browser = await chromium.launch({ headless: !cfg.headed });
      d.result = await discoverSite(browser, cfg, (e) => d.events.push({ t: Date.now(), ...e }), d.ac.signal);
    } catch (err) { d.error = String(err.message).split('\n')[0]; }
    finally { d.done = true; try { if (browser) await browser.close(); } catch { /* gone */ } }
  }

  const routes = {
    'GET /health': async (req, res, body, url) => {
      const mode = url.searchParams.get('mode') === 'headed' ? 'headed' : 'headless';
      const open = [...jobs.values()].filter((j) => !j.done);
      return [200, { ok: true, browserInstalled: browserInstalled(), capacity: computeCapacity(mode, url.searchParams.get('journey') === 'shopping' ? 1.5 : 1), liveVideo: !!findFfmpeg(), resources: resNow, activeJobs: open.length,
        hostname: os.hostname(), platform: `${os.platform()} ${os.arch()}`, uptimeS: Math.round(process.uptime()), pid: process.pid, sessionsOpen: open.reduce((n, j) => n + [...j.sessions.values()].filter((e) => e.page).length, 0), browsersOpen: open.reduce((n, j) => n + j.browsers.filter((b) => { try { return b.isConnected(); } catch { return false; } }).length, 0) }];
    },
    'POST /validate-session': async (req, res, body) => {
      const { targetUrl, storageState, ordersPath } = body || {};
      if (!targetUrl || !storageState || !Array.isArray(storageState.cookies)) return [400, { error: 'invalid request' }];
      if (!hostAllowed(targetUrl)) return [403, { error: 'target host not allowed on this worker' }];
      if (!browserInstalled()) return [412, { error: 'Playwright Chromium not installed' }];
      if ([...jobs.values()].some((j) => !j.done) || [...discoveries.values()].some((x) => !x.done)) return [409, { error: 'worker busy' }];
      let browser;
      try {   // one page load of the orders page with the saved session; nothing is typed, clicked or submitted, and the session is never logged
        browser = await chromium.launch({ headless: true });
        const page = await (await browser.newContext({ storageState })).newPage();
        return [200, await checkSignedIn(page, { targetUrl, ordersPath: typeof ordersPath === 'string' ? ordersPath : undefined, timeoutMs: 30000 })];
      } catch (e) { return [200, { state: 'unverified', reason: `The browser could not run the sign-in check (${String(e.message).split('\n')[0].slice(0, 100)}).`, evidence: [] }]; }
      finally { try { if (browser) await browser.close(); } catch { /* gone */ } }
    },
    'POST /discover': async (req, res, body) => {
      const { id, config } = body || {};
      if (!id || !config || !config.targetUrl) return [400, { error: 'invalid discovery request' }];
      if (!hostAllowed(config.targetUrl)) return [403, { error: 'target host not allowed on this worker' }];
      if (!browserInstalled()) return [412, { error: 'Playwright Chromium not installed' }];
      if ([...jobs.values()].some((j) => !j.done) || [...discoveries.values()].some((x) => !x.done)) return [409, { error: 'worker busy' }];
      discoveries.set(id, { events: [], done: false, result: null, error: null, ac: new AbortController() });
      runDiscovery(id, config);
      return [202, { accepted: true }];
    },
    'POST /jobs': async (req, res, body) => {
      const { runId, config, sessions } = body || {};
      if (!runId || !config || !Array.isArray(sessions) || !sessions.length) return [400, { error: 'invalid job' }];
      if (jobs.has(runId) && !jobs.get(runId).done) return [409, { error: 'job already running' }];
      if ([...jobs.values()].some((j) => !j.done)) return [409, { error: 'worker busy' }];
      if (!hostAllowed(config.targetUrl)) return [403, { error: 'target host not allowed on this worker' }];
      if (!browserInstalled()) return [412, { error: 'Playwright Chromium not installed (run: npx playwright install chromium)' }];
      const cap = computeCapacity(config.mode === 'headed' ? 'headed' : 'headless', config.journey === 'shopping' || config.journey === 'evidence' || config.journey === 'cod' ? 1.5 : 1);
      if (sessions.length > cap.max) return [413, { error: `capacity exceeded: ${sessions.length} > ${cap.max}`, capacity: cap }];
      jobs.set(runId, { events: [], done: false, ac: new AbortController(), resources: resNow, browsers: [], sessions: new Map(), viewers: new Map(), recordings: [], evidence: new Map(), halt: new AbortController(), recDir: path.join(os.tmpdir(), 'lt-recordings', String(runId)) });
      runJob(runId, config, sessions); // intentionally not awaited
      return [202, { accepted: sessions.length }];
    },
  };

  const tokenOk = (given) => { if (typeof given !== 'string') return false; const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(String(token)).digest(); return crypto.timingSafeEqual(a, b); };   // constant-time
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (token && !tokenOk(req.headers['x-worker-token'])) return send(401, { error: 'unauthorized' });
      const url = new URL(req.url, 'http://x');
      let raw = '', size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, { error: 'body too large' }); raw += c; }
      const body = raw ? JSON.parse(raw) : null;
      const key = `${req.method} ${url.pathname}`;
      if (routes[key]) { const [c, o] = await routes[key](req, res, body, url); return send(c, o); }
      let m = url.pathname.match(/^\/jobs\/([\w-]+)\/events$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        const since = Number(url.searchParams.get('since') || 0), rseq = Number(url.searchParams.get('rseq') || 0);
        const reqs = job.http ? job.http.recentSince(rseq) : [];
        return send(200, { events: job.events.slice(since), next: job.events.length, done: job.done, stopped: !!job.stopped, resources: job.resources, http: job.http ? job.http.snapshot() : null,
          requests: reqs, rnext: reqs.length ? reqs[reqs.length - 1].seq : rseq, procs: { browsers: job.browsers.filter((b) => { try { return b.isConnected(); } catch { return false; } }).length, sessionsOpen: [...job.sessions.values()].filter((e) => e.page).length, pid: process.pid } });
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/halt$/);
      if (m && req.method === 'POST') { const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' }); job.halt.abort(); return send(200, { halted: true }); }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/sessions$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        const list = [...job.sessions.entries()].map(([id, e]) => { let u = ''; try { u = e.page ? e.page.url() : ''; } catch { /* page closing */ } return { id, ...e.state, url: u, live: job.viewers.has(id), recording: job.recordings.some((r) => r.sid === id) }; });
        return send(200, { sessions: list });
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/snapshot\/([\w-]+)$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        const e = job.sessions.get(m[2]); if (!e || !e.page) return send(404, { error: 'This user has no open browser right now' });
        try { const buf = await e.page.screenshot({ type: 'jpeg', quality: 55, timeout: 5000 }); res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-captured-at': String(Date.now()) }); return res.end(buf); }
        catch { return send(503, { error: 'Screenshot could not be captured right now' }); }
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/snapshot\/([\w-]+)$/);
      if (m && req.method === 'GET') {   // one user's CURRENT page as a screenshot (labelled as such, with its capture time); used when video is unavailable
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        const e = job.sessions.get(m[2]); if (!e || !e.page) return send(404, { error: 'This user has no open browser right now' });
        try { const buf = await e.page.screenshot({ type: 'jpeg', quality: 55, timeout: 5000 }); res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-captured-at': String(Date.now()) }); return res.end(buf); }
        catch { return send(503, { error: 'Screenshot could not be captured right now' }); }
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/live\/([\w-]+)$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        if (!findFfmpeg()) return send(501, { error: 'ffmpeg not available on this worker' });
        let e = job.sessions.get(m[2]);
        // shopping sessions swap pages between journeys: wait briefly for the next one instead of failing
        for (let i = 0; i < 40 && e && !e.page && !job.done && !['finished', 'failed'].includes(e.state.status); i++) { await new Promise((r) => setTimeout(r, 150)); e = job.sessions.get(m[2]); }
        if (!e || !e.page) return send(409, { error: 'this browser session is not open right now' });
        const maxV = Number(process.env.MAX_LIVE_VIEWERS || 4);
        const old = job.viewers.get(m[2]); if (old) { old.stop(); job.viewers.delete(m[2]); }
        if (job.viewers.size >= maxV) return send(429, { error: `at most ${maxV} live videos at a time on this worker` });
        res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        try {
          const h = await streamLive(e.page, res); job.viewers.set(m[2], h);
          res.on('close', () => { if (job.viewers.get(m[2]) === h) job.viewers.delete(m[2]); });
        } catch (err) { if (process.env.LT_WORKER_LOG) console.error('live stream error:', err); res.end(); }
        return;
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/evidence$/);
      if (m && req.method === 'GET') { const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' }); return send(200, { users: [...job.evidence.values()] }); }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/evidence\/([\w-]+)\/([\w.-]+\.(?:jpg|png))$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); const man = job && job.evidence.get(m[2]);
        if (!man || !man.screenshots.some((x) => x.file === m[3])) return send(404, { error: 'unknown evidence file' });
        const f = path.join(job.recDir, 'evidence', m[2], m[3]);
        res.writeHead(200, { 'content-type': m[3].endsWith('.png') ? 'image/png' : 'image/jpeg', 'content-length': fs.statSync(f).size }); fs.createReadStream(f).pipe(res); return;
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/recordings$/);
      if (m && req.method === 'GET') { const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' }); return send(200, { recordings: job.recordings }); }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/recordings\/([\w@.-]+\.webm)$/);
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1]); if (!job || !job.recordings.some((r) => r.file === m[2])) return send(404, { error: 'unknown recording' });
        const f = path.join(job.recDir, m[2]);
        res.writeHead(200, { 'content-type': 'video/webm', 'content-length': fs.statSync(f).size });
        fs.createReadStream(f).pipe(res); return;
      }
      m = url.pathname.match(/^\/discover\/([\w-]+)$/);
      if (m && req.method === 'GET') {
        const d = discoveries.get(m[1]); if (!d) return send(404, { error: 'unknown discovery' });
        const since = Number(url.searchParams.get('since') || 0);
        return send(200, { events: d.events.slice(since), next: d.events.length, done: d.done, error: d.error, result: d.done ? d.result : null });
      }
      m = url.pathname.match(/^\/discover\/([\w-]+)\/stop$/);
      if (m && req.method === 'POST') { const d = discoveries.get(m[1]); if (!d) return send(404, { error: 'unknown discovery' }); d.ac.abort(); return send(200, { stopping: true }); }
      m = url.pathname.match(/^\/jobs\/([\w-]+)\/stop$/);
      if (m && req.method === 'POST') {
        const job = jobs.get(m[1]); if (!job) return send(404, { error: 'unknown job' });
        job.ac.abort(); await Promise.all(job.browsers.map((b) => b.close().catch(() => {})));
        return send(200, { stopping: true });
      }
      m = url.pathname.match(/^\/jobs\/([\w-]+)$/);
      if (m && req.method === 'DELETE') { const job = jobs.get(m[1]); if (job) { job.viewers.forEach((v) => v.stop()); try { fs.rmSync(job.recDir, { recursive: true, force: true }); } catch { /* ignore */ } } jobs.delete(m[1]); return send(200, { deleted: true }); }
      send(404, { error: 'not found' });
    } catch (err) { send(500, { error: 'internal error' }); }
  });
  return { server, jobs };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const token = process.env.WORKER_TOKEN;
  if (!token) { console.error('WORKER_TOKEN is required'); process.exit(1); }
  const bindHost = process.env.WORKER_HOST || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(bindHost) && token.length < 24) { console.error('WORKER_TOKEN must be at least 24 characters when the worker listens on the network (WORKER_HOST=' + bindHost + '). Generate one with: [Convert]::ToBase64String((1..32 | % { [byte](Get-Random -Max 256) }))'); process.exit(1); }
  const allowedHosts = (process.env.WORKER_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const { server } = createAgent({ token, allowedHosts });
  const host = process.env.WORKER_HOST || '127.0.0.1';
  server.listen(Number(process.env.WORKER_PORT || 4001), host, () => {
    console.log(JSON.stringify({ workerListening: server.address().port, host }));
  });
  const bye = () => process.exit(0);
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
