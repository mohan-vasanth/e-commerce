import React, { useEffect, useMemo, useState } from 'react';
import { call } from './api.js';
import { Tile, Chart, fmtMs, fmtT, Badge } from './ui.jsx';

const VERDICT = {
  PASS: ['✔ Passed', 'Your website handled this test within the targets.'],
  FAIL: ['✖ Needs attention', 'Some targets were missed. See what went wrong below.'],
  INCONCLUSIVE: ['? Not conclusive', 'There was not enough valid data to call this a pass or a fail. See why below.'],
};

function Recordings({ runId }) {
  const [recs, setRecs] = useState(null); const [open, setOpen] = useState(null);
  useEffect(() => { call('GET', `/api/loadtests/${runId}/recordings`).then((r) => setRecs(r.recordings)).catch(() => setRecs([])); }, [runId]);
  if (!recs) return null;
  return (
    <div className="card"><h3>Browser recordings</h3>
      {!recs.length ? <p className="muted">No recordings for this test (recording was off).</p> : (<>
        <p className="muted small">Real video of the recorded users' browsers.</p>
        <div className="row">{recs.filter((r) => !r.skipped).map((r) => <button key={r.file} className={`chip ${open === r.file ? 'on' : ''}`} onClick={() => setOpen(r.file)}>User {r.sid}{r.journey ? ` · journey ${r.journey}` : ''}{r.failed ? ' · had an error' : ''}</button>)}</div>
        {open && <div className="row"><video key={open} className="vid rec" controls autoPlay muted src={`/api/loadtests/${runId}/recordings/${open}`} /><a className="btn" href={`/api/loadtests/${runId}/recordings/${open}?download=1`}>Download video</a></div>}</>)}
    </div>
  );
}

