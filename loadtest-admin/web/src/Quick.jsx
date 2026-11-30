import React, { useEffect, useRef, useState } from 'react';
import { call } from './api.js';
import Monitor from './Monitor.jsx';
import Results from './Results.jsx';

const MODES = [
  { id: 'smoke', title: 'Smoke test', desc: 'Exactly 3 users. A quick check that everything works.', icon: '🚦' },
  { id: 'low', title: 'Low load test', desc: '10 to 100 users at the same time.', icon: '🌱' },
  { id: 'threshold', title: 'Threshold test', desc: 'Adds users step by step to find how many your site can handle.', icon: '📈' },
  { id: 'penetration', title: 'Security test', desc: 'Coming soon. Safe security checks are not enabled yet.', icon: '🛡', disabled: true },
];
const RANGE = { smoke: [3, 3], low: [10, 100], threshold: [10, 1000] };
const SHOP_KEYS = ['categorySelector', 'productLinkSelector', 'productDetailSelector', 'priceSelector', 'quantitySelector', 'addToCartSelector', 'cartPath', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector'];
const ICON = { inspected: '✅', running: '⏳', blocked: '⛔', 'not-inspected': '➖', failed: '❌' };
const JICON = { true: '✅', false: '⛔', unknown: '❔' };

export const modeError = (mode, users) => {
  const [lo, hi] = RANGE[mode] || [0, 0];
  if (!Number.isInteger(users)) return 'Enter a whole number of users.';
  if (mode === 'smoke') return users === 3 ? null : 'Smoke testing uses exactly 3 users.';
  if (mode === 'low') return users >= lo && users <= hi ? null : 'Low testing needs 10 to 100 users.';
  if (mode === 'threshold') return users >= lo && users <= hi ? null : 'Threshold testing needs a maximum of 10 to 1,000 users.';
  return 'Choose a test mode.';
};
export const urlError = (u) => {
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return 'Use an http:// or https:// address.'; if (!x.hostname.includes('.') && x.hostname !== 'localhost') return 'That does not look like a website address.'; return null; }
  catch { return 'Enter the full address, for example https://staging.example.com'; }
};
const hostOk = (u, list) => { try { const h = new URL(u).hostname.toLowerCase(); return !list || list.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p)); } catch { return true; } };

