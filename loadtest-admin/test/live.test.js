// Live video + recording, verified with REAL Chromium sessions (test-harness shop) and a REAL second browser playing the video.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { findFfmpeg } from '../worker/live.js';
import { attachLive } from '../web/src/liveVideo.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';

const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };

describe.skipIf(!browserInstalled() || !findFfmpeg())('live video streaming and recording', () => {
  let shop, server, base, cookie, viewer, vctx, vp, orch;
  const api = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { ...H, cookie }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const wait = async (id, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { const r = await api('GET', `/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('run timeout'); };
  // plays the LIVE stream with the same MSE player the dashboard uses; returns decoded-frame evidence
  const ATTACH = attachLive.toString();
  const playLive = (pg, url, ms = 4500) => pg.evaluate(async ({ src, url, ms }) => {
    const attach = (0, eval)(`(${src})`);
    document.querySelectorAll('video').forEach((v) => v.remove());
    const v = document.createElement('video'); v.muted = true; v.playsInline = true; document.body.append(v);
    let state = 'connecting', msg = ''; const stop = attach(v, url, { onState: (s, m) => { state = s; msg = m || ''; } });
    // sample the decoded-frame counter every 500 ms; "advancing" = at least 8 new frames inside some 2-second window
    const samples = []; let variance = 0, w = 0, h = 0, t1 = null, t2 = 0;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 500)); samples.push(v.getVideoPlaybackQuality().totalVideoFrames);
      if (v.videoWidth > 0) { w = v.videoWidth; h = v.videoHeight; if (t1 === null) t1 = v.currentTime; t2 = v.currentTime;
        const c = document.createElement('canvas'); c.width = 64; c.height = 36; const g = c.getContext('2d'); g.drawImage(v, 0, 0, 64, 36);
        const px = g.getImageData(0, 0, 64, 36).data; let sum = 0, sq = 0; for (let k = 0; k < px.length; k += 4) { const l = px[k] + px[k + 1] + px[k + 2]; sum += l; sq += l * l; }
        const n = px.length / 4; variance = Math.max(variance, sq / n - (sum / n) ** 2); }
    }
    const advancing = samples.some((f, i) => i >= 4 && f - samples[i - 4] >= 8);
    const out = { state, msg, w, h, samples, advancing, t1, t2, paused: v.paused, variance }; stop(); return out;
  }, { src: ATTACH, url, ms });
  // plays a finished recording (a normal seekable file) in a plain <video>
  const play = (url, ms = 3500) => vp.evaluate(async ({ url, ms }) => {
    document.querySelectorAll('video').forEach((v) => v.remove());
    const v = document.createElement('video'); v.muted = true; v.autoplay = true; v.playsInline = true; v.src = url; document.body.append(v); v.play().catch(() => {});
    await new Promise((r) => setTimeout(r, ms)); const q = v.getVideoPlaybackQuality(), t1 = v.currentTime; await new Promise((r) => setTimeout(r, 1000));
    const q2 = v.getVideoPlaybackQuality(); const out = { w: v.videoWidth, frames1: q.totalVideoFrames, frames2: q2.totalVideoFrames, t1, t2: v.currentTime, error: v.error && v.error.message }; v.remove(); return out;
  }, { url, ms });

  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 3000 });
    const cfg = loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings' });
    const made = createApp(cfg); orch = made.orch;
    await new Promise((r) => { server = made.app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    const lr = await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'admin', password: 'pass-1234' }) });
    cookie = lr.headers.get('set-cookie').split(';')[0];
    viewer = await chromium.launch(); vctx = await viewer.newContext({ bypassCSP: true }); await vctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
    vp = await vctx.newPage(); await vp.goto(base + '/');
  }, 90000);
  afterAll(async () => { await viewer?.close(); await orch?.shutdown(); server?.close(); await shop?.close(); });

  it('streams genuine live video of several concurrent sessions, shows per-session state, and records playable video', async () => {
    const start = await api('POST', '/api/loadtests', { journey: 'shopping', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.7, timeoutSeconds: 20, authorized: true,
      recording: 'sample', recordSample: 2, liveView: true, shop: { ...SHOP_CFG, depth: 'cart' } });
    expect(start.status).toBe(202); const id = start.body.id;

    // per-session monitoring data while running
    await new Promise((x) => setTimeout(x, 6000));
    const list = await api('GET', `/api/loadtests/${id}/sessions`);
    expect(list.body.live).toBe(true); expect(list.body.total).toBe(3);
    const s1 = list.body.sessions.find((s) => s.id === 'u0001');
    expect(s1.status).toBe('running'); expect(s1.url).toContain(new URL(shop.url).host); expect(s1.section).toBeTruthy(); expect(s1.action).toBeTruthy();

    // 1) two sessions watched at once, each a separate continuous video
    const [p2, p3] = await Promise.all([vctx.newPage(), vctx.newPage()]);
    await Promise.all([p2.goto(base + '/'), p3.goto(base + '/')]);
    const [b, c] = await Promise.all([playLive(p2, `${base}/api/loadtests/${id}/live/u0002`), playLive(p3, `${base}/api/loadtests/${id}/live/u0003`)]);
    for (const r of [b, c]) { expect(r.state, r.msg).toBe('playing'); expect(r.w).toBe(640); expect(r.advancing, JSON.stringify(r.samples)).toBe(true); }
    await p2.close(); await p3.close();

    // 2) live video of session u0001 (also being recorded at the same time)
    const a = await playLive(vp, `${base}/api/loadtests/${id}/live/u0001`);
    expect(a.state, a.msg).toBe('playing'); expect(a.w).toBe(640); expect(a.h).toBeGreaterThan(300);
    expect(a.advancing, JSON.stringify(a.samples)).toBe(true); expect(a.t2).toBeGreaterThan(a.t1);
    expect(a.variance).toBeGreaterThan(50);                              // real picture, not a black/blank frame

    // closing the viewers stops the streams (no leftover encoders)
    await new Promise((x) => setTimeout(x, 2500));
    const after = await api('GET', `/api/loadtests/${id}/sessions`);
    expect(after.body.sessions.some((s) => s.live)).toBe(false);

    // finish, then recordings
    const st = await wait(id);
    expect(st.status).toBe('completed');
    const fin = await api('GET', `/api/loadtests/${id}/sessions`);
    expect(fin.body.live).toBe(false); expect(fin.body.total).toBe(3);
    expect(fin.body.sessions.every((s) => s.status === 'finished')).toBe(true);
    const recs = await api('GET', `/api/loadtests/${id}/recordings`);
    expect(recs.body.recordings.length).toBeGreaterThanOrEqual(2);
    expect(new Set(recs.body.recordings.map((r) => r.sid)).size).toBe(2); // sample of 2 users only
    for (const r of recs.body.recordings) {
      const f = await fetch(`${base}/api/loadtests/${id}/recordings/${r.file}`, { headers: { cookie } });
      expect(f.status).toBe(200); expect(f.headers.get('content-type')).toContain('video/webm');
      const buf = Buffer.from(await f.arrayBuffer());
      expect(buf.length).toBeGreaterThan(2000); expect(buf.subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // real WebM (EBML) file
    }
    const pb = await play(`${base}/api/loadtests/${id}/recordings/${recs.body.recordings[0].file}`, 3500);
    expect(pb.error).toBeFalsy(); expect(pb.w, JSON.stringify(pb)).toBeGreaterThan(0); expect(pb.frames2, JSON.stringify(pb)).toBeGreaterThan(0);
    // live endpoint refuses once the test is over; unauthenticated access is refused
    expect((await api('GET', `/api/loadtests/${id}/live/u0001`)).status).toBe(404);
    expect((await fetch(`${base}/api/loadtests/${id}/recordings/${recs.body.recordings[0].file}`)).status).toBe(401);
  }, 240000);

  it('rejects recording for sandbox-order runs and path tricks', async () => {
    const r = await api('POST', '/api/loadtests', { journey: 'shopping', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.1, timeoutSeconds: 15, authorized: true, sandboxConfirmed: true, recording: 'sample', shop: { ...SHOP_CFG } });
    expect(r.status).toBe(400);
    expect((await fetch(`${base}/api/loadtests/x/recordings/..%2F..%2Fsecret.webm`, { headers: { cookie } })).status).toBe(400);
  }, 30000);
});