export default function Results({ runId, onClose }) {
  const [rep, setRep] = useState(null); const [err, setErr] = useState(null);
  useEffect(() => { setRep(null); call('GET', `/api/loadtests/${runId}/report?format=json`).then(setRep).catch((e) => setErr(e.message)); }, [runId]);
  const series = useMemo(() => (rep?.series || []).map((p) => ({ ...p, time: fmtT(p.t) })), [rep]);
  if (err) return <div className="card"><p className="err">Could not load the results: {err}</p></div>;
  if (!rep) return <div className="card"><p className="muted">Loading results...</p></div>;
  const s = rep.summary, nav = rep.navigationMetrics, http = rep.httpMetrics?.target, th = rep.threshold;
  const peak = (k) => { const v = series.map((p) => p[k]).filter((x) => x != null); return v.length ? `${Math.max(...v)}%` : 'Unavailable'; };
  const [vTitle, vText] = VERDICT[rep.result];
  return (
    <div>
      <div className={`card hero verdict ${rep.result}`}>
        <div className="row between"><h2>{vTitle}</h2><Badge kind={rep.result}>{rep.result}</Badge></div>
        <p>{vText}</p>
        {rep.resultReasons?.length > 0 && <ul className="plain">{rep.resultReasons.map((r, i) => <li key={i} className="warnline">⚠ {r}</li>)}</ul>}
        {th && <p><b>{th.summary}</b></p>}
        <div className="row"><a className="btn primary" href={`/api/loadtests/${runId}/report?format=html&download=1`}>⬇ Download report (HTML)</a><a className="btn" href={`/api/loadtests/${runId}/report?format=json&download=1`}>Download data (JSON)</a>
          <a className="btn" href={`/api/loadtests/${runId}/report?format=html`} target="_blank" rel="noreferrer">Open report</a>{onClose && <button className="btn" onClick={onClose}>Close</button>}</div>
        <p className="muted small">Test {rep.testId} · {rep.startedAt ? new Date(rep.startedAt).toLocaleString() : ''} · {rep.durationSeconds}s</p>
      </div>

      <div className="metrics big">
        <Tile label="Virtual users" value={s.users} hint="Real browsers that took part" />
        <Tile label="Journeys completed" value={rep.journeys.completed} tone="good" hint="A journey is one user finishing the whole flow" />
        <Tile label="Journeys failed" value={rep.journeys.failed} tone={rep.journeys.failed ? 'bad' : ''} />
        <Tile label="Success rate" value={s.successPct == null ? '-' : `${s.successPct}%`} />
        <Tile label="Browser crashes" value={s.crashes} tone={s.crashes ? 'bad' : ''} />
        <Tile label="Timeouts" value={s.timeouts} tone={s.timeouts ? 'bad' : ''} />
        <Tile label="Test machine CPU (peak)" value={peak('cpuPct')} />
        <Tile label="Test machine memory (peak)" value={peak('memPct')} />
      </div>

      <div className="two">
        <div className="card"><h3>🌐 Browser page navigations</h3>
          <p className="muted small">How long whole pages took to load in the browser. One user makes many of these.</p>
          <div className="kv"><span>Page navigations</span><b>{nav.pageNavigations}</b><span>Average</span><b>{fmtMs(nav.pageLoad.avg)}</b><span>P95 (slowest 5%)</span><b>{fmtMs(nav.pageLoad.p95)}</b><span>P99</span><b>{fmtMs(nav.pageLoad.p99)}</b><span>Slowest</span><b>{fmtMs(nav.pageLoad.max)}</b></div></div>
        <div className="card"><h3>📡 Backend HTTP requests</h3>
          <p className="muted small">Every request the browsers sent to your site (pages, scripts, images, API calls). Not server logs. P50/P95/P99 are approximate (within about 15%).</p>
          {!http || !http.requests ? <p className="muted">No request data was collected.</p> : <div className="kv"><span>Total requests</span><b>{http.requests}</b><span>Requests per second</span><b>{http.rps ?? '-'}</b><span>Error rate</span><b className={http.errorRate > 5 ? 'err' : ''}>{http.errorRate == null ? '-' : `${http.errorRate}%`}</b>
            <span>Errors (4xx / 5xx / failed)</span><b>{http.status['4xx']} / {http.status['5xx']} / {http.status.failed}</b><span>Average</span><b>{fmtMs(http.avg)}</b><span>P50 / P95 / P99</span><b>{fmtMs(http.p50)} / {fmtMs(http.p95)} / {fmtMs(http.p99)}</b></div>}
          {rep.httpMetrics?.thirdParty?.requests > 0 && <p className="muted small">Not included above: {rep.httpMetrics.thirdParty.requests} requests to other companies' servers (analytics, fonts, ads).</p>}</div>
      </div>

      <div className="card"><h3>Results by website section</h3><div className="scroll"><table><thead><tr><th>Section</th><th>Steps OK</th><th>Steps failed</th><th>Avg step time</th><th>HTTP requests</th><th>Request errors</th><th>P95 request</th></tr></thead><tbody>
        {rep.sectionResults.map((r) => <tr key={r.section}><td>{r.section}</td><td>{r.stepsOk}</td><td className={r.stepsFailed ? 'err' : ''}>{r.stepsFailed}</td><td>{fmtMs(r.avgStepMs)}</td><td>{r.requests}</td><td className={r.requestErrors ? 'err' : ''}>{r.requestErrors}{r.requestErrorRate != null ? ` (${r.requestErrorRate}%)` : ''}</td><td>{fmtMs(r.p95RequestMs)}</td></tr>)}
        {!rep.sectionResults.length && <tr><td colSpan="7" className="muted">No section data.</td></tr>}</tbody></table></div></div>

      <div className="charts">
        <Chart title="Users over time" data={series} lines={[{ key: 'active', name: 'Active', color: '#2563eb' }]} />
        <Chart title="Requests per second" data={series} lines={[{ key: 'rps', name: 'Requests/s', color: '#16a34a' }]} />
        <Chart title="Page load time (ms)" data={series} lines={[{ key: 'avgPageLoadMs', name: 'Page load', color: '#9333ea' }]} />
        <Chart title="Test machine CPU / memory (%)" data={series.filter((p) => p.cpuPct != null)} unit="%" lines={[{ key: 'cpuPct', name: 'CPU', color: '#0891b2' }, { key: 'memPct', name: 'Memory', color: '#ca8a04' }]} />
      </div>

      <div className="card"><h3>What went wrong</h3>
        {!rep.errorSummary.length ? <p className="ok">✔ No errors were recorded.</p> : <div className="scroll"><table><thead><tr><th>Problem</th><th>Where</th><th>Times</th></tr></thead><tbody>{rep.errorSummary.map((e, i) => <tr key={i}><td style={{ whiteSpace: 'normal' }} className="err">{e.message}</td><td>{e.step}</td><td>{e.count}</td></tr>)}</tbody></table></div>}</div>

      <div className="card"><h3>What to do next</h3><ul className="plain">{rep.recommendations.map((r, i) => <li key={i} className={r.level === 'high' ? 'err' : r.level === 'medium' ? 'warnline' : ''}>{r.level === 'high' ? '🔴' : r.level === 'medium' ? '🟠' : '🟢'} {r.text}</li>)}</ul></div>
      <Recordings runId={runId} />
      <details className="card adv"><summary>Pass/fail checks and technical details</summary>
        <div className="scroll"><table><thead><tr><th>Check</th><th>Result</th><th>Target</th><th>Status</th></tr></thead><tbody>{rep.checks.map((k, i) => <tr key={i}><td>{k.name}</td><td>{k.value ?? 'No data'}</td><td>{k.threshold}</td><td><Badge kind={k.status === 'pass' ? 'PASS' : k.status === 'fail' ? 'FAIL' : 'INCONCLUSIVE'}>{k.status}</Badge></td></tr>)}</tbody></table></div></details>
    </div>
  );
}
