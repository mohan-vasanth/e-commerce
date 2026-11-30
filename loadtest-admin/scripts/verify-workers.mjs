// Verifies worker connectivity, token, Chromium install and safe capacity.
// Usage: WORKER_URLS=http://host:4001,... WORKER_TOKEN=... node scripts/verify-workers.mjs [headless|headed]
const urls = (process.env.WORKER_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
const token = process.env.WORKER_TOKEN || '';
const mode = process.argv[2] === 'headed' ? 'headed' : 'headless';
if (!urls.length) { console.error('Set WORKER_URLS (and WORKER_TOKEN)'); process.exit(2); }
let total = 0, bad = 0;
for (const u of urls) {
  try {
    const r = await fetch(`${u.replace(/\/$/, '')}/health?mode=${mode}`, { headers: { 'x-worker-token': token }, signal: AbortSignal.timeout(5000) });
    if (r.status === 401) { console.log(`FAIL ${u}: token rejected`); bad++; continue; }
    const h = await r.json();
    console.log(`${h.browserInstalled ? 'OK  ' : 'FAIL'} ${u}: chromium=${h.browserInstalled} safeSessions(${mode})=${h.capacity.max} cpus=${h.capacity.cpus} freeMem=${h.capacity.freeMb}MB cpu=${h.resources.cpuPct}% mem=${h.resources.memPct}%`);
    if (h.browserInstalled) total += h.capacity.max; else bad++;
  } catch (e) { console.log(`FAIL ${u}: unreachable (${e.cause?.code || e.message})`); bad++; }
}
console.log(`Total safe ${mode} sessions across reachable workers: ${total}`);
process.exit(bad ? 1 : 0);
