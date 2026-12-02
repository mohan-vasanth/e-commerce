import React, { useEffect, useMemo, useRef, useState } from 'react';
import { call } from './api.js';
import { attachLive } from './liveVideo.js';
import { Tile, Chart, fmtMs, fmtT, Badge, statusText } from './ui.jsx';
import { JourneyRail, LiveMetrics, ApiMonitor, LiveShot, WorkerTable, CloudflarePanel } from './LiveControl.jsx';

const STATUS_WORD = { running: 'Active', waiting: 'Waiting', finished: 'Completed', failed: 'Failed', 'not-started': 'Never started', starting: 'Starting' };
const STATUS_KIND = { running: 'running', finished: 'completed', failed: 'failed', waiting: 'stopped', starting: 'running', 'not-started': 'stopped' };

/** One live browser, shown as real video (WebM stream played through Media Source Extensions). Follows the session across journeys. */
function LiveVideo({ runId, sid }) {
  const ref = useRef(null);
  const [state, setState] = useState('connecting'); const [msg, setMsg] = useState('');
  useEffect(() => {
    let stop = null, timer = null, dead = false;
    const retry = () => { if (dead) return; setState('reconnecting'); try { stop && stop(); } catch { /* ignore */ } timer = setTimeout(connect, 1500); };
    const connect = () => { if (dead || !ref.current) return; setState('connecting'); stop = attachLive(ref.current, `/api/loadtests/${runId}/live/${sid}`, { onState: (s, m) => { setState(s); setMsg(m || ''); if (s === 'error') retry(); }, onEnded: retry }); };
    connect();
    return () => { dead = true; clearTimeout(timer); try { stop && stop(); } catch { /* ignore */ } };
  }, [runId, sid]);
  return (
    <div className="vidwrap">
      <video ref={ref} muted playsInline className="vid" />
      {state !== 'playing' && <div className="vidmsg">{msg || (state === 'reconnecting' ? 'Waiting for the next page...' : 'Connecting to the live browser...')}</div>}
      <span className="live-dot" title="Live video">● LIVE</span>
    </div>
  );
}

const COD_COLS = [['login', 'Sign in'], ['discovery', 'Product discovery'], ['eligibility', 'Eligibility (< ₹10,000)'], ['details', 'Product details'], ['add_to_cart', 'Add to Cart'], ['cod_available', 'COD available'],
  ['place_order', 'COD order placed'], ['verify_order', 'Order verified'], ['cancel_order', 'Order cancelled'], ['verify_cancel', 'Cancellation verified']];
const CHIP = { PASS: 'PASS', FAIL: 'FAIL', BLOCKED: 'BLOCKED', UNVERIFIED: 'INCONCLUSIVE', RUNNING: 'running', PENDING: 'pending', SKIPPED: 'pending' };

/** Live per-user progress for the COD journey: every step with a clear PASS / FAIL / BLOCKED / UNVERIFIED status. */
function CodLive({ sessions }) {
  const rows = sessions.filter((s) => s.cod);
  if (!rows.length) return null;
  const readiness = rows.some((s) => s.cod.mode === 'readiness');
  return (
    <div className="card"><h3>COD order &amp; cancellation: live progress per user</h3>
      {rows.filter((s) => s.cod.needsHuman).map((s) => { const left = Math.max(0, Math.round((s.cod.needsHuman.until - Date.now()) / 1000)); return (
        <div key={`h${s.id}`} className="callout" role="alert" style={{ borderWidth: 2 }}><b>⏳ ACTION NEEDED for {s.id}: tick "Verify you are human" in the test browser window.</b>
          <p className="small">The checkout window is waiting for you. Look for the orange banner at the top of that window (check your taskbar if it is behind other windows). The tool never ticks the box for you; once you do, it places the test order and cancels it. About {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} left, or press Stop.</p></div>); })}
      {readiness && <p className="warnline">Readiness check only: no approved test account was provided, so nothing is signed into, added to a cart or ordered.</p>}
      <div className="scroll"><table className="codlive"><thead><tr><th>User</th><th>Product</th>{COD_COLS.filter(([k]) => rows.some((s) => s.cod.steps[k] !== undefined)).map(([k, l]) => <th key={k}>{l}</th>)}<th>Order ID</th><th>Payment</th><th>Order status</th><th>API ms (add / order / cancel)</th><th>Shots</th><th>Error</th></tr></thead><tbody>
        {rows.map((s) => { const c = s.cod; return (
          <tr key={s.id}><td><b>{s.id}</b></td>
            <td style={{ whiteSpace: 'normal' }}>{c.product ? <>{c.product.name}<div className="muted small">₹{c.product.priceInr} · {c.product.id}</div></> : <span className="muted">discovering...</span>}</td>
            {COD_COLS.filter(([k]) => rows.some((x) => x.cod.steps[k] !== undefined)).map(([k]) => <td key={k}><Badge kind={CHIP[c.steps[k]] || 'stopped'}>{statusText(c.steps[k]) || '-'}</Badge></td>)}
            <td>{c.orderId || '-'}</td><td>{c.paymentMethod || '-'}</td><td>{c.orderStatus || '-'}</td><td>{[c.apiMs.add, c.apiMs.order, c.apiMs.cancel].map((v) => (v == null ? '-' : v)).join(' / ')}</td><td>{c.shots}</td>
            <td className="err" style={{ whiteSpace: 'normal' }}>{c.error || ''}</td></tr>); })}</tbody></table></div>
    </div>
  );
}

