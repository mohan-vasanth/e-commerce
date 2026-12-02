import React, { useEffect, useRef, useState } from 'react';
import { call } from './api.js';
import { Tile, fmtMs, statusText } from './ui.jsx';

const ago = (t, now) => (t ? (now - t < 1500 ? 'just now' : `${Math.round((now - t) / 1000)}s ago`) : '-');
const pageName = (url) => { try { const p = new URL(url).pathname; if (p === '/' || !p) return 'Homepage'; if (/\/p\//.test(p)) return 'Product page'; if (/\/c\//.test(p)) return 'Category'; if (/cart/.test(p)) return 'Cart'; if (/checkout/.test(p)) return 'Checkout'; if (/\/order\/.*placed/.test(p)) return 'Order placed'; if (/orders/.test(p)) return 'My Orders'; if (/sign|login/.test(p)) return 'Sign in'; return p.split('/').filter(Boolean).slice(0, 2).join(' / '); } catch { return '-'; } };

/** Clock that re-renders every second so "last activity" stays honest between server updates. */
function useNow() { const [n, setN] = useState(Date.now()); useEffect(() => { const t = setInterval(() => setN(Date.now()), 1000); return () => clearInterval(t); }, []); return n; }

/** Per-user live journey: the 15 real steps with their current status and a separate progress bar for each user. */
export function JourneyRail({ sessions, runLive }) {
  const now = useNow();
  const rows = sessions.filter((s) => s.cod && s.cod.journey);
  if (!rows.length) return null;
  return (
    <div className="card" id="live-users"><h3>Live shopping journey per user</h3>
      <p className="muted small">Each step changes the moment the real browser starts or finishes that action. WAITING = not reached yet. Nothing here is estimated or simulated.</p>
      <div className="jgrid">{rows.map((s) => {
        const c = s.cod, j = c.journey, done = j.filter((x) => x.status === 'PASS').length, cur = j.find((x) => x.status === 'RUNNING');
        const bad = j.find((x) => ['FAILED', 'BLOCKED', 'UNVERIFIED'].includes(x.status)); const completed = c.journeyDone === 'COMPLETED';
        return (
          <div key={s.id} className={`jcard ${bad ? 'bad' : completed ? 'good' : ''}`}>
            <div className="row between"><b>{s.id}</b><span className={`jchip ${completed ? 'COMPLETED' : bad ? bad.status : cur ? 'RUNNING' : 'WAITING'}`}>{completed ? 'COMPLETED' : bad ? statusText(bad.status) : cur ? 'RUNNING' : s.status === 'finished' ? 'COMPLETED' : 'WAITING'}</span></div>
            <div className="bar small"><div style={{ width: `${Math.round((done / j.length) * 100)}%` }} /></div>
            <div className="muted small">{done} of {j.length} steps passed · last activity {ago(s.lastActivity, now)}</div>
            <div className="jfacts">
              <div><span>Browser</span><b>{s.status === 'running' ? 'open' : s.status}</b></div>
              <div><span>Page</span><b>{s.url ? pageName(s.url) : '-'}</b></div>
              <div className="wide"><span>URL</span><code title={s.url}>{s.url || '-'}</code></div>
              <div className="wide"><span>Doing now</span><b>{cur ? cur.label : s.action || '-'}{s.action && cur ? ` · ${s.action}` : ''}</b></div>
              <div><span>Product</span><b>{c.product ? c.product.name : '-'}</b></div>
              <div><span>Price</span><b>{c.product ? `₹${c.product.priceInr}` : '-'}</b></div>
              <div><span>Order ID</span><b>{c.orderId || '-'}</b></div>
              <div><span>Order status</span><b>{c.orderStatus || '-'}</b></div>
            </div>
            <ol className="jsteps">{j.map((x, i) => <li key={i} className={`jstep ${x.status}`} title={x.at ? new Date(x.at).toLocaleTimeString() : 'not reached'}><span className="jn">{i + 1}</span><span className="jl">{x.label}</span><span className={`jchip ${x.status}`}>{statusText(x.status)}</span></li>)}</ol>
            {s.error && <div className="err small">{s.error}</div>}
          </div>);
      })}</div>
    </div>
  );
}

/** Live counters straight from the running workers. Browser-observed timings are labelled as such: they are not server-side metrics. */
export function LiveMetrics({ run, counts }) {
  const h = run?.http?.target, st = h?.status || {}, c = run?.counts || {}, w = run?.workers || [];
  const peak = (k) => { const v = w.map((x) => x[k]).filter((x) => x != null); return v.length ? `${Math.max(...v)}%` : 'Unavailable'; };
  return (
    <div id="live-metrics">
      <h3 className="sect">Live performance <span className="muted small">(measured by the real browsers; not server-side metrics)</span></h3>
      <div className="metrics">
        <Tile label="Total virtual users" value={run?.users ?? 0} />
        <Tile label="Active users" value={counts.running ?? 0} tone="good" />
        <Tile label="Completed users" value={counts.finished ?? 0} />
        <Tile label="Failed users" value={counts.failed ?? 0} tone={counts.failed ? 'bad' : ''} />
        <Tile label="Waiting users" value={counts.waiting ?? 0} />
        <Tile label="Requests / second" value={h?.rps ?? '-'} />
        <Tile label="Total HTTP requests" value={h?.requests ?? 0} />
        <Tile label="HTTP 2xx" value={st['2xx'] ?? 0} tone="good" />
        <Tile label="HTTP 4xx" value={st['4xx'] ?? 0} tone={st['4xx'] ? 'bad' : ''} />
        <Tile label="HTTP 5xx" value={st['5xx'] ?? 0} tone={st['5xx'] ? 'bad' : ''} />
        <Tile label="Avg response (browser-seen)" value={fmtMs(h?.avg)} />
        <Tile label="P50 response" value={fmtMs(h?.p50)} />
        <Tile label="P95 response" value={fmtMs(h?.p95)} />
        <Tile label="P99 response" value={fmtMs(h?.p99)} />
        <Tile label="Avg page load" value={fmtMs(run?.avgPageLoadMs ?? run?.pageLoad?.avg)} hint="Whole page navigations as measured in the browser" />
        <Tile label="Browser crashes" value={c.crashes ?? 0} tone={c.crashes ? 'bad' : ''} />
        <Tile label="Timeouts" value={c.timeouts ?? 0} tone={c.timeouts ? 'bad' : ''} />
        <Tile label="Test machine CPU" value={peak('cpuPct')} hint="The machine running the browsers, not your website server" />
        <Tile label="Test machine RAM" value={peak('memPct')} />
        <Tile label="Browser processes" value={run?.procs?.browsers ?? 0} hint={`${run?.procs?.sessionsOpen ?? 0} open pages`} />
      </div>
      <WorkerTable workers={w} />
    </div>
  );
}

/** One row per browser worker (machine), straight from what that worker reports. Totals above are the sum of these rows. */
export function WorkerTable({ workers }) {
  if (!workers || !workers.length) return null;
  const tone = { running: 'RUNNING', degraded: 'BLOCKED', lost: 'FAILED', finished: 'COMPLETED' };
  const pct = (v) => (v == null ? '-' : `${v}%`);
  return (
    <div className="card" id="live-workers"><h3>Browser workers <span className="muted small">({workers.length} {workers.length === 1 ? 'machine' : 'machines'}; each number is reported by that worker)</span></h3>
      <div className="scroll"><table className="sess"><thead><tr><th>Worker</th><th>Status</th><th>Users (now / max)</th><th>Browsers</th><th>Open pages</th><th>CPU</th><th>RAM</th><th>HTTP requests</th><th>Journeys ok / failed</th><th>Last report</th></tr></thead><tbody>
        {workers.map((x) => <tr key={x.id} className={x.state === 'lost' ? 'rowbad' : ''}><td><b>{x.id}</b>{x.hostname ? <div className="muted small">{x.hostname}</div> : null}</td><td><span className={`jchip ${tone[x.state] || 'WAITING'}`}>{x.state}</span>{x.failures ? <span className="muted small"> {x.failures} missed poll(s)</span> : null}</td>
          <td>{x.assigned} / {x.capacity ?? '-'}</td><td>{x.browsers ?? '-'}</td><td>{x.sessionsOpen ?? '-'}</td><td>{pct(x.cpuPct)}</td><td>{pct(x.memPct)}</td><td>{x.requests}</td><td>{x.journeysOk} / {x.journeysFailed}</td>
          <td>{x.lastSeenMs == null ? '-' : x.lastSeenMs < 2500 ? 'just now' : `${Math.round(x.lastSeenMs / 1000)}s ago`}{x.rttMs != null ? <span className="muted small"> · {x.rttMs} ms</span> : null}</td></tr>)}
      </tbody></table></div>
    </div>
  );
}

/** Cloudflare verification: each state shown separately with its exact reason; diagnostics and the screenshot (no cookies, tokens or credentials) are one click away. */
export function CloudflarePanel({ runId, running = false, items: given = null }) {
  const [items, setItems] = useState(given);
  useEffect(() => {
    if (given) { setItems(given); return undefined; }
    if (!runId) return undefined; let dead = false;
    const load = async () => { try { const r = await call('GET', `/api/loadtests/${runId}/cloudflare`); if (!dead) setItems(r.cloudflare); } catch { /* not ready */ } };
    load(); const t = running ? setInterval(load, 4000) : null; return () => { dead = true; if (t) clearInterval(t); };
  }, [runId, running, given]);
  if (!items || !items.length) return null;
  const bad = items.filter((c) => !c.ok), first = bad[0] || items[0];
  return (
    <div className={`card ${bad.length ? 'cf-bad' : 'cf-ok'}`} id="cloudflare">
      <h3>{bad.length ? '⛔' : '✔'} Cloudflare verification: {first.label}</h3>
      {bad.length > 0
        ? <p className="err" style={{ whiteSpace: 'normal' }}><b>The shopping journey was stopped.</b> {first.message}</p>
        : <p className="ok small">The website showed a verification and it completed successfully. The test continued by itself; nothing was clicked, refreshed or bypassed.</p>}
      <div className="scroll"><table className="sess"><thead><tr><th>User</th><th>State</th><th>When</th><th>Waited</th><th>What happened</th></tr></thead><tbody>
        {items.map((c, i) => <tr key={i}><td>{c.sessionId}</td><td><span className={`jchip ${c.ok ? 'PASS' : c.state === 'pending' ? 'BLOCKED' : 'FAILED'}`}>{c.label}</span></td><td>{new Date(c.at).toLocaleTimeString()}</td><td>{Math.round((c.waitedMs || 0) / 1000)} s{c.manualWait ? ' (for the authorized tester)' : ''}</td><td style={{ whiteSpace: 'normal' }}>{c.ok ? c.reason : c.reason}</td></tr>)}
      </tbody></table></div>
      {items.filter((c) => c.diagnostics).map((c, i) => (
        <details key={i}><summary>Diagnostics for {c.sessionId}: {c.label}</summary>
          <pre className="small" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify({ ...c.diagnostics, screenshot: undefined, hasScreenshot: undefined }, null, 2)}</pre>
          {c.diagnostics.screenshot ? <img className="vid" src={c.diagnostics.screenshot} alt="Screenshot of the verification page" style={{ maxWidth: 520 }} /> : c.diagnostics.hasScreenshot ? <p className="muted small">The screenshot loads when the test finishes.</p> : null}
        </details>))}
      <p className="muted small">Cloudflare is never bypassed. If it keeps rejecting the test browser, AsureMart must give this machine authorized staging access: <code>docs/AUTHORIZED-STAGING-ACCESS.md</code>. In Visible windows mode an authorized tester can complete a check by hand; the test waits and never touches it.</p>
    </div>
  );
}

/** Health of every worker machine BEFORE a run (and while idle): reachable, CPU, RAM, free browser slots and active users. Refreshes every 5 s. */
export function WorkersPanel({ browser = 'headless' }) {
  const [w, setW] = useState(null); const [err, setErr] = useState('');
  useEffect(() => {
    let dead = false; const load = async () => { try { const r = await call('GET', `/api/workers/health?mode=${browser === 'headed' ? 'headed' : 'headless'}`); if (!dead) { setW(r.workers); setErr(''); } } catch (e) { if (!dead) setErr(e.message); } };
    load(); const t = setInterval(load, 5000); return () => { dead = true; clearInterval(t); };
  }, [browser]);
  if (err) return <div className="card"><p className="muted small">Worker health unavailable: {err}</p></div>;
  if (!w) return null;
  const tone = { ok: 'PASS', down: 'FAILED', unauthorized: 'FAILED', 'no-browser': 'FAILED', busy: 'BLOCKED', overloaded: 'BLOCKED', 'no-capacity': 'BLOCKED' };
  const slots = w.reduce((n, x) => n + (x.usable ? x.maxSessions : 0), 0);
  return (
    <div className="card" id="worker-health"><div className="row between"><h3>Browser workers <span className="muted small">({w.length} {w.length === 1 ? 'machine' : 'machines'})</span></h3><span className="muted small">{slots} browser slot(s) free across healthy workers</span></div>
      <div className="scroll"><table className="sess"><thead><tr><th>Worker</th><th>Health</th><th>CPU</th><th>RAM</th><th>Free browser slots</th><th>Active users</th><th>Chromium</th><th>Live video</th><th>Latency</th></tr></thead><tbody>
        {w.map((x) => <tr key={x.id}><td><b>{x.id}</b><div className="muted small">{x.hostname || (x.kind === 'local' ? 'this machine' : '-')}</div></td>
          <td><span className={`jchip ${tone[x.state] || 'WAITING'}`}>{x.state === 'ok' ? 'healthy' : x.state}</span>{x.reason ? <div className="muted small" style={{ whiteSpace: 'normal' }}>{x.reason}</div> : null}</td>
          <td>{x.cpuPct == null ? '-' : `${x.cpuPct}%`}</td><td>{x.memPct == null ? '-' : `${x.memPct}%`}{x.freeMb != null ? <div className="muted small">{x.freeMb} MB free</div> : null}</td>
          <td>{x.usable ? x.maxSessions : 0}{x.reportedMaxSessions != null && x.reportedMaxSessions !== x.maxSessions ? <span className="muted small"> (reports {x.reportedMaxSessions})</span> : null}</td><td>{x.activeUsers ?? '-'}</td>
          <td>{x.browserInstalled == null ? '-' : x.browserInstalled ? 'installed' : 'missing'}</td><td>{x.liveVideo == null ? '-' : x.liveVideo ? 'yes' : 'screenshots only'}</td><td>{x.rttMs == null ? '-' : `${x.rttMs} ms`}</td></tr>)}
      </tbody></table></div>
      <p className="muted small">A worker that is down, rejects the token, is busy or overloaded gets no browsers. Tests only start when the healthy workers can host every requested browser.</p>
    </div>
  );
}

/** Real-time table of the requests the browsers actually made. Headers, cookies, tokens and bodies are never recorded. */
export function ApiMonitor({ runId, running, users }) {
  const [data, setData] = useState(null); const [user, setUser] = useState(''); const [status, setStatus] = useState(''); const [q, setQ] = useState(''); const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!runId) return undefined; let dead = false;
    const qs = () => `?limit=150${user ? `&user=${encodeURIComponent(user)}` : ''}${status ? `&status=${status}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}${failed ? '&failed=1' : ''}`;
    const load = async () => { try { const r = await call('GET', `/api/loadtests/${runId}/requests${qs()}`); if (!dead) setData(r); } catch { /* not ready */ } };
    load(); const t = running ? setInterval(load, 1500) : null; return () => { dead = true; if (t) clearInterval(t); };
  }, [runId, running, user, status, q, failed]);
  return (
    <div className="card" id="live-api"><div className="row between"><h3>Live API requests {data ? <span className="muted small">({data.matched} match · {data.failedInLog} failed in the last {data.total})</span> : null}</h3>
      <div className="row"><select value={user} onChange={(e) => setUser(e.target.value)} aria-label="User"><option value="">All users</option>{users.map((u) => <option key={u} value={u}>{u}</option>)}</select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"><option value="">All statuses</option><option value="2xx">2xx</option><option value="3xx">3xx</option><option value="4xx">4xx</option><option value="5xx">5xx</option><option value="401">401</option><option value="403">403</option><option value="failed">Failed</option></select>
        <input placeholder="Filter endpoint..." value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check inl"><input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} /> Failures only</label></div></div>
      <p className="muted small">{data?.note || 'Waiting for the first requests...'}{data?.dropped ? ` ${data.dropped} older request(s) scrolled out of this window before they could be listed (they are still counted in the totals).` : ''}</p>
      <div className="scroll" style={{ maxHeight: 340 }}><table className="sess apitbl"><thead><tr><th>Time</th><th>User</th><th>Method</th><th>Endpoint</th><th>Status</th><th>Time (ms)</th><th>Result</th></tr></thead><tbody>
        {(data?.requests || []).map((r) => <tr key={`${r.user}-${r.seq}`} className={r.ok ? '' : 'rowbad'}><td>{new Date(r.t).toLocaleTimeString()}</td><td>{r.user || '-'}</td><td>{r.method}</td><td title={r.path} style={{ whiteSpace: 'normal', wordBreak: 'break-all' }}>{r.path}</td><td>{r.status || 'failed'}</td><td>{r.ms ?? '-'}</td><td>{r.ok ? <span className="jchip PASS">OK</span> : <span className="jchip FAILED">FAILED</span>}</td></tr>)}
        {data && !data.requests.length && <tr><td colSpan="7" className="muted">No requests match.</td></tr>}</tbody></table></div>
    </div>
  );
}

/** Fallback when video is unavailable: the latest ACTUAL screenshot of the user's browser, labelled as a screenshot with its capture time. */
export function LiveShot({ runId, sid }) {
  const [src, setSrc] = useState(null); const [at, setAt] = useState(null); const [err, setErr] = useState('');
  const last = useRef(null);
  useEffect(() => {
    let dead = false;
    const grab = async () => {
      try { const r = await fetch(`/api/loadtests/${runId}/snapshot/${sid}`, { credentials: 'same-origin' }); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
        const url = URL.createObjectURL(await r.blob()); if (dead) return URL.revokeObjectURL(url); if (last.current) URL.revokeObjectURL(last.current); last.current = url; setSrc(url); setAt(Number(r.headers.get('x-captured-at')) || Date.now()); setErr(''); }
      catch (e) { if (!dead) setErr(e.message); }
    };
    grab(); const t = setInterval(grab, 2500); return () => { dead = true; clearInterval(t); if (last.current) URL.revokeObjectURL(last.current); };
  }, [runId, sid]);
  return (
    <div className="vidwrap">{src ? <img className="vid" src={src} alt={`Latest screenshot of ${sid}`} /> : <div className="vid" />}
      <span className="live-dot shot" title="A screenshot, not live video">📷 SCREENSHOT{at ? ` · captured ${new Date(at).toLocaleTimeString()}` : ''}</span>
      {err && !src && <div className="vidmsg">{err}</div>}
    </div>
  );
}
