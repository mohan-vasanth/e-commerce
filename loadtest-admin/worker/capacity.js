import os from 'node:os';
import fs from 'node:fs';
import { chromium } from 'playwright';

// Conservative per-session memory estimates (MB). These are ESTIMATES used only to refuse obviously
// unsafe runs; real usage is reported live from the worker and shown in the dashboard / report.
const MB_PER_SESSION = { headless: 200, headed: 350 };
const HEADED_MAX = 10;               // visible windows are for observation, not volume
const RESERVE_MEM_MB = 1024;         // always leave memory for OS + agent
const SESSIONS_PER_CPU = { headless: 12, headed: 1 };

export function browserInstalled() {
  try { return fs.existsSync(chromium.executablePath()); } catch { return false; }
}

export function computeCapacity(mode = 'headless', memFactor = 1) {  // shopping pages (images, scripts) use more memory
  const cpus = os.cpus().length;
  const freeMb = os.freemem() / 1048576;
  const byMem = Math.floor(Math.max(0, freeMb - RESERVE_MEM_MB) / (MB_PER_SESSION[mode] * memFactor));
  const byCpu = cpus * SESSIONS_PER_CPU[mode];
  const hard = Number(process.env.WORKER_MAX_SESSIONS || Infinity);
  let max = Math.max(0, Math.min(byMem, byCpu, hard));
  if (mode === 'headed') max = Math.min(max, HEADED_MAX);
  return { max, byMem, byCpu, cpus, freeMb: Math.round(freeMb), totalMb: Math.round(os.totalmem() / 1048576) };
}

// Real, current load-generator resource usage (CPU % since the previous call, memory %).
let prev = os.cpus();
export function sampleResources() {
  const now = os.cpus();
  let idle = 0, total = 0;
  now.forEach((c, i) => {
    const p = prev[i]; if (!p) return;
    for (const k of Object.keys(c.times)) total += c.times[k] - p.times[k];
    idle += c.times.idle - p.times.idle;
  });
  prev = now;
  const cpuPct = total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : null;
  const memPct = Math.round((1 - os.freemem() / os.totalmem()) * 1000) / 10;
  return { cpuPct, memPct };
}
