// Debug helper: runs one login job directly on a standalone worker process and prints the raw events it emits.
import { spawn } from 'node:child_process';
import { startFixtureSite } from '../test/fixture-site.js';
const users = { 'user0@t.test': 'pw0', 'user1@t.test': 'pw1', 'user2@t.test': 'pw2' };
const site = await startFixtureSite({ users });
const proc = spawn(process.execPath, ['worker/agent.js'], { env: { ...process.env, WORKER_TOKEN: 't', WORKER_PORT: '4199', LT_WORKER_LOG: '1' }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 2500));
const H = { 'x-worker-token': 't', 'content-type': 'application/json' };
const sessions = [0, 1, 2].map((i) => ({ id: `u000${i + 1}`, index: i, username: `user${i}@t.test`, password: `pw${i}`, startOffsetMs: i * 1000, record: false }));
const cfg = { journey: 'login', mode: 'headless', targetUrl: site.url, rampUpMs: 3000, durationMs: 6000, timeoutMs: 20000, loginPath: '', authenticatedPath: '/account', successSelector: 'a[href="/logout"]', recording: 'off', evidence: {}, loginMode: 'password' };
const r = await fetch('http://127.0.0.1:4199/jobs', { method: 'POST', headers: H, body: JSON.stringify({ runId: 'dbg', config: cfg, sessions }) });
console.log('POST /jobs ->', r.status, await r.text());
for (let i = 0; i < 16; i++) {
  await new Promise((x) => setTimeout(x, 1000));
  const e = await (await fetch('http://127.0.0.1:4199/jobs/dbg/events?since=0', { headers: H })).json();
  console.log(`t=${i + 1}s events=${e.events.length} done=${e.done}`, e.events.map((x) => `${x.sessionId || ''}:${x.type}${x.message ? '(' + x.message.slice(0, 60) + ')' : ''}`).join(' '));
  if (e.done) break;
}
proc.kill(); await site.close(); process.exit(0);