export default function Monitor({ run, onStop }) {
  const [list, setList] = useState(null);
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [watch, setWatch] = useState([]);            // up to 4 sessions shown as live video
  const [shotMode, setShotMode] = useState([]);       // sessions switched to labelled screenshots
  const running = run && ['running', 'stopping', 'starting'].includes(run.status);

  useEffect(() => {
    if (!run?.id) return undefined;
    let dead = false;
    const load = async () => { try { const r = await call('GET', `/api/loadtests/${run.id}/sessions?limit=300${filter !== 'all' ? `&status=${filter}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`); if (!dead) setList(r); } catch { /* not ready yet */ } };
    load(); const t = running ? setInterval(load, 2000) : null;
    return () => { dead = true; if (t) clearInterval(t); };
  }, [run?.id, running, filter, q]);

  const toggleWatch = (sid) => setWatch((w) => (w.includes(sid) ? w.filter((x) => x !== sid) : [...w.slice(-3), sid]));
  const sessions = list?.sessions || [];
  const byId = useMemo(() => Object.fromEntries(sessions.map((s) => [s.id, s])), [sessions]);
  const counts = list?.counts || {};
  const sections = useMemo(() => { const m = {}; sessions.filter((s) => s.status === 'running').forEach((s) => { m[s.section || 'Starting'] = (m[s.section || 'Starting'] || 0) + 1; }); return Object.entries(m).sort((a, b) => b[1] - a[1]); }, [sessions]);
  const series = useMemo(() => (run?.series || []).map((p) => ({ ...p, time: fmtT(p.t) })), [run?.series]);
  const c = run?.counts || {}, h = run?.http?.target;
  const peak = (k) => { const v = (run?.workers || []).map((w) => w[k]).filter((x) => x != null); return v.length ? `${Math.max(...v)}%` : 'Unavailable'; };

  return (
    <div>
      <div className="card hero">
        <div className="row between"><h2>{running ? 'Test running' : `Test ${run?.status}`} <Badge kind={run?.status}>{run?.status}</Badge></h2>
          {running && <button className="btn danger big" onClick={onStop} disabled={run.status === 'stopping'}>■ Stop test</button>}</div>
        <div className="bar"><div style={{ width: `${run?.progressPct || 0}%` }} /></div>
        <p className="muted">{run?.elapsedS ?? 0}s of about {run?.plannedS ?? '?'}s{run?.threshold && !run.threshold.hit ? ' · adding users step by step' : ''} · Test {run?.id}</p>
        {run?.threshold?.hit && <p className="warnline">⚠ {run.threshold.summary}</p>}
        {run?.error && <p className="err">{run.error}</p>}
      </div>

      <div className="card ctl"><div className="row">
        <span className="muted small">Controls:</span>
        {running && <button className="btn danger" onClick={onStop} disabled={run.status === 'stopping'}>■ Stop testing</button>}
        <button className="btn" disabled title="Pausing is not supported: browsers cannot be frozen mid-journey without distorting timings and leaving carts/orders half-done. Use Stop testing.">⏸ Pause / Resume (not supported)</button>
        <a className="btn" href="#live-users">View individual users</a><a className="btn" href="#live-api">View API requests</a><a className="btn" href="#live-errors">View errors</a>
        <a className="btn" href="#" onClick={(e) => { e.preventDefault(); document.querySelector('.tabs button:nth-child(2)')?.click(); }}>View reports</a></div></div>

      {run?.cloudflare?.length > 0 && <CloudflarePanel runId={run.id} running={running} />}
      <LiveMetrics run={run} counts={counts} />
      <WorkerTable workers={run?.workers} />
      <p className="muted small">Active/Completed/Failed count <b>users</b> (browsers). Journeys, page loads and HTTP requests are counted separately.</p>

      {run?.config?.journey === 'cod' && <JourneyRail sessions={sessions} />}
      {run?.config?.journey === 'cod' && <CodLive sessions={sessions} />}

      {sections.length > 0 && <div className="card"><h3>Where users are right now</h3><div className="row">{sections.map(([s, n]) => <span key={s} className="chip on">{s}: {n}</span>)}</div></div>}

      <div className="charts">
        <Chart title="Active users" data={series} lines={[{ key: 'active', name: 'Active browsers', color: '#2563eb' }]} />
        <Chart title="Page load time (ms)" data={series} lines={[{ key: 'avgPageLoadMs', name: 'Page load', color: '#9333ea' }]} />
        <Chart title="Browser HTTP requests per second" data={series} lines={[{ key: 'rps', name: 'Requests/s', color: '#16a34a' }]} />
        <Chart title="Test machine CPU / memory (%)" data={series.filter((p) => p.cpuPct != null)} note="Unavailable until the machine reports usage" unit="%" lines={[{ key: 'cpuPct', name: 'CPU', color: '#0891b2' }, { key: 'memPct', name: 'Memory', color: '#ca8a04' }]} />
      </div>
      <p className="muted small">CPU and memory are for the machine running the browsers (now: CPU {peak('cpuPct')}, memory {peak('memPct')} at peak). Your website server's own CPU/memory are not measured here.</p>

      {run?.errorSummary?.length > 0 && <div className="card" id="live-errors"><h3>Errors seen</h3><ul className="plain">{run.errorSummary.slice(0, 8).map((e, i) => <li key={i} className="err">• {e.message} <span className="muted">({e.count}×, at {e.step})</span></li>)}</ul></div>}

      <ApiMonitor runId={run?.id} running={running} users={sessions.map((x) => x.id)} />

      <div className="card">
        <div className="row between"><h3>Individual browsers {list ? <span className="muted">({list.total} users)</span> : null}</h3>
          <div className="row"><select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter"><option value="all">All</option><option value="running">Active</option><option value="failed">Failed</option><option value="finished">Completed</option><option value="waiting">Waiting</option></select>
            <input placeholder="Search user, page, error..." value={q} onChange={(e) => setQ(e.target.value)} /></div></div>
        <p className="muted small">{running ? 'Click a user to watch their real browser live (up to 4 at once).' : 'The test is over. Recordings (if enabled) are in the results.'}</p>

        {watch.length > 0 && running && (
          <div className="vidgrid">{watch.map((sid) => { const s = byId[sid]; return (
            <div key={sid} className="vidcard">
              <div className="row between"><b>{sid}</b><div className="row">{s && s.lastActivity && <span className="muted small">active {Math.max(0, Math.round((Date.now() - s.lastActivity) / 1000))}s ago</span>}{s && <Badge kind={STATUS_KIND[s.status]}>{STATUS_WORD[s.status] || s.status}</Badge>}<button className="linkbtn" onClick={() => toggleWatch(sid)}>close</button></div></div>
              {shotMode.includes(sid) ? <LiveShot runId={run.id} sid={sid} /> : <LiveVideo runId={run.id} sid={sid} />}
              <div className="row small"><button className="linkbtn" onClick={() => setShotMode((m) => (m.includes(sid) ? m.filter((x) => x !== sid) : [...m, sid]))}>{shotMode.includes(sid) ? 'Switch to live video' : 'Use screenshots instead of video'}</button></div>
              <div className="vidinfo"><div><span>Section</span><b>{s?.section || '-'}</b></div><div><span>Doing</span><b>{s?.action || '-'}</b></div>
                <div className="wide"><span>Page</span><code>{s?.url || '-'}</code></div>{s?.error && <div className="wide err"><span>Error</span>{s.error}</div>}</div>
            </div>); })}</div>)}

        <div className="scroll"><table className="sess"><thead><tr><th></th><th>User</th><th>Status</th><th>Section</th><th>Doing now</th><th>Current page</th><th>Error</th></tr></thead><tbody>
          {sessions.map((s) => (
            <tr key={s.id} className={watch.includes(s.id) ? 'sel' : ''}>
              <td>{running && s.status === 'running' && <button className="btn small" onClick={() => toggleWatch(s.id)}>{watch.includes(s.id) ? 'Hide' : '▶ Watch'}</button>}</td>
              <td>{s.id}</td><td><Badge kind={STATUS_KIND[s.status]}>{STATUS_WORD[s.status] || s.status}</Badge></td><td>{s.section || '-'}</td><td style={{ whiteSpace: 'normal' }}>{s.action || '-'}</td>
              <td title={s.url}>{s.url ? s.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 40) || '/' : '-'}</td><td className={s.error ? 'err' : ''} style={{ whiteSpace: 'normal' }}>{s.error || ''}</td></tr>))}
          {!sessions.length && <tr><td colSpan="7" className="muted">{list ? 'No users match.' : 'Waiting for the browsers to start...'}</td></tr>}</tbody></table></div>
      </div>
    </div>
  );
}
