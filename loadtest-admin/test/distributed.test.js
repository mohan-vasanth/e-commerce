// Distributed workers: REAL separate agent processes (each with its own Chromium), real browsers, a local harness shop.
// Verifies safe capacity checks, worker health, per-worker reporting, and that combined metrics are neither duplicated nor missing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { classifyWorker } from '../server/worker-health.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';

const H = { 'x-requested-with': 'loadtest-admin' };
const TOKEN = 'dist-token-123';
/** A TCP proxy in front of a worker whose "network cable" we can cut and restore: cutting refuses new connections and drops open ones. */
function proxy(targetPort) {
  const sockets = new Set(); let server = null, port = 0;
  const start = () => new Promise((res) => {
    server = net.createServer((c) => { const u = net.connect(targetPort, '127.0.0.1'); sockets.add(c); sockets.add(u); const done = () => { c.destroy(); u.destroy(); sockets.delete(c); sockets.delete(u); }; c.on('error', done); u.on('error', done); c.on('close', done); u.on('close', done); c.pipe(u); u.pipe(c); });
    server.listen(port, '127.0.0.1', () => { port = server.address().port; res(); });
  });
  const stop = () => new Promise((res) => { for (const x of sockets) x.destroy(); sockets.clear(); server.close(() => res()); });
  return { start, stop, get port() { return port; } };
}
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

describe('worker health classification (pure rules)', () => {
  const ok = { status: 200, rttMs: 4, body: { browserInstalled: true, activeJobs: 0, capacity: { max: 6, freeMb: 3000 }, resources: { cpuPct: 20, memPct: 60 } } };
  it('only a reachable, authorised, idle, non-overloaded worker with capacity is usable', () => {
    expect(classifyWorker(ok)).toMatchObject({ state: 'ok', usable: true });
    expect(classifyWorker({ error: 'ECONNREFUSED' })).toMatchObject({ state: 'down', usable: false });
    expect(classifyWorker({ status: 401, body: {} })).toMatchObject({ state: 'unauthorized', usable: false });
    expect(classifyWorker({ status: 500, body: {} })).toMatchObject({ state: 'down', usable: false });
    expect(classifyWorker({ ...ok, body: { ...ok.body, browserInstalled: false } })).toMatchObject({ state: 'no-browser', usable: false });
    expect(classifyWorker({ ...ok, body: { ...ok.body, activeJobs: 1 } })).toMatchObject({ state: 'busy', usable: false });
    expect(classifyWorker({ ...ok, body: { ...ok.body, resources: { cpuPct: 97, memPct: 50 } } })).toMatchObject({ state: 'overloaded', usable: false });
    expect(classifyWorker({ ...ok, body: { ...ok.body, resources: { cpuPct: 10, memPct: 96 } } })).toMatchObject({ state: 'overloaded', usable: false });
    expect(classifyWorker({ ...ok, body: { ...ok.body, capacity: { max: 0, freeMb: 300 } } })).toMatchObject({ state: 'no-capacity', usable: false });
  });
});