export default function Quick({ onOpenAdvanced }) {
  const [defaults, setDefaults] = useState(null);
  const [f, setF] = useState({ url: '', mode: 'smoke', users: 3, minutes: 3, stepSec: 30, cart: false });
  const [adv, setAdv] = useState({ browser: 'headless', timeout: 30, recording: 'sample', recordSample: 2, failurePct: 5, p95Ms: 5000 });
  const [authorized, setAuthorized] = useState(false);
  const [phase, setPhase] = useState('form');          // form | analyzing | review | running | done
  const [disc, setDisc] = useState(null);              // { id, status, progress, report, analysis }
  const [err, setErr] = useState(null);
  const [run, setRun] = useState(null);
  const [confirm, setConfirm] = useState(null);        // { payload, preflight }
  const [busy, setBusy] = useState(false);
  const es = useRef(null), timer = useRef(null);

  useEffect(() => {
    call('GET', '/api/defaults').then(setDefaults).catch(() => {});
    call('GET', '/api/loadtests/active').then((a) => { if (a.id) { follow(a.id); setPhase('running'); } }).catch(() => {});
    return () => { es.current?.close(); clearInterval(timer.current); };
  }, []);

  const follow = (id) => {
    es.current?.close();
    const s = new EventSource(`/api/loadtests/${id}/stream`); es.current = s;
    s.onmessage = (e) => { const snap = JSON.parse(e.data); setRun(snap); if (['completed', 'failed', 'stopped'].includes(snap.status)) { s.close(); setPhase('done'); } };
  };

  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'number' ? (e.target.value === '' ? NaN : Number(e.target.value)) : e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const pickMode = (id) => setF({ ...f, mode: id, users: id === 'smoke' ? 3 : id === 'low' ? 10 : 50 });
  const uErr = urlError(f.url), mErr = modeError(f.mode, f.users);
  const unapproved = !uErr && defaults && !hostOk(f.url, defaults.allowedHosts);
  const canStart = !uErr && !mErr && authorized && !unapproved && phase === 'form';

  // ---- 1. analyze the website automatically ----
  const analyze = async () => {
    setErr(null); setPhase('analyzing'); setDisc({ status: 'running', progress: [] });
    try {
      const r = await call('POST', '/api/discovery', { targetUrl: f.url, authorized: true, inspectCart: f.cart, maxCategories: 8, maxProducts: 4, pageDelayMs: 600 });
      clearInterval(timer.current);
      timer.current = setInterval(async () => {
        try { const s = await call('GET', `/api/discovery/${r.id}`); setDisc(s); if (s.status !== 'running') { clearInterval(timer.current); setPhase(s.report ? 'review' : 'form'); if (!s.report) setErr([s.error || 'The website could not be analyzed.']); } } catch { /* keep polling */ }
      }, 1500);
    } catch (x) { setErr(x.issues || [x.message]); setPhase('form'); }
  };
  const cancelAnalyze = async () => { clearInterval(timer.current); if (disc?.id) await call('POST', `/api/discovery/${disc.id}/stop`).catch(() => {}); setPhase('form'); };

  // ---- 2. approve what was found, build the test, run safety checks ----
  const approveAndRun = async () => {
    setErr(null); setBusy(true);
    try {
      const rep = disc.report, sel = {};
      for (const k of SHOP_KEYS) { const x = rep.selectors[k]; if (x && x.selector && x.stability !== 'low') sel[k] = x.selector; }
      const ap = await call('POST', `/api/discovery/${disc.id}/approve`, { selectors: sel });
      const users = f.users, steps = Math.ceil(users / 10);
      const timing = f.mode === 'smoke' ? { rampUpMinutes: 0.5, durationMinutes: 1 } : f.mode === 'low' ? { rampUpMinutes: 1, durationMinutes: f.minutes } : { rampUpMinutes: (steps * f.stepSec) / 60, durationMinutes: 1 };
      const payload = { journey: 'shopping', scenario: f.mode, targetUrl: f.url, users, mode: adv.browser, ...timing, timeoutSeconds: adv.timeout, authorized: true, discoveryId: disc.id,
        recording: adv.recording, recordSample: adv.recordSample, liveView: true, shop: { ...ap.config.shop, depth: disc.analysis.recommended, productsPerJourney: 1 },
        ...(f.mode === 'threshold' ? { thresholdLimits: { failurePct: adv.failurePct, p95Ms: adv.p95Ms, stepSize: 10 } } : {}), ...(users > 100 ? { confirmText: `START ${users}` } : {}) };
      let pre; try { pre = await call('POST', '/api/loadtests/preflight', payload); } catch (x) { pre = { ok: false, issues: x.issues || [x.message] }; }
      setConfirm({ payload, preflight: pre });
    } catch (x) { setErr(x.issues || [x.message]); }
    setBusy(false);
  };
  const start = async () => {
    setBusy(true);
    try { const r = await call('POST', '/api/loadtests', confirm.payload); setConfirm(null); setRun({ id: r.id, status: 'running', counts: {}, series: [] }); follow(r.id); setPhase('running'); }
    catch (x) { setConfirm({ ...confirm, preflight: { ok: false, issues: x.issues || [x.message] } }); }
    setBusy(false);
  };
  const stop = () => call('POST', `/api/loadtests/${run.id}/stop`).catch((x) => setErr([x.message]));
  const again = () => { es.current?.close(); setRun(null); setDisc(null); setErr(null); setPhase('form'); };

  const an = disc?.analysis;
  return (
    <div>
      {phase === 'form' && (
        <section className="card">
          <h2>Test your website</h2>
          <p className="muted">Enter your <b>staging</b> website, pick a test, and press Start. The tool finds your pages by itself, so there is nothing else to set up.</p>
          <label>Website address<input className="bigin" type="url" placeholder="https://staging.example.com" value={f.url} onChange={set('url')} aria-invalid={!!uErr && f.url !== ''} /></label>
          {f.url && uErr && <p className="err small">{uErr}</p>}
          {unapproved && <p className="err small">This website is not on the approved list for testing. Ask your administrator to approve it first.</p>}
          {defaults?.allowedHosts?.[0] && !f.url && <p className="muted small">Approved: <button className="linkbtn" onClick={() => setF({ ...f, url: `https://${defaults.allowedHosts[0]}` })}>https://{defaults.allowedHosts[0]}</button></p>}

          <h3 className="group">What kind of test?</h3>
          <div className="choice">{MODES.map((m) => <button key={m.id} className={`opt ${f.mode === m.id ? 'on' : ''}`} disabled={m.disabled} onClick={() => pickMode(m.id)}><span className="oi">{m.icon}</span><b>{m.title}</b><small>{m.desc}</small></button>)}</div>

          <div className="grid">
            <label>{f.mode === 'threshold' ? 'Maximum number of users' : 'Number of users'}
              <input type="number" value={Number.isNaN(f.users) ? '' : f.users} onChange={set('users')} disabled={f.mode === 'smoke'} aria-invalid={!!mErr} /></label>
            {f.mode === 'low' && <label>Test length (minutes)<input type="number" min="1" max="60" value={f.minutes} onChange={set('minutes')} /></label>}
            {f.mode === 'threshold' && <label>Seconds per step (10 users per step)<input type="number" min="10" max="300" value={f.stepSec} onChange={set('stepSec')} /></label>}
            {f.mode === 'smoke' && <label>Test length<input value="about 1.5 minutes" disabled /></label>}
          </div>
          {mErr && <p className="err small">{mErr}</p>}
          {f.mode === 'threshold' && <p className="muted small">Users join 10 at a time. The test stops by itself when {adv.failurePct}% of users fail, pages become slower than {adv.p95Ms / 1000} seconds, or a browser crashes, and then reports how many users your site handled.</p>}

          <label className="check"><input type="checkbox" checked={f.cart} onChange={set('cart')} /> Also test <b>add to cart</b> (adds one test product to a test cart; only works if your site allows guests)</label>
          <label className="check"><input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} /> I own this website or have <b>explicit permission</b> to test it.</label>
          {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>⚠ {e}</li>)}</ul>}
          <div className="row"><button className="btn primary big" disabled={!canStart} onClick={analyze}>▶ Start Load Testing</button>
            {!canStart && <span className="muted small">{!f.url || uErr ? 'Enter a valid website address.' : mErr ? mErr : unapproved ? 'This website is not approved.' : 'Tick the permission box to continue.'}</span>}</div>

          <details className="adv"><summary>Advanced settings (optional)</summary>
            <div className="grid">
              <label>How to run the browsers<select value={adv.browser} onChange={(e) => setAdv({ ...adv, browser: e.target.value })}><option value="headless">Invisible (recommended)</option><option value="headed">Visible windows (up to about 10)</option>{defaults?.modes?.find((m) => m.id === 'distributed')?.available && <option value="distributed">Several machines</option>}</select></label>
              <label>Wait up to (seconds) per page<input type="number" min="5" max="120" value={adv.timeout} onChange={(e) => setAdv({ ...adv, timeout: Number(e.target.value) })} /></label>
              <label>Record browser video<select value={adv.recording} onChange={(e) => setAdv({ ...adv, recording: e.target.value })}><option value="off">Off</option><option value="sample">A few users</option><option value="all">All users (uses more disk and CPU)</option></select></label>
              {adv.recording === 'sample' && <label>How many users to record<input type="number" min="1" max="50" value={adv.recordSample} onChange={(e) => setAdv({ ...adv, recordSample: Number(e.target.value) })} /></label>}
              {f.mode === 'threshold' && <><label>Stop when failures exceed (%)<input type="number" min="0.1" max="50" step="0.5" value={adv.failurePct} onChange={(e) => setAdv({ ...adv, failurePct: Number(e.target.value) })} /></label>
                <label>Stop when page load P95 exceeds (ms)<input type="number" min="500" max="60000" step="500" value={adv.p95Ms} onChange={(e) => setAdv({ ...adv, p95Ms: Number(e.target.value) })} /></label></>}
            </div>
            <p className="muted small">Need sign-in, cart, checkout details or your own selectors? <button className="linkbtn" onClick={onOpenAdvanced}>Open the full advanced setup</button></p>
          </details>
        </section>)}

      {phase === 'analyzing' && (
        <section className="card hero"><h2>Looking around your website... <span className="spinner" aria-hidden /></h2>
          <p className="muted">The tool is opening your site in a real browser and finding the pages, products and buttons. Nothing is bought or submitted.</p>
          <ul className="steps-list">{Object.values((disc?.progress || []).reduce((m, p) => ({ ...m, [p.section]: p }), {})).map((p) => <li key={p.section}><span className="ico">{ICON[p.status] || '•'}</span><div><b>{p.section}</b>{p.reason && <div className="muted small">{p.reason}</div>}</div></li>)}</ul>
          <button className="btn" onClick={cancelAnalyze}>Cancel</button></section>)}

      {phase === 'review' && an && (
        <section className="card">
          <h2>Here is what was found</h2>
          <div className="tiles"><div className="tile"><strong>{disc.report.categories.filter((c) => !c.error).length}</strong><span>categories</span></div><div className="tile"><strong>{disc.report.products.length}</strong><span>products</span></div>
            <div className="tile"><strong>{disc.report.pagesVisited}</strong><span>pages checked</span></div></div>
          <h3>Journeys your site supports</h3>
          <ul className="steps-list">{an.journeys.map((j) => <li key={j.id}><span className="ico">{JICON[String(j.available)]}</span><div><b>{j.label}</b>{j.id === an.recommended && <span className="badge PASS" style={{ marginLeft: 8 }}>will be tested</span>}<div className="muted small">{j.reason}</div></div></li>)}</ul>
          {disc.report.auth.turnstile && <p className="warnline">⚠ Your sign-in page uses a Cloudflare bot check. It is never bypassed. Ask your team to allow the test machine if you need sign-in tests.</p>}
          <p>{an.summary}</p>
          {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>⚠ {e}</li>)}</ul>}
          <div className="row"><button className="btn primary big" disabled={!an.recommended || busy} onClick={approveAndRun}>{busy ? 'Checking...' : '✔ Approve and run the test'}</button><button className="btn" onClick={() => setPhase('form')}>← Change settings</button><button className="btn" onClick={analyze}>Analyze again</button></div>
          <details className="adv"><summary>Technical details (how the pages were found)</summary>
            <div className="scroll"><table><thead><tr><th>What</th><th>How it is found</th><th>Reliability</th></tr></thead><tbody>{Object.entries(disc.report.selectors).filter(([k]) => SHOP_KEYS.includes(k)).map(([k, v]) => <tr key={k}><td>{k.replace('Selector', '')}</td><td><code>{v.selector}</code></td><td>{v.stability}</td></tr>)}</tbody></table></div>
            <p className="muted small">Approving saves the reliable selectors only. Unreliable ones are left out.</p></details>
        </section>)}

      {phase === 'running' && run && <Monitor run={run} onStop={stop} />}
      {phase === 'done' && run && (<><Results runId={run.id} /><div className="row"><button className="btn primary big" onClick={again}>Run another test</button></div></>)}

      {confirm && (
        <div className="overlay" role="dialog" aria-modal="true"><div className="card dialog">
          <h2>Ready to start?</h2>
          <p>This opens <b>{confirm.payload.users}</b> real browser(s) on <b>{confirm.payload.targetUrl}</b> and they will {confirm.payload.shop.depth === 'browse' ? 'browse your pages' : 'browse and use the cart'}. No orders are placed.</p>
          <h4>Safety checks</h4>
          {confirm.preflight.workers?.map((w, i) => <p key={i} className="small">{w.id ? `✔ ${w.id}: can safely run up to ${w.maxSessions} browsers` : `✔ Website reachable (HTTP ${w.httpStatus})`}</p>)}
          {confirm.preflight.issues?.map((s, i) => <p key={i} className="err">⚠ {s}</p>)}
          {confirm.preflight.ok && <p className="ok">✔ All checks passed</p>}
          <div className="row end"><button className="btn" onClick={() => setConfirm(null)}>Cancel</button><button className="btn primary big" disabled={!confirm.preflight.ok || busy} onClick={start}>{busy ? 'Starting...' : 'Start test'}</button></div>
        </div></div>)}
    </div>
  );
}
