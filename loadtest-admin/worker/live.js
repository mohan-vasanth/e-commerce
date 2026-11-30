// Live video for ONE browser session: Chromium CDP screencast frames -> ffmpeg (VP9, realtime) -> continuous WebM stream.
// Only runs while someone is watching that session, so unwatched sessions cost nothing extra.
// This is real video (encoded WebM played by a <video> element), not periodic screenshots.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

let cached;
export function findFfmpeg() {
  if (cached !== undefined) return cached;
  const home = os.homedir();
  const bases = [process.env.PLAYWRIGHT_BROWSERS_PATH, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'), path.join(home, 'Library', 'Caches', 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')].filter(Boolean);
  const cands = process.env.FFMPEG_PATH ? [process.env.FFMPEG_PATH] : [];
  for (const b of bases) {
    try { for (const d of fs.readdirSync(b).filter((x) => x.startsWith('ffmpeg-')).sort().reverse()) for (const f of fs.readdirSync(path.join(b, d))) if (/^ffmpeg-(win64|linux|mac)/.test(f) && !f.endsWith('.txt')) cands.push(path.join(b, d, f)); } catch { /* base missing */ }
  }
  cached = cands.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
  return cached;
}

// Low-latency settings: tiny input probe (default probing waits seconds), no VP9 look-ahead, flush every packet.
const FPS = 15;
export const FFMPEG_ARGS = ['-loglevel', 'error', '-fflags', 'nobuffer', '-probesize', '200000', '-analyzeduration', '200000', '-f', 'image2pipe', '-use_wallclock_as_timestamps', '1', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an', '-vf', 'scale=640:-2',
  '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-lag-in-frames', '0', '-auto-alt-ref', '0', '-error-resilient', '1', '-b:v', '500k', '-g', '30',
  '-f', 'webm', '-live', '1', '-cluster_time_limit', '200', '-flush_packets', '1', 'pipe:1'];

/** Streams the page to `res` as video/webm until the viewer disconnects or stop() is called. */
export async function streamLive(page, res, stats = {}) {
  const bin = findFfmpeg();
  if (!bin) throw new Error('ffmpeg not found (install Playwright browsers or set FFMPEG_PATH)');
  const cdp = await page.context().newCDPSession(page);
  const dbg = process.env.LT_WORKER_LOG ? (...a) => console.error('[live]', ...a) : () => {};
  const ff = spawn(bin, FFMPEG_ARGS, { stdio: ['pipe', 'pipe', process.env.LT_WORKER_LOG ? 'inherit' : 'ignore'], windowsHide: true });
  let last = null, lastAt = 0, closed = false, keep;
  stats.bytes = 0; stats.frames = 0; stats.startedAt = Date.now();
  const stop = async (why) => {
    if (closed) return; closed = true; dbg('stop', typeof why === 'string' ? why : '', 'bytes', stats.bytes, 'frames', stats.frames); clearInterval(keep);
    try { await cdp.send('Page.stopScreencast'); } catch { /* page may be gone */ }
    try { await cdp.detach(); } catch { /* ignore */ }
    try { ff.stdin.destroy(); } catch { /* ignore */ }
    try { ff.kill('SIGKILL'); } catch { /* ignore */ }
    try { res.end(); } catch { /* ignore */ }
  };
  const feed = (buf) => { if (!closed && ff.stdin.writable && ff.stdin.writableLength < 2 * 1024 * 1024) ff.stdin.write(buf); }; // drop frames instead of buffering without bound
  ff.stdin.on('error', () => {});
  ff.stdout.on('data', (d) => { if (res.writableLength > 4 * 1024 * 1024) return stop(); stats.bytes += d.length; res.write(d); }); // very slow viewer: end the stream
  ff.on('exit', (c) => stop('ffmpeg exit ' + c)); res.on('close', () => stop('viewer closed'));
  cdp.on('Page.screencastFrame', (f) => { if (closed) return; last = Buffer.from(f.data, 'base64'); lastAt = Date.now(); stats.frames++; cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  keep = setInterval(() => { if (last) feed(last); }, 1000 / FPS); // steady 15 fps input: the newest frame is sent on a fixed clock, so still pages (tiny in VP9) and animated pages both give a smooth, fast-starting stream
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 960, maxHeight: 540, everyNthFrame: 1 });
  try { const shot = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 3000 }); last = shot; lastAt = Date.now(); } catch { /* first frame will arrive via screencast */ }
  return { stop, stats };
}
