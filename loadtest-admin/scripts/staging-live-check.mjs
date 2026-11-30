// Real-site verification through the SAME API the Quick Test screen uses: discovery -> approval -> 3-user smoke test (browse only, no orders),
// while a second real browser plays one user's live video. Saves a frame of the video and the generated reports to ./reports.
// Usage: node scripts/staging-live-check.mjs https://pp.asuremart.com
import fs from 'node:fs';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { attachLive } from '../web/src/liveVideo.js';

const target = process.argv[2]; if (!target) { console.error('Usage: node scripts/staging-live-check.mjs <url>'); process.exit(2); }
const H = { 'x-requested-with': 'loadtest-admin', 'content-type': 'application/json' };
const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'a', ADMIN_PASSWORD: 'p', ALLOWED_TARGET_HOSTS: new URL(target).hostname, DB_FILE: ':memory:', RECORDINGS_DIR: './data/staging-recordings' }));
const server = await new Promise((r) => { const s = made.app.listen(0, '127.0.0.1', () => r(s)); }); const base = `http://127.0.0.1:${server.address().port}`;
const cookie = (await fetch(base + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'a', password: 'p' }) })).headers.get('set-cookie').split(';')[0];
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { ...H, cookie }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. automatic discovery (read-only), 2. journeys, 3. approval
let d = await api('POST', '/api/discovery', { targetUrl: target, authorized: true, maxCategories: 6, maxProducts: 3, pageDelayMs: 600 });
if (d.status !== 202) { console.error('discovery refused', d.body); process.exit(1); }
let disc; for (;;) { await sleep(2000); disc = (await api('GET', `/api/discovery/${d.body.id}`)).body; if (disc.status !== 'running') break; }
console.log(`discovery: ${disc.status}, ${disc.report.categories.length} categories, ${disc.report.products.length} products, pages ${disc.report.pagesVisited}`);
console.log('journeys:', disc.analysis.journeys.map((j) => `${j.id}=${j.available}`).join(' '), '| recommended:', disc.analysis.recommended);
const SHOP = ['categorySelector', 'productLinkSelector', 'productDetailSelector', 'priceSelector', 'quantitySelector', 'addToCartSelector', 'cartPath', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector'];
const sel = {}; for (const k of SHOP) { const x = disc.report.selectors[k]; if (x && x.selector && x.stability !== 'low') sel[k] = x.selector; }
const ap = await api('POST', `/api/discovery/${disc.id}/approve`, { selectors: sel }); console.log('approved selectors:', Object.keys(ap.body.approved).join(', '));

// 4. smoke test, 3 real users, browse journey, live video on, 1 recording
const payload = { journey: 'shopping', scenario: 'smoke', targetUrl: target, users: 3, mode: 'headless', rampUpMinutes: 0.5, durationMinutes: 1, timeoutSeconds: 45, authorized: true, discoveryId: disc.id,
  recording: 'sample', recordSample: 1, liveView: true, shop: { ...ap.body.config.shop, depth: disc.analysis.recommended, productsPerJourney: 1 } };
const st = await api('POST', '/api/loadtests', payload); if (st.status !== 202) { console.error('start refused', JSON.stringify(st.body)); process.exit(1); }
const id = st.body.id; console.log('test started', id);

// 5. a second real browser watches one live session
const viewer = await chromium.launch(); const ctx = await viewer.newContext(); await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
const vp = await ctx.newPage(); await vp.goto(base + '/');
let live = null;
for (let tries = 0; tries < 10 && !(live && live.advanced); tries++) {
  await sleep(5000);
  const sess = (await api('GET', `/api/loadtests/${id}/sessions`)).body.sessions.find((s) => s.status === 'running'); if (!sess) continue;
  live = await vp.evaluate(async ({ src, url }) => {
    document.querySelectorAll('video').forEach((x) => x.remove());
    const attach = (0, eval)(`(${src})`); const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.style.width = '640px'; document.body.append(v);
    let state = ''; const stop = attach(v, url, { onState: (s) => { state = s; } });
    const samples = []; let png = null, best = -1;
    for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 500)); const f = v.getVideoPlaybackQuality().totalVideoFrames; samples.push(f);
      if (v.videoWidth > 0 && f > best) { best = f; const c = document.createElement('canvas'); c.width = 640; c.height = 360; c.getContext('2d').drawImage(v, 0, 0, 640, 360); png = c.toDataURL('image/png'); } }
    const advanced = samples.some((f, i) => i >= 4 && f - samples[i - 4] >= 8);       // at least 8 new decoded frames within any 2 seconds
    const out = { state, w: v.videoWidth, samples, advanced, png }; stop(); return out;
  }, { src: attachLive.toString(), url: `${base}/api/loadtests/${id}/live/${sess.id}` });
  live.sid = sess.id; live.section = sess.section; live.action = sess.action; live.pageUrl = sess.url;
}
if (live && live.w > 0) { fs.mkdirSync('reports/ui', { recursive: true }); fs.writeFileSync('reports/ui/staging-live-frame.png', Buffer.from(live.png.split(',')[1], 'base64'));
  console.log(`LIVE VIDEO: session ${live.sid} state=${live.state} width=${live.w} advancing=${live.advanced} frames over 10s: ${live.samples[0]}..${live.samples[live.samples.length - 1]} | section="${live.section}" doing="${live.action}" page=${live.pageUrl}`); }
else console.log('LIVE VIDEO: not obtained', live && live.state);
await viewer.close();

// 6. results
let fin; for (;;) { await sleep(3000); fin = (await api('GET', `/api/loadtests/${id}/status`)).body; if (['completed', 'failed', 'stopped'].includes(fin.status)) break; }
const rep = (await api('GET', `/api/loadtests/${id}/report?format=json`)).body;
const html = await (await fetch(`${base}/api/loadtests/${id}/report?format=html`, { headers: { cookie } })).text();
fs.writeFileSync(`reports/${id}-quick.json`, JSON.stringify(rep, null, 2)); fs.writeFileSync(`reports/${id}-quick.html`, html);
const recs = (await api('GET', `/api/loadtests/${id}/recordings`)).body.recordings || [];
console.log(`RESULT ${rep.result} | users ${rep.summary.users} | journeys ok ${rep.journeys.completed} failed ${rep.journeys.failed} | crashes ${rep.summary.crashes} timeouts ${rep.summary.timeouts}`);
console.log(`navigation: ${rep.navigationMetrics.pageNavigations} page loads, avg ${rep.navigationMetrics.pageLoad.avg} ms, p95 ${rep.navigationMetrics.pageLoad.p95} ms`);
const h = rep.httpMetrics.target; console.log(`http: ${h.requests} requests, ${h.rps}/s, errors ${h.errors} (${h.errorRate}%) [4xx ${h.status['4xx']} 5xx ${h.status['5xx']} failed ${h.status.failed}], avg ${h.avg} p50 ${h.p50} p95 ${h.p95} p99 ${h.p99} ms, third-party ${rep.httpMetrics.thirdParty.requests}`);
console.log('sections:', rep.sectionResults.map((s) => `${s.section}(steps ${s.stepsOk}/${s.steps}, req ${s.requests}, err ${s.requestErrors})`).join(' '));
console.log('recommendations:', rep.recommendations.map((r) => `[${r.level}] ${r.text}`).join(' | '));
console.log(`recordings: ${recs.length} file(s)`, recs.map((r) => `${r.sid}:${r.size}B`).join(' '));
console.log(`reports/${id}-quick.json / .html written`);
await made.orch.shutdown(); server.close(); process.exit(0);
