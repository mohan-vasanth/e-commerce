import React, { useEffect, useMemo, useState } from 'react';
import { call } from './api.js';
import { Tile, Chart, fmtMs, fmtT, Badge } from './ui.jsx';

const VERDICT = {
  BLOCKED: ['⛔ Blocked', 'The journey could not run safely (for example no approved test account, no product below ₹10,000, or COD unavailable). Nothing was reported as passed.'],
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


const SHOTS = [['product-details', 'Product details'], ['cart-after-add', 'Added to cart'], ['cart-after-remove', 'After Remove'], ['final-cart', 'Final cart']];
const CKIND = { PASS: 'PASS', FAIL: 'FAIL', BLOCKED: 'BLOCKED', UNVERIFIED: 'INCONCLUSIVE', SKIPPED: 'pending', PENDING: 'pending', INFO: 'pending' };
const COD_SHOTS = [['product-details', 'Product details'], ['cart-added', 'Added to cart'], ['cod-checkout', 'COD selected'], ['order-placed', 'COD order placed'], ['my-orders', 'My Orders'], ['order-cancelled', 'Order cancelled']];
const KIND = { PASS: 'PASS', FAILED: 'FAIL', UNVERIFIED: 'INCONCLUSIVE', SKIPPED: 'stopped', INFO: 'stopped' };

function Evidence({ runId }) {
  const [users0, setUsers] = useState(null); let users = users0; const [lb, setLb] = useState(null);
  useEffect(() => { call('GET', `/api/loadtests/${runId}/evidence`).then((r) => setUsers(r.users)).catch(() => setUsers(null)); }, [runId]);
  useEffect(() => { const k = (e) => { if (e.key === 'Escape') setLb(null); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  if (users) users = users.filter((m) => m.journey !== 'cod');
  if (!users || !users.length) return null;
  const src = (sid, f) => `/api/loadtests/${runId}/evidence/${sid}/${f}`;
  const step = (m, id) => m.steps.find((x) => x.id === id);
  return (
    <div className="card" id="evidence">
      <div className="row between"><h3>Shopping Journey Evidence</h3><a className="btn primary" href={`/api/loadtests/${runId}/evidence.zip`}>⬇ Download all evidence (ZIP with reports)</a></div>
      <p className="muted small">One independent record per virtual user. A screenshot never decides pass or fail: every step is checked against the backend response and the real cart state. Click a picture to enlarge it.</p>
      {users.map((m) => { const add = step(m, 'add_to_cart'), rem = step(m, 'remove'); return (
        <div key={m.sessionId} className="evcard">
          <div className="row between"><h4>User {m.sessionId} · {m.product ? m.product.name : <span className="muted">no product reached</span>}</h4><Badge kind={KIND[m.verdict] || 'stopped'}>{m.verdict}</Badge></div>
          <div className="evshots">{SHOTS.map(([name, label]) => { const sh = m.screenshots.find((x) => x.name === name && !x.skipped); return (
            <figure key={name}>{sh ? <img loading="lazy" src={src(m.sessionId, sh.file)} alt={`${label} for user ${m.sessionId}`} onClick={() => setLb({ url: src(m.sessionId, sh.file), caption: `User ${m.sessionId} · ${label}`, at: sh.at })} />
              : <div className="evmissing">{name === 'final-cart' ? 'Not captured' : 'Not captured (the journey ended before this step)'}</div>}<figcaption>{label}{sh && sh.suspectBlank ? <span className="warnline"> · looks blank, page may not have finished rendering</span> : null}</figcaption></figure>); })}
            {m.screenshots.filter((x) => x.name.startsWith('error-') || x.name.endsWith('-failed') || x.name.includes('failed')).map((sh) => <figure key={sh.file}><img loading="lazy" src={src(m.sessionId, sh.file)} alt="error state" onClick={() => setLb({ url: src(m.sessionId, sh.file), caption: `User ${m.sessionId} · error state`, at: sh.at })} /><figcaption className="err">Error / failure state</figcaption></figure>)}</div>
          <div className="scroll"><table><thead><tr><th>Step</th><th>Result</th><th>API endpoint</th><th>HTTP</th><th>API time</th><th>Timestamp</th></tr></thead><tbody>
            {[['Add to cart', add], ['Remove from cart', rem]].map(([label, st]) => st && <tr key={label}><td>{label}</td><td><Badge kind={KIND[st.status]}>{st.status}</Badge></td><td><code>{st.api ? `${st.api.method} ${st.api.url.replace(/^https?:\/\/[^/]+/, '')}` : '-'}</code></td>
              <td className={st.api && st.api.status >= 400 ? 'err' : ''}>{st.api ? st.api.status : '-'}</td><td>{st.api ? `${st.api.ms} ms` : '-'}</td><td>{new Date(st.at).toLocaleTimeString()}</td></tr>)}</tbody></table></div>
          {[['Add to cart checks', add], ['Remove checks', rem]].map(([label, st]) => st && (st.checks || st.error) && (
            <details key={label}><summary>{label}</summary><ul className="plain">{(st.checks || []).map((c, i) => <li key={i}><Badge kind={KIND[c.status]}>{c.status}</Badge> {c.name}{c.detail ? <span className="muted"> · {c.detail}</span> : null}</li>)}{st.error && <li className="err">{st.error}</li>}</ul></details>))}
          {m.cleanup && m.cleanup.status !== 'PASS' && <p className={m.cleanup.status === 'FAILED' ? 'err' : 'warnline'}>{m.cleanup.status === 'FAILED' ? '⚠ Cleanup FAILED: ' : 'Cleanup ' + m.cleanup.status.toLowerCase() + ': '}{m.cleanup.note}</p>}
          {m.notes && m.notes.length > 0 && <p className="muted small">{m.notes.join(' · ')}</p>}
          <p className="muted small">Finished {m.endedAt ? new Date(m.endedAt).toLocaleString() : '-'}</p>
        </div>); })}
      {lb && <div className="overlay lightbox" role="dialog" aria-modal="true" onClick={() => setLb(null)}><div className="lbbody"><div className="row between"><b>{lb.caption}</b><span className="muted small">{lb.at ? new Date(lb.at).toLocaleString() : ''}</span><button className="btn" onClick={() => setLb(null)}>Close ✕</button></div><img src={lb.url} alt={lb.caption} /></div></div>}
    </div>
  );
}

function CodEvidence({ runId, summary }) {
  const [users0, setUsers] = useState(null); const [lb, setLb] = useState(null);
  useEffect(() => { call('GET', `/api/loadtests/${runId}/evidence`).then((r) => setUsers(r.users.filter((m) => m.journey === 'cod'))).catch(() => setUsers(null)); }, [runId]);
  useEffect(() => { const k = (e) => { if (e.key === 'Escape') setLb(null); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  const users = users0;
  if (!users || !users.length) return null;
  const src = (sid, f) => `/api/loadtests/${runId}/evidence/${sid}/${f}`;
  return (
    <div className="card" id="cod-evidence">
      <div className="row between"><h3>COD Order &amp; Cancellation Evidence</h3><a className="btn primary" href={`/api/loadtests/${runId}/evidence.zip`}>⬇ Download all evidence (test-results/ ZIP with reports)</a></div>
      <p className="muted small">Orders use Cash on Delivery only, only for products displayed below ₹10,000, with approved staging accounts. Each user cancels only the order it created. A screenshot never decides pass or fail: every step is checked against the real backend response and the real page state. Click a picture to enlarge it.</p>
      {summary && <div className="metrics"><Tile label="COD orders verified" value={summary.counts.ordersOk} tone="good" /><Tile label="COD orders failed" value={summary.counts.ordersFailed} tone={summary.counts.ordersFailed ? 'bad' : ''} />
        <Tile label="Cancellations verified" value={summary.counts.cancelOk} tone="good" /><Tile label="Cancellations failed" value={summary.counts.cancelFailed} tone={summary.counts.cancelFailed ? 'bad' : ''} />
        <Tile label="Eligibility failures" value={summary.counts.eligibilityFailures} /><Tile label="Order creation (avg / P95)" value={`${fmtMs(summary.orderCreate.avg)} / ${fmtMs(summary.orderCreate.p95)}`} />
        <Tile label="Cancellation (avg / P95)" value={`${fmtMs(summary.cancel.avg)} / ${fmtMs(summary.cancel.p95)}`} /><Tile label="Journey time (avg)" value={fmtMs(summary.journey.avg)} /></div>}
      {users.map((m) => (
        <div key={m.sessionId} className="evcard">
          <div className="row between"><h4>User {m.sessionId} · {m.product ? m.product.name : <span className="muted">no product selected</span>}</h4><Badge kind={CKIND[m.verdict] || 'stopped'}>{m.verdict}</Badge></div>
          <div className="kv"><span>Mode</span><b>{m.mode === 'readiness' ? 'Readiness check only (no approved account)' : 'Full COD test'}</b><span>Account</span><b>{m.account}</b>
            <span>Product ID</span><b>{m.product ? m.product.id : '-'}</b><span>Displayed price</span><b>{m.product ? `₹${m.product.priceInr} (limit: below ₹${m.product.limitInr})` : '-'}</b>
            <span>Order ID</span><b>{m.order ? m.order.id : '-'}</b><span>Payment method</span><b>{m.paymentMethod || '-'}</b><span>Final order status</span><b>{m.orderStatus || '-'}</b></div>
          <div className="evshots">{COD_SHOTS.map(([name, label]) => { const sh = m.screenshots.find((x) => x.name === name && !x.skipped); return (
            <figure key={name}>{sh ? <img loading="lazy" src={src(m.sessionId, sh.file)} alt={`${label} for user ${m.sessionId}`} onClick={() => setLb({ url: src(m.sessionId, sh.file), caption: `User ${m.sessionId} · ${label}`, sh })} /> : <div className="evmissing">Not captured (the journey did not reach this step)</div>}
              <figcaption>{label}{sh && sh.suspectBlank ? <span className="warnline"> · looks blank</span> : null}</figcaption></figure>); })}
            {m.screenshots.filter((x) => x.name.startsWith('error-') || x.name.endsWith('-blocked') || x.name === 'cod-unavailable').map((sh) => <figure key={sh.file}><img loading="lazy" src={src(m.sessionId, sh.file)} alt="error or blocked state" onClick={() => setLb({ url: src(m.sessionId, sh.file), caption: `User ${m.sessionId} · ${sh.name}`, sh })} /><figcaption className="err">{sh.name}</figcaption></figure>)}</div>
          <div className="scroll"><table><thead><tr><th>Step</th><th>Result</th><th>API endpoint</th><th>HTTP</th><th>API time</th><th>Timestamp</th></tr></thead><tbody>
            {m.steps.map((st) => <tr key={st.id}><td>{st.label}</td><td><Badge kind={CKIND[st.status]}>{st.status}</Badge></td><td><code>{st.api ? `${st.api.method} ${st.api.url.replace(/^https?:\/\/[^/]+/, '')}` : '-'}</code></td>
              <td className={st.api && st.api.status >= 400 ? 'err' : ''}>{st.api ? st.api.status : '-'}</td><td>{st.api ? `${st.api.ms} ms` : '-'}</td><td>{new Date(st.at).toLocaleTimeString()}</td></tr>)}</tbody></table></div>
          {m.steps.filter((st) => (st.checks && st.checks.length) || st.error || st.reason || st.details).map((st) => (
            <details key={st.id}><summary>{st.label}: verification details</summary><ul className="plain">{(st.checks || []).map((c, i) => <li key={i}><Badge kind={CKIND[c.status === 'FAILED' ? 'FAIL' : c.status]}>{c.status}</Badge> {c.name}{c.detail ? <span className="muted"> · {c.detail}</span> : null}</li>)}
              {st.details && <li className="muted">{st.details}</li>}{(st.error || st.reason) && <li className="err">{st.error || st.reason}</li>}</ul></details>))}
          {m.blockedReason && <p className="warnline">⛔ BLOCKED: {m.blockedReason}</p>}
          {m.cleanup && m.cleanup.status !== 'PASS' && <p className="err">⚠ Cleanup {m.cleanup.status}: {m.cleanup.note}</p>}
          <p className="muted small">Run {m.runId} · user {m.userId} · finished {m.endedAt ? new Date(m.endedAt).toLocaleString() : '-'}</p>
        </div>))}
      {lb && <div className="overlay lightbox" role="dialog" aria-modal="true" onClick={() => setLb(null)}><div className="lbbody"><div className="row between"><b>{lb.caption}</b><span className="muted small">{lb.sh && lb.sh.at ? new Date(lb.sh.at).toLocaleString() : ''}</span><button className="btn" onClick={() => setLb(null)}>Close ✕</button></div>
        <p className="muted small">Run {lb.sh && lb.sh.runId} · user {lb.sh && lb.sh.userId}{lb.sh && lb.sh.productId ? ` · product ${lb.sh.productId} (${lb.sh.productName})` : ''}{lb.sh && lb.sh.orderId ? ` · order ${lb.sh.orderId}` : ''}</p><img src={lb.url} alt={lb.caption} /></div></div>}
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

      <Evidence runId={runId} />
      <CodEvidence runId={runId} summary={rep.codSummary} />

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
