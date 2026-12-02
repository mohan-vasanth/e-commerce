// Verifies every remote worker from the DASHBOARD machine: network path, access token, Chromium, live-video support and safe capacity.
// Reads WORKER_URLS and WORKER_TOKEN (and optional WORKER_TOKENS) from the environment. It never prints a token.
//   node --env-file=.env scripts/check-workers.mjs
import { classifyWorker } from '../server/worker-health.js';

const urls = (process.env.WORKER_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
const tokens = (process.env.WORKER_TOKENS || '').split(',').map((s) => s.trim());
if (!urls.length) { console.error('WORKER_URLS is empty. Example: WORKER_URLS=http://192.168.1.21:4001,http://192.168.1.22:4001'); process.exit(2); }
const isPrivate = (h) => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(h) || h === 'localhost' || /\.local$/i.test(h);
let bad = 0;
for (const [i, raw] of urls.entries()) {
  const url = raw.replace(/\/$/, ''), id = `worker-${i + 1}`, token = tokens[i] || process.env.WORKER_TOKEN || '';
  console.log(`\n== ${id}  ${url}`);
  let host = ''; try { host = new URL(url).hostname; } catch { console.log('   FAIL  not a valid URL'); bad++; continue; }
  if (!token) { console.log('   FAIL  no token configured (WORKER_TOKEN / WORKER_TOKENS)'); bad++; continue; }
  if (url.startsWith('http://') && !isPrivate(host)) console.log('   WARN  plain http:// to a non-private address: use a VPN or a TLS proxy so the token and test traffic are not readable on the network');
  const t = Date.now(); let res;
  try { const r = await fetch(`${url}/health?journey=shopping`, { headers: { 'x-worker-token': token }, signal: AbortSignal.timeout(6000) }); res = { status: r.status, body: await r.json().catch(() => ({})), rttMs: Date.now() - t }; }
  catch (e) { res = { error: (e.cause && e.cause.code) || e.message }; }
  if (res.error) { console.log(`   FAIL  network: cannot reach the worker (${res.error}). Check: worker running, correct IP/port, Windows Firewall rule, same network.`); bad++; continue; }
  console.log(`   PASS  network reachable in ${res.rttMs} ms`);
  if (res.status === 401) { console.log('   FAIL  token rejected (the token on this machine differs from the worker\'s)'); bad++; continue; }
  console.log('   PASS  token accepted');
  // a wrong token must be refused: proves the worker really is protected
  try { const w = await fetch(`${url}/health`, { headers: { 'x-worker-token': 'wrong-token-probe' }, signal: AbortSignal.timeout(6000) }); console.log(w.status === 401 ? '   PASS  wrong token is refused (401)' : `   FAIL  a WRONG token was not refused (HTTP ${w.status})`); if (w.status !== 401) bad++; } catch { /* ignore */ }
  const b = res.body, cls = classifyWorker(res);
  console.log(`   ${b.browserInstalled ? 'PASS' : 'FAIL'}  Chromium installed${b.browserInstalled ? '' : ' - run: npx playwright install chromium'}`);
  console.log(`   ${b.liveVideo ? 'PASS' : 'WARN'}  live video (ffmpeg) ${b.liveVideo ? 'available' : 'NOT available - live view falls back to screenshots; run: npx playwright install chromium'}`);
  console.log(`   INFO  host ${b.hostname || '?'} (${b.platform || '?'}), ${b.capacity ? b.capacity.cpus : '?'} CPUs, ${b.capacity ? b.capacity.freeMb : '?'} MB free of ${b.capacity ? b.capacity.totalMb : '?'} MB, CPU ${b.resources ? b.resources.cpuPct : '?'}%, RAM ${b.resources ? b.resources.memPct : '?'}%`);
  console.log(`   ${cls.usable ? 'PASS' : 'FAIL'}  safe capacity: ${cls.usable ? `${b.capacity.max} browsers can be started now` : `NOT usable - ${cls.reason}`}`);
  if (!cls.usable) bad++;
}
console.log(`\n${bad ? `${bad} problem(s) found: fix them before starting a distributed test.` : 'All workers are healthy and ready.'}`);
process.exit(bad ? 1 : 0);
