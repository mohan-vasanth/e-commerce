// Debug helper: starts a short run through the real API and measures the raw live-video bytes per session.
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { startFixtureShop, SHOP_CFG } from '../test/fixture-shop.js';
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const shop = await startFixtureShop({ delayMs: 1500 });
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings' }));
const server = await new Promise((r) => { const s = made.app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const cookie = (await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'a', password: 'p' }) })).headers.get('set-cookie').split(';')[0];
const rec = process.argv[2] || 'off';
const r = await fetch(base + '/api/loadtests', { method: 'POST', headers: { ...H, cookie }, body: JSON.stringify({ journey: 'shopping', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.6, timeoutSeconds: 20, authorized: true, recording: rec, recordSample: 2, shop: { ...SHOP_CFG, depth: 'cart' } }) });
const { id } = await r.json(); console.log('run', id, 'recording:', rec);
await new Promise((x) => setTimeout(x, 8000));

if (process.env.BROWSER) {
  const { chromium } = await import('playwright');
  const b = await chromium.launch(); const ctx = await b.newContext(); await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
  const p = await ctx.newPage();
  p.on('requestfinished', (r) => r.url().includes('/live/') && console.log('  request finished', r.url().split('/').slice(-3).join('/')));
  p.on('requestfailed', (r) => r.url().includes('/live/') && console.log('  request FAILED', r.failure()?.errorText));
  p.on('response', (r) => r.url().includes('/live/') && console.log('  response', r.status(), JSON.stringify(r.request().headers().range || null), r.headers()['content-type']));
  await p.goto(base + '/');
  await p.evaluate((u) => { const v = document.createElement('video'); v.id = 'v'; v.muted = true; v.autoplay = true; v.src = u; document.body.append(v); v.addEventListener('error', () => console.log('video error', v.error && v.error.code, v.error && v.error.message)); window.__v = v; }, `${base}/api/loadtests/${id}/live/u0001`);
  for (let i = 0; i < 6; i++) { await new Promise((x) => setTimeout(x, 1500)); console.log('  video', JSON.stringify(await p.evaluate(() => ({ w: __v.videoWidth, ready: __v.readyState, net: __v.networkState, t: __v.currentTime, err: __v.error && __v.error.code, frames: __v.getVideoPlaybackQuality().totalVideoFrames })))); }
  await b.close();
}
for (const sid of process.env.BROWSER ? [] : ['u0001', 'u0003']) {
  const t0 = Date.now(); const res = await fetch(`${base}/api/loadtests/${id}/live/${sid}`, { headers: { cookie } });
  console.log(sid, 'HTTP', res.status, res.headers.get('content-type'));
  if (!res.ok) { console.log(await res.text()); continue; }
  let bytes = 0, first = null; const chunks = []; const reader = res.body.getReader();
  const timer = setTimeout(() => reader.cancel(), 6000);
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; if (first === null) first = Date.now() - t0; bytes += value.length; chunks.push(Buffer.from(value)); } } catch { /* cancelled */ }
  if (process.env.CAPTURE && sid === 'u0001') { (await import('node:fs')).writeFileSync('reports/ui/live-capture.webm', Buffer.concat(chunks)); console.log('  chunk sizes:', chunks.slice(0, 12).map((c) => c.length).join(',')); }
  clearTimeout(timer); console.log(sid, `first byte after ${first}ms, total ${bytes} bytes in 6s`);
}
await fetch(`${base}/api/loadtests/${id}/stop`, { method: 'POST', headers: { ...H, cookie } });
for (let i = 0; i < 40; i++) { const st = await (await fetch(`${base}/api/loadtests/${id}/status`, { headers: { cookie } })).json(); if (['completed','failed','stopped'].includes(st.status)) break; await new Promise((x) => setTimeout(x, 1000)); }
console.log('recordings:', JSON.stringify(await (await fetch(`${base}/api/loadtests/${id}/recordings`, { headers: { cookie } })).json()));
await new Promise((x) => setTimeout(x, 500)); await made.orch.shutdown(); server.close(); await shop.close(); process.exit(0);