describe.skipIf(!browserInstalled())('distributed run across separate worker processes (real browsers)', () => {
  let shop, procs = [], ports = [], deadPort; const apps = [];
  const spawnAgent = async (port, max) => {
    const p = spawn(process.execPath, ['worker/agent.js'], { env: { ...process.env, WORKER_TOKEN: TOKEN, WORKER_PORT: String(port), WORKER_MAX_SESSIONS: String(max), WORKER_ALLOWED_HOSTS: '127.0.0.1' }, stdio: 'ignore' });
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'x-worker-token': TOKEN } })).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
    return p;
  };
  const mkApp = async (urls, token = TOKEN) => {
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings-dist', WORKER_URLS: urls.join(','), WORKER_TOKEN: token }));
    const agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'a', password: 'p' }).expect(200); apps.push(made);
    return { made, agent };
  };
  const body = (users, o = {}) => ({ journey: 'shopping', scenario: 'custom', targetUrl: shop.url, users, mode: 'distributed', rampUpMinutes: 0.05, durationMinutes: 0.15, timeoutSeconds: 15, authorized: true, sandboxConfirmed: true, shop: { ...SHOP_CFG, depth: 'browse' }, ...o });
  const waitDone = async (agent, id, onTick) => { for (let i = 0; i < 240; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (onTick) onTick(r.body); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 500)); } throw new Error('timeout'); };

  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 150 });
    ports = [await freePort(), await freePort()]; deadPort = await freePort();
    procs = await Promise.all(ports.map((p) => spawnAgent(p, 2)));          // two "machines", each safely limited to 2 browsers
  }, 90000);
  afterAll(async () => { for (const a of apps) await a.orch.shutdown(); procs.forEach((p) => p.kill()); await shop?.close(); });

  const urls = () => ports.map((p) => `http://127.0.0.1:${p}`);
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const serve = async (made) => {
    const server = await new Promise((r) => { const s2 = made.app.listen(0, '127.0.0.1', () => r(s2)); }); const base = `http://127.0.0.1:${server.address().port}`;
    const lr = await fetch(base + '/api/auth/login', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'a', password: 'p' }) });
    return { base, cookie: lr.headers.get('set-cookie').split(';')[0], server };
  };

  it('reports the real health of every worker: usable, unreachable (down) and wrong-token (unauthorized)', async () => {
    const { agent } = await mkApp([...urls(), `http://127.0.0.1:${deadPort}`]);
    const r = await agent.get('/api/workers/health').expect(200);
    const byId = Object.fromEntries(r.body.workers.map((w) => [w.id, w]));
    for (const id of ['worker-1', 'worker-2']) { expect(byId[id]).toMatchObject({ state: 'ok', usable: true, maxSessions: 2, kind: 'remote' }); expect(byId[id].hostname).toBeTruthy(); expect(byId[id].cpus).toBeGreaterThan(0); expect(typeof byId[id].memPct).toBe('number'); }
    expect(byId['worker-3']).toMatchObject({ state: 'down', usable: false, maxSessions: 0 }); expect(byId['worker-3'].reason).toMatch(/unreachable/);
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);                    // the access token is never exposed
    const bad = await mkApp(urls(), 'wrong-token'); const rb = await bad.agent.get('/api/workers/health').expect(200);
    expect(rb.body.workers.filter((w) => w.kind === 'remote').every((w) => w.state === 'unauthorized' && !w.usable)).toBe(true);
    const pf = await bad.agent.post('/api/loadtests/preflight').set(H).send(body(2)).expect(200); expect(pf.body.ok).toBe(false); expect(pf.body.issues.join(' ')).toMatch(/rejected the access token/);
  }, 90000);

  it('never starts more browsers than the healthy workers can host (nothing is launched)', async () => {
    const { agent } = await mkApp(urls()); const before = shop.hits.all;
    const r = await agent.post('/api/loadtests').set(H).send(body(5));      // 2 workers x 2 = 4 safe browsers
    expect(r.status).toBe(422); expect(JSON.stringify(r.body)).toMatch(/Insufficient browser capacity: 5 sessions requested but the healthy workers can safely host 4/);
    expect(shop.hits.all - before).toBeLessThanOrEqual(1);                  // only the reachability check touched the site: no browser started
    const { agent: a2 } = await mkApp([urls()[0], `http://127.0.0.1:${deadPort}`]);
    const r2 = await a2.post('/api/loadtests').set(H).send(body(3));        // one healthy worker (2) + one down worker
    expect(r2.status).toBe(422); expect(JSON.stringify(r2.body)).toMatch(/healthy workers can safely host 2.*worker-2: unreachable/);
  }, 90000);

  it('a down worker is skipped, and the run still completes on the healthy one', async () => {
    const { agent } = await mkApp([urls()[0], `http://127.0.0.1:${deadPort}`]);
    const pf = await agent.post('/api/loadtests/preflight').set(H).send(body(2)).expect(200);
    expect(pf.body.ok).toBe(true); expect(pf.body.warnings.join(' ')).toMatch(/worker-2: unreachable.*not used/); expect(pf.body.workers.find((w) => w.id === 'worker-2').state).toBe('down');
    const res = await agent.post('/api/loadtests').set(H).send(body(2)).expect(202); const st = await waitDone(agent, res.body.id);
    expect(st.status).toBe('completed'); expect(st.workers.map((w) => w.id)).toEqual(['worker-1']); expect(st.counts.successful).toBeGreaterThan(0);
  }, 120000);

  it('4 users over 2 separate workers: each worker reports its own browsers/CPU/RAM/requests/journeys, and the combined totals neither duplicate nor miss anything', async () => {
    const { agent, made } = await mkApp(urls()); const before = shop.hits.all;
    const res = await agent.post('/api/loadtests').set(H).send(body(4)).expect(202); const id = res.body.id;
    const seen = { browsers: {}, cpu: {}, ram: {}, states: new Set() };
    const st = await waitDone(agent, id, (s) => { for (const w of s.workers || []) { seen.browsers[w.id] = Math.max(seen.browsers[w.id] || 0, w.browsers || 0); if (typeof w.cpuPct === 'number') seen.cpu[w.id] = true; if (typeof w.memPct === 'number') seen.ram[w.id] = true; seen.states.add(w.state); } });
    expect(st.status).toBe('completed'); expect(st.workers).toHaveLength(2);
    // each worker really ran its own browsers and reported its own numbers
    for (const w of st.workers) { expect(w.kind).toBe('remote'); expect(w.assigned).toBe(2); expect(w.capacity).toBe(2); expect(seen.browsers[w.id], `${w.id} browsers`).toBeGreaterThan(0); expect(seen.cpu[w.id] && seen.ram[w.id]).toBe(true); expect(w.requests).toBeGreaterThan(10); expect(w.journeysOk).toBeGreaterThan(0); expect(w.hostname).toBeTruthy(); }
    expect(seen.states.has('running')).toBe(true);
    // no duplicates, nothing missing: the combined numbers are exactly the sum of the workers
    expect(st.workers.reduce((n, w) => n + w.requests, 0)).toBe(st.http.target.requests);
    expect(st.workers.reduce((n, w) => n + w.journeysOk, 0)).toBe(st.counts.successful);
    expect(st.workers.reduce((n, w) => n + w.journeysFailed, 0)).toBe(st.counts.failed);
    const sess = (await agent.get(`/api/loadtests/${id}/sessions`)).body.sessions; expect(sess.map((s) => s.id).sort()).toEqual(['u0001', 'u0002', 'u0003', 'u0004']);   // each user exactly once
    const reqs = (await agent.get(`/api/loadtests/${id}/requests?limit=500`)).body; const keys = reqs.requests.map((r) => `${r.user}#${r.seq}`);
    expect(new Set(keys).size).toBe(keys.length); expect(reqs.requests.every((r) => /^u000[1-4]$/.test(r.user))).toBe(true);      // no duplicate rows, no mixed-up users
    expect(new Set(reqs.requests.map((r) => r.user)).size).toBe(4);
    // what the dashboard counted matches what the shop really received (browser-cancelled requests are excluded by design)
    const served = shop.hits.all - before - 1;                              // minus the reachability check
    expect(st.http.target.requests).toBeLessThanOrEqual(served + 2); expect(st.http.target.requests).toBeGreaterThanOrEqual(Math.floor(served * 0.85));
    expect(made.orch.status(id).workers.map((w) => w.id)).toEqual(['worker-1', 'worker-2']);
  }, 180000);
  it('per-worker tokens: each worker can have its own secret; a worker whose token is missing or wrong is refused; weak tokens are not accepted on a network-facing worker', async () => {
    const T1 = 'worker-one-secret-token-0123456789', T2 = 'worker-two-secret-token-9876543210';
    const [p1, p2] = [await freePort(), await freePort()];
    const spawnWith = async (port, token) => {
      const pr = spawn(process.execPath, ['worker/agent.js'], { env: { ...process.env, WORKER_TOKEN: token, WORKER_PORT: String(port), WORKER_MAX_SESSIONS: '2' }, stdio: 'ignore' });
      for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'x-worker-token': token } })).ok) break; } catch { /* starting */ } await sleepMs(250); }
      return pr;
    };
    const a1 = await spawnWith(p1, T1), a2 = await spawnWith(p2, T2);
    try {
      const mk = async (tokens) => {
        const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', WORKER_URLS: `http://127.0.0.1:${p1},http://127.0.0.1:${p2}`, WORKER_TOKENS: tokens }));
        const ag = request.agent(made.app); await ag.post('/api/auth/login').set(H).send({ username: 'a', password: 'p' }).expect(200); apps.push(made); return ag;
      };
      const both = (await (await mk(`${T1},${T2}`)).get('/api/workers/health').expect(200)).body.workers.filter((w) => w.kind === 'remote');
      expect(both.map((w) => w.state)).toEqual(['ok', 'ok']);
      const half = (await (await mk(`${T1},`)).get('/api/workers/health').expect(200)).body.workers.filter((w) => w.kind === 'remote');
      expect(half.map((w) => w.state)).toEqual(['ok', 'unauthorized']);                                   // worker-2 has no token of its own and no shared one
      const pr = spawn(process.execPath, ['worker/agent.js'], { env: { ...process.env, WORKER_TOKEN: 'short-token', WORKER_HOST: '0.0.0.0', WORKER_PORT: String(await freePort()) }, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; pr.stderr.on('data', (d) => (err += d)); const code = await new Promise((r) => pr.on('exit', r));
      expect(code).toBe(1); expect(err).toMatch(/at least 24 characters/);
    } finally { a1.kill(); a2.kill(); }
  }, 90000);

  it('live video, screenshots, API monitor, recordings and the report all work for sessions that run on REMOTE workers', async () => {
    const { agent, made } = await mkApp(urls()); const { base, cookie, server } = await serve(made);
    try {
      const res = await agent.post('/api/loadtests').set(H).send(body(4, { recording: 'all', durationMinutes: 0.4 })).expect(202); const id = res.body.id;
      const video = {}, shot = {};
      const poll = async () => {
        const sess = (await agent.get(`/api/loadtests/${id}/sessions`)).body.sessions || [];
        for (const sid of ['u0001', 'u0002']) {                                                          // u0001 runs on worker-1, u0002 on worker-2
          const s = sess.find((x) => x.id === sid); if (!s || s.status !== 'running' || !s.url) continue;
          if (!video[sid]) {
            const r = await fetch(`${base}/api/loadtests/${id}/live/${sid}`, { headers: { cookie }, signal: AbortSignal.timeout(25000) });
            if (r.status === 200) { const { value } = await r.body.getReader().read(); video[sid] = { type: r.headers.get('content-type'), bytes: value.length, ebml: value[0] === 0x1a && value[1] === 0x45 && value[2] === 0xdf && value[3] === 0xa3 }; r.body.cancel().catch(() => {}); }
          }
          if (!shot[sid]) {
            const r = await agent.get(`/api/loadtests/${id}/snapshot/${sid}`).buffer(true).parse((rs, cb) => { const c = []; rs.on('data', (d) => c.push(d)); rs.on('end', () => cb(null, Buffer.concat(c))); });
            if (r.status === 200) shot[sid] = { type: r.headers['content-type'], bytes: r.body.length, at: Number(r.headers['x-captured-at']) };
          }
        }
      };
      for (let i = 0; i < 200; i++) {
        await poll().catch(() => {}); const s = (await agent.get(`/api/loadtests/${id}/status`)).body.status;
        if (['completed', 'failed', 'stopped'].includes(s) || (video.u0001 && video.u0002 && shot.u0001 && shot.u0002)) break; await sleepMs(600);
      }
      for (const sid of ['u0001', 'u0002']) {
        expect(video[sid], `live video of ${sid}`).toBeTruthy(); expect(video[sid].type).toBe('video/webm'); expect(video[sid].ebml).toBe(true); expect(video[sid].bytes).toBeGreaterThan(100);
        expect(shot[sid].type).toBe('image/jpeg'); expect(shot[sid].bytes).toBeGreaterThan(1500); expect(shot[sid].at).toBeGreaterThan(Date.now() - 120000);
      }
      const st = await waitDone(agent, id); expect(st.status).toBe('completed');
      const users = new Set((await agent.get(`/api/loadtests/${id}/requests?limit=500`)).body.requests.map((r) => r.user)); expect([...users].sort()).toEqual(['u0001', 'u0002', 'u0003', 'u0004']);   // the API monitor saw users of BOTH workers
      const recs = (await agent.get(`/api/loadtests/${id}/recordings`)).body.recordings; expect(new Set(recs.filter((r) => !r.skipped).map((r) => r.worker))).toEqual(new Set(['worker-1', 'worker-2']));
      const file = recs.find((r) => !r.skipped).file; const rf = await fetch(`${base}/api/loadtests/${id}/recordings/${file}`, { headers: { cookie } });
      expect(rf.status).toBe(200); expect(rf.headers.get('content-type')).toBe('video/webm'); expect((await rf.arrayBuffer()).byteLength).toBeGreaterThan(1000);
      const rep = (await agent.get(`/api/loadtests/${id}/report?format=json`)).body; expect(rep.workers.map((w) => w.id)).toEqual(['worker-1', 'worker-2']);
      const html = (await agent.get(`/api/loadtests/${id}/report?format=html`)).text; expect(html.length).toBeGreaterThan(2000); expect(html).not.toContain(TOKEN); expect(JSON.stringify(rep)).not.toContain(TOKEN);
    } finally { server.close(); }
  }, 240000);

  it('worker disconnect and reconnect: a short outage is ridden out with nothing lost or double-counted; a long outage marks the worker LOST honestly, and it is usable again afterwards', async () => {
    const px = proxy(ports[0]); await px.start();
    try {
      const { agent } = await mkApp([`http://127.0.0.1:${px.port}`, urls()[1]]);
      // ---- short outage (~2.5 s): degraded, then recovered ----
      const res = await agent.post('/api/loadtests').set(H).send(body(4, { durationMinutes: 0.5 })).expect(202); const id = res.body.id;
      for (let i = 0; i < 60; i++) { const s = (await agent.get(`/api/loadtests/${id}/status`)).body; if (s.workers && s.workers[0] && s.workers[0].requests > 5) break; await sleepMs(500); }
      await px.stop(); const states = new Set(); const t0 = Date.now();
      while (Date.now() - t0 < 2800) { const s = (await agent.get(`/api/loadtests/${id}/status`)).body; states.add(s.workers[0].state); await sleepMs(400); }
      await px.start();
      const st = await waitDone(agent, id, (s) => { if (s.workers && s.workers[0]) states.add(s.workers[0].state); });
      expect(states.has('degraded'), `worker states seen: ${[...states]}`).toBe(true); expect(st.status).toBe('completed'); expect(st.workers[0].state).toBe('finished'); expect(st.workers[0].failures).toBe(0);
      expect(st.workers.reduce((n, w) => n + w.requests, 0)).toBe(st.http.target.requests);
      expect(st.workers.reduce((n, w) => n + w.journeysOk, 0)).toBe(st.counts.successful); expect(st.counts.failed).toBe(0);
      const rq = (await agent.get(`/api/loadtests/${id}/requests?limit=500`)).body; const keys = rq.requests.map((r) => `${r.user}#${r.seq}`); expect(new Set(keys).size).toBe(keys.length); expect(rq.dropped).toBe(0);
      const sess = (await agent.get(`/api/loadtests/${id}/sessions`)).body.sessions; expect(sess.map((x) => x.id).sort()).toEqual(['u0001', 'u0002', 'u0003', 'u0004']);

      // ---- long outage (> 5 missed polls): worker is reported LOST, the run ends as failed, the healthy worker's results are kept ----
      const res2 = await agent.post('/api/loadtests').set(H).send(body(4, { durationMinutes: 0.4 })).expect(202); const id2 = res2.body.id;
      for (let i = 0; i < 60; i++) { const s = (await agent.get(`/api/loadtests/${id2}/status`)).body; if (s.workers && s.workers[0] && s.workers[0].requests > 5) break; await sleepMs(500); }
      await px.stop();
      const st2 = await waitDone(agent, id2);
      expect(st2.status).toBe('failed'); expect(st2.workers.find((w) => w.id === 'worker-1').state).toBe('lost'); expect(st2.workers.find((w) => w.id === 'worker-2').requests).toBeGreaterThan(5); expect(JSON.stringify(st2)).toMatch(/lost/i);
      // ---- reconnection: once the cable is back and the worker has finished its own run, it is healthy and usable again ----
      await px.start(); let back = null;
      for (let i = 0; i < 120 && !(back && back.state === 'ok'); i++) { await sleepMs(1000); back = (await agent.get('/api/workers/health')).body.workers.find((w) => w.id === 'worker-1'); }
      expect(back && back.state, 'worker-1 health after reconnect').toBe('ok');
      const res3 = await agent.post('/api/loadtests').set(H).send(body(2)); expect(res3.status, `refused: ${JSON.stringify(res3.body)}`).toBe(202); const st3 = await waitDone(agent, res3.body.id);   // 2 users = one per worker: proves both are usable again, without depending on spare memory
      expect(st3.status).toBe('completed'); expect(st3.workers.map((w) => w.state)).toEqual(['finished', 'finished']);
    } finally { try { await px.stop(); } catch { /* already stopped */ } }
  }, 420000);
  it('the local worker is started once and is never handed out before it answers (health panel + discovery asking at the same moment)', async () => {
    const { made } = await mkApp(urls());
    const [a, b, health] = await Promise.all([made.orch.ensureLocalWorker(), made.orch.ensureLocalWorker(), made.orch.workerHealth()]);
    expect(a.url).toBe(b.url);                                                                       // one shared worker, not two
    expect((await fetch(`${a.url}/health`, { headers: { 'x-worker-token': a.token } })).status).toBe(200);   // and it is already listening
    expect(health.find((w) => w.kind === 'local').state).toBe('ok');
  }, 60000);
});
