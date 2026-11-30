// Feasibility prototype: Chromium CDP screencast -> ffmpeg (Playwright's bundled build) -> live WebM over HTTP -> <video> in a viewer browser.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { FFMPEG_ARGS } from '../worker/live.js';

const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'ms-playwright');
const dir = fs.readdirSync(base).find((d) => d.startsWith('ffmpeg-'));
const FFMPEG = path.join(base, dir, fs.readdirSync(path.join(base, dir)).find((f) => f.startsWith('ffmpeg-')));
console.log('ffmpeg:', FFMPEG);

// 1. a page with continuous motion + typing, driven in a real browser
const site = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<body style="margin:0;font:20px sans-serif"><div id=b style="width:60px;height:60px;background:#2563eb;position:absolute"></div><input id=i placeholder="type here" style="margin:100px">'+(process.env.STATIC?'':'<script>let x=0;setInterval(()=>{x=(x+6)%600;b.style.left=x+"px"},16)</script>')+'</body>'); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const target = await chromium.launch(); const page = await target.newPage({ viewport: { width: 960, height: 540 } });
await page.goto(`http://127.0.0.1:${site.address().port}`);
const type = setInterval(() => page.type('#i', 'a').catch(() => {}), 300);

// 2. live stream server: screencast -> ffmpeg -> chunked webm
let bytes = 0, ff;
const stream = http.createServer(async (q, res) => {
  if (q.url !== '/live') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<video id=v autoplay muted playsinline></video>'); }
  res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store' });
  const cdp = await page.context().newCDPSession(page);
  ff = spawn(process.env.OLDARGS ? FFMPEG : FFMPEG, process.env.OLDARGS ? ['-loglevel', 'error', '-f', 'image2pipe', '-use_wallclock_as_timestamps', '1', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an', '-vf', 'scale=640:-2', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-b:v', '500k', '-g', '30', '-f', 'webm', '-cluster_time_limit', '200', 'pipe:1'] : FFMPEG_ARGS, { stdio: ['pipe', 'pipe', 'inherit'] });
  ff.stdout.on('data', (d) => { bytes += d.length; res.write(d); });
  let last = null, frames = 0;
  cdp.on('Page.screencastFrame', (f) => { last = Buffer.from(f.data, 'base64'); frames++; ff.stdin.write(last); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  const keep = setInterval(() => { if (last && ff.stdin.writable) ff.stdin.write(last); }, 250); // keep the stream alive while the page is static
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 960, maxHeight: 540, everyNthFrame: 1 });
  q.on('close', async () => { clearInterval(keep); await cdp.send('Page.stopScreencast').catch(() => {}); ff.kill(); console.log('viewer left; screencast frames sent:', frames); });
});
await new Promise((r) => stream.listen(0, '127.0.0.1', r));

// 3. viewer: a second real browser plays the live stream in a <video> element
const viewer = await chromium.launch(); const vp = await viewer.newPage();
await vp.goto(`http://127.0.0.1:${stream.address().port}/`);
await vp.evaluate((u) => { document.getElementById('v').src = u; }, `http://127.0.0.1:${stream.address().port}/live`);
const sample = () => vp.evaluate(() => { const v = document.getElementById('v'), q = v.getVideoPlaybackQuality(); return { t: +v.currentTime.toFixed(2), w: v.videoWidth, h: v.videoHeight, frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, paused: v.paused, ready: v.readyState, err: v.error && v.error.message }; });
const cpu0 = process.cpuUsage(); const t0 = Date.now(); let b0 = bytes;
const out = [];
for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 2000)); out.push(await sample()); }
console.log(out.map((s) => JSON.stringify(s)).join('\n'));
const secs = (Date.now() - t0) / 1000;
console.log(`stream bandwidth: ${((bytes - b0) * 8 / secs / 1000).toFixed(0)} kbit/s over ${secs.toFixed(0)}s`);
const shot = await vp.screenshot({ path: 'reports/ui/live-proto-viewer.png' });
const ok = out[out.length - 1].frames > out[0].frames && out[out.length - 1].t > out[0].t && out[out.length - 1].w > 0;
console.log(ok ? 'LIVE VIDEO PLAYBACK CONFIRMED (frames and currentTime advancing)' : 'NOT PLAYING');
clearInterval(type); await viewer.close(); await target.close(); stream.close(); site.close(); process.exit(ok ? 0 : 1);
