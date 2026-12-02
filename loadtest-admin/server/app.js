import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import { createAuth } from './auth.js';
import { Orchestrator } from './orchestrator.js';
import { validateRequest, validateDiscovery, parseAccountsCsv, checkTarget } from './validate.js';
import { listSessions, loadSession, analyzeStorageState, recordCheck } from './sessions.js';
import { authStatus } from '../worker/auth-check.js';
import { Discovery } from './discovery.js';
import { openDb, runs } from './db.js';
import { Zip, ZipPassThrough } from 'fflate';
import { SCENARIOS } from './scenarios.js';

export function createApp(cfg, { db = openDb(cfg.dbFile), orchestrator } = {}) {
  const app = express();
  const auth = createAuth(cfg);
  const orch = orchestrator || new Orchestrator(cfg, db);
  const store = runs(db);
  const disc = new Discovery(orch, db);

  app.disable('x-powered-by');
  // media-src blob: lets the dashboard play the live video through Media Source Extensions
  app.use(helmet({ contentSecurityPolicy: { directives: { ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'media-src': ["'self'", 'blob:'] } } }));
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  app.use('/api', rateLimit({ windowMs: 60000, limit: 600, standardHeaders: true, legacyHeaders: false }));
  app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60000, limit: 20, standardHeaders: true, legacyHeaders: false }));
  app.use('/api', auth.requireCsrfHeader);

  app.post('/api/auth/login', auth.login);
  app.post('/api/auth/logout', auth.logout);
  app.get('/api/auth/me', auth.requireAdmin, auth.me);

  const api = express.Router();
  api.use(auth.requireAdmin);

  api.get('/defaults', (req, res) => res.json({
    defaults: cfg.defaults, scenarios: SCENARIOS, maxUsers: cfg.maxUsers, thresholds: cfg.thresholds, allowedHosts: cfg.allowedHosts,
    modes: [
      { id: 'headed', label: 'Headed (visible browser windows, local, max 10)' },
      { id: 'headless', label: 'Headless (real Chromium, local worker)' },
      { id: 'distributed', label: `Distributed (${cfg.workerUrls.length} remote worker(s))`, available: cfg.workerUrls.length > 0 },
    ],
  }));

  api.post('/accounts/parse', (req, res) => res.json({ accounts: parseAccountsCsv(req.body && req.body.csv).length }));

  /** accounts: [{ sessionFile: 'session-1.json' }] -> storage state read from SESSIONS_DIR (bare file names only). */
  const withSessions = (body) => {
    const accts = Array.isArray(body && body.accounts) ? body.accounts : [];
    if (!accts.some((a) => a && a.sessionFile)) return { body, errors: [] };
    const out = [], errors = [];
    accts.forEach((a, i) => {
      if (!(a && a.sessionFile)) return out.push(a);
      try { const sess = loadSession(cfg.sessionsDir, a.sessionFile); out.push({ username: a.username || String(a.sessionFile).replace(/\.json$/, ''), sessionFile: a.sessionFile, storageState: sess.storageState }); }
      catch (e) { errors.push(`accounts[${i}]: ${e.message}`); }
    });
    return { body: { ...body, accounts: out }, errors };
  };

  // ---- saved sign-in sessions: does the file exist, does it look usable, is it REALLY signed in? (contents are never returned) ----
  api.get('/sessions', (req, res) => {
    const t = checkTarget(String(req.query.url || ''), cfg); const host = t.ok ? t.url.hostname : '';
    res.json({ ...listSessions(cfg.sessionsDir, host), host, howTo: 'node scripts/save-session.mjs <site-url> session-1.json' });
  });
  api.post('/sessions/validate', async (req, res) => {
    const t = checkTarget(String((req.body && req.body.targetUrl) || ''), cfg); if (!t.ok) return res.status(400).json({ error: t.error });
    let sess;
    try { if (req.body.file) sess = loadSession(cfg.sessionsDir, req.body.file); else if (req.body.storageState && Array.isArray(req.body.storageState.cookies)) sess = { storageState: req.body.storageState }; else return res.status(400).json({ error: 'Send a session file name or a saved session' }); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const fileCheck = analyzeStorageState(sess.storageState, t.url.hostname);
    const live = fileCheck.state === 'ok' ? await orch.validateSession({ targetUrl: t.url.toString(), storageState: sess.storageState }) : { state: fileCheck.state === 'expired' ? 'not-signed-in' : 'unverified', reason: fileCheck.reason, evidence: [] };
    const status = authStatus(live, { expiredCookies: fileCheck.expiredCookies, fileState: fileCheck.state });
    if (req.body.file) recordCheck(cfg.sessionsDir, req.body.file, { status, state: live.state, reason: live.reason });
    res.json({ file: req.body.file || null, fileCheck, live, status, checkedAt: new Date().toISOString(), ok: status === 'SIGNED_IN' });
  });

  api.post('/loadtests/preflight', async (req, res) => {
    const ws = withSessions(req.body); if (ws.errors.length) return res.status(400).json({ ok: false, issues: ws.errors });
    req.body = ws.body;
    const v = validateRequest({ ...req.body, authorized: true, confirmText: `START ${req.body && req.body.users}` }, cfg);
    if (!v.ok) return res.status(400).json({ ok: false, issues: v.errors });
    const pf = await orch.preflight(v.data);
    res.json({ ok: pf.ok, issues: pf.issues, warnings: pf.warnings || [], sessions: pf.sessions || [], checkedAt: pf.checkedAt, workers: pf.workers, totalCapacity: pf.totalCapacity });
  });

  api.post('/loadtests', async (req, res) => {
    const ws = withSessions(req.body); if (ws.errors.length) return res.status(400).json({ error: 'Validation failed', issues: ws.errors });
    req.body = ws.body;
    const v = validateRequest(req.body, cfg);
    if (!v.ok) return res.status(400).json({ error: 'Validation failed', issues: v.errors });
    if (v.data.discoveryId && !disc.isApprovedFor(v.data.discoveryId, new URL(v.data.targetUrl).hostname)) return res.status(400).json({ error: 'Validation failed', issues: ['discoveryId: selectors must be reviewed and approved for this host before use'] });
    try { res.status(202).json(await orch.start(v.data)); }
    catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to start test', issues: err.issues }); }
  });

  api.post('/loadtests/:id/stop', async (req, res) => {
    try { res.json(await orch.stop(req.params.id)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });

  api.get('/loadtests/active', (req, res) => res.json({ id: orch.active && orch.current.id ? orch.current.id : null }));

  api.get('/loadtests', (req, res) => res.json({ runs: store.list(Math.min(200, Number(req.query.limit) || 50), Number(req.query.offset) || 0) }));

  api.get('/loadtests/:id/status', (req, res) => {
    const s = orch.status(req.params.id);
    if (s) return res.json(s);
    const row = store.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ id: row.id, status: row.status, result: row.result, report: true });
  });

  api.get('/loadtests/:id/stream', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (s) => res.write(`data: ${JSON.stringify(s)}\n\n`);
    const cur = orch.status(req.params.id); if (cur) send(cur);
    const on = (id, snap) => { if (id === req.params.id) send(snap); };
    orch.on('update', on);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { orch.off('update', on); clearInterval(ping); });
  });

  api.get('/loadtests/:id/report', (req, res) => {
    const row = store.get(req.params.id);
    if (!row || !row.report_json) return res.status(404).json({ error: 'Report not available' });
    const fmt = req.query.format === 'html' ? 'html' : 'json';
    const dl = req.query.download === '1';
    if (dl) res.setHeader('content-disposition', `attachment; filename="${row.id}.${fmt}"`);
    if (fmt === 'html') {
      res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      return res.type('html').send(row.report_html);
    }
    res.type('json').send(row.report_json);
  });

  // ---- per-session monitoring, live video and recordings ----
  api.get('/loadtests/:id/sessions', async (req, res) => {
    const r = await orch.sessionList(req.params.id, { status: req.query.status, q: req.query.q, limit: Math.min(500, Number(req.query.limit) || 200), offset: Number(req.query.offset) || 0 });
    r ? res.json(r) : res.status(404).json({ error: 'No session data for this test' });
  });
  api.get('/loadtests/:id/live/:sid', (req, res) => { if (!/^[\w-]{1,40}$/.test(req.params.sid)) return res.status(400).json({ error: 'Bad session id' }); orch.liveProxy(req.params.id, req.params.sid, res); });
  api.get('/workers/health', async (req, res) => { try { res.json({ workers: await orch.workerHealth({ mode: req.query.mode === 'headed' ? 'headed' : 'headless' }) }); } catch (e) { res.status(500).json({ error: 'Worker health could not be read' }); } });
  api.get('/loadtests/:id/cloudflare', (req, res) => { const row = store.get(req.params.id); res.json({ cloudflare: orch.cloudflareList(req.params.id, row && row.report_json) }); });
  api.get('/loadtests/:id/requests', (req, res) => {
    const r = orch.requestList(req.params.id, { user: /^[\w-]{1,40}$/.test(req.query.user || '') ? req.query.user : undefined, status: /^(\dxx|\d{3}|failed)$/i.test(req.query.status || '') ? req.query.status : undefined, q: String(req.query.q || '').slice(0, 100), failedOnly: req.query.failed === '1', limit: Number(req.query.limit) || 200 });
    r ? res.json(r) : res.status(404).json({ error: 'No request data for this test' });
  });
  api.get('/loadtests/:id/snapshot/:sid', (req, res) => { if (!/^[\w-]{1,40}$/.test(req.params.sid)) return res.status(400).json({ error: 'Bad session id' }); orch.snapshotProxy(req.params.id, req.params.sid, res); });
  api.get('/loadtests/:id/recordings', (req, res) => { const r = orch.recordings(req.params.id); r ? res.json({ recordings: r }) : res.status(404).json({ error: 'No recordings for this test' }); });
  api.get('/loadtests/:id/recordings/:file', (req, res) => {
    if (!/^[\w@-][\w@.-]*\.webm$/.test(req.params.file)) return res.status(400).json({ error: 'Bad file name' });
    const p = orch.recordingPath(req.params.id, req.params.file);
    if (!p) return res.status(404).json({ error: 'Recording not found' });
    if (req.query.download === '1') res.setHeader('content-disposition', `attachment; filename="${req.params.id}-${req.params.file}"`);
    res.type('video/webm').sendFile(p); // supports Range requests, so the player can seek
  });

  // ---- shopping journey evidence: per user, per run ----
  api.get('/loadtests/:id/evidence', (req, res) => { const e = orch.evidence(req.params.id); e ? res.json({ users: e }) : res.status(404).json({ error: 'No evidence for this test' }); });
  api.get('/loadtests/:id/evidence/:sid/:file', (req, res) => {
    if (!/^[\w-]{1,40}$/.test(req.params.sid) || !/^[\w][\w.-]*\.(jpg|png)$/.test(req.params.file)) return res.status(400).json({ error: 'Bad name' });
    const p = orch.evidencePath(req.params.id, req.params.sid, req.params.file);
    p ? res.type(p.endsWith('.png') ? 'image/png' : 'image/jpeg').sendFile(p) : res.status(404).json({ error: 'Evidence file not found' });
  });
  // one download with the HTML report, JSON report, evidence manifest and every screenshot, organised evidence/<run>/<user>/
  api.get('/loadtests/:id/evidence.zip', (req, res) => {
    const row = store.get(req.params.id), ev = orch.evidence(req.params.id);
    if (!row || !row.report_json || !ev) return res.status(404).json({ error: 'No evidence for this test' });
    res.setHeader('content-type', 'application/zip'); res.setHeader('content-disposition', `attachment; filename="${row.id}-evidence.zip"`);
    const zip = new Zip((err, chunk, final) => { if (err) return res.destroy(err); res.write(chunk); if (final) res.end(); });
    const add = (name, data) => { const f = new ZipPassThrough(name); zip.add(f); f.push(data, true); };
    const cod = ev.some((m) => m.journey === 'cod');
    // COD: test-results/run-<id>/user-<user>/<screenshots>.  Other evidence: <id>/evidence/<user>/...
    const root = cod ? `test-results/run-${row.id}` : row.id;
    add(`${root}/report.html`, Buffer.from(row.report_html || '')); add(`${root}/report.json`, Buffer.from(row.report_json));
    add(cod ? `${root}/evidence.json` : `${root}/evidence/manifest.json`, Buffer.from(JSON.stringify(ev, null, 2)));
    for (const m of ev) for (const sh of m.screenshots) { if (sh.skipped) continue; const p = orch.evidencePath(row.id, m.sessionId, sh.file); if (p) add(cod ? `${root}/user-${m.sessionId}/${sh.file}` : `${root}/evidence/${m.sessionId}/${sh.file}`, fs.readFileSync(p)); }
    zip.end();
  });

  // ---- website discovery (read-only inspection) ----
  api.post('/discovery', async (req, res) => {
    const v = validateDiscovery(req.body, cfg);
    if (!v.ok) return res.status(400).json({ error: 'Validation failed', issues: v.errors });
    try { res.status(202).json(await disc.start(v.data)); } catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to start discovery' }); }
  });
  api.get('/discovery', (req, res) => res.json({ discoveries: disc.list() }));
  api.get('/discovery/:id', (req, res) => { const s = disc.status(req.params.id); s ? res.json(s) : res.status(404).json({ error: 'Not found' }); });
  api.post('/discovery/:id/stop', async (req, res) => { try { res.json(await disc.stop(req.params.id)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); } });
  api.post('/discovery/:id/approve', (req, res) => { try { res.json(disc.approve(req.params.id, req.body && req.body.selectors)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); } });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  const dist = path.join(cfg.root, 'web', 'dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  app.use((err, req, res, next) => { res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Internal error' }); });
  return { app, orch, db, disc };
}
