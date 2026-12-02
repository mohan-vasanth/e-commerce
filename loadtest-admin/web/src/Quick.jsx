import React, { useEffect, useRef, useState } from 'react';
import { call } from './api.js';
import Monitor from './Monitor.jsx';
import Results from './Results.jsx';
import { WorkersPanel, CloudflarePanel } from './LiveControl.jsx';
import { codScenarioAllowed, COD_SCENARIO_ERROR } from '../../lib/cod-policy.js';

const MODES = [
  { id: 'smoke', title: 'Smoke test', desc: 'Exactly 3 users. A quick check that everything works.', icon: '🚦' },
  { id: 'low', title: 'Low load test', desc: '10 to 100 users at the same time.', icon: '🌱' },
  { id: 'threshold', title: 'Threshold test', desc: 'Adds users step by step to find how many your site can handle.', icon: '📈' },
  { id: 'penetration', title: 'Security test', desc: 'Coming soon. Safe security checks are not enabled yet.', icon: '🛡', disabled: true },
];
const RANGE = { smoke: [3, 3], low: [10, 100], threshold: [10, 1000] };
/** COD order + cancellation is offered only in Low and Threshold (the server and the worker enforce the same rule). */
export const codModeOk = (mode) => codScenarioAllowed(mode);
export const defaultUsers = (mode) => (mode === 'smoke' ? 3 : mode === 'low' ? 10 : 50);
/** How deep the shopping journey goes: browse-only unless the user ticked add-to-cart AND the website supports it (never deeper than the cart here). Exported for tests. */
export const journeyDepth = (cartTicked, recommended) => (cartTicked && ['cart', 'checkout', 'order'].includes(recommended) ? 'cart' : 'browse');
const SHOP_KEYS = ['categorySelector', 'productLinkSelector', 'productDetailSelector', 'priceSelector', 'quantitySelector', 'addToCartSelector', 'cartPath', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector'];
const parseAccounts = (text) => {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rows.length && /^(email|e-mail|username|user|login|account)\s*,/i.test(rows[0])) rows.shift();   // header row (email,password / username,password ...)
  return rows.map((l) => { const i = l.indexOf(','); return { username: l.slice(0, i).trim(), password: l.slice(i + 1).trim() }; }).filter((a) => a.username && a.password);
};
/** CSV files (email,password) and/or saved-session .json files (made with scripts/save-session.mjs). One account per session file. */
const loadAccountFiles = async (files) => {
  const out = [];
  for (const fl of files) {
    const text = await fl.text();
    if (/\.json$/i.test(fl.name)) {
      try { const j = JSON.parse(text), st = j.storageState || j; if (st && Array.isArray(st.cookies)) out.push({ username: j.username || `session-${out.length + 1}`, storageState: st }); } catch { /* not a valid session file */ }
    } else out.push(...parseAccounts(text));
  }
  return out;
};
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
export const codUsersError = (n) => (Number.isInteger(n) && n >= 1 && n <= 5 ? null : 'COD order testing uses 1 to 5 users. Start with 1.');
export const urlError = (u) => {
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return 'Use an http:// or https:// address.'; if (!x.hostname.includes('.') && x.hostname !== 'localhost') return 'That does not look like a website address.'; return null; }
  catch { return 'Enter the full address, for example https://staging.example.com'; }
};
const hostOk = (u, list) => { try { const h = new URL(u).hostname.toLowerCase(); return !list || list.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p)); } catch { return true; } };

export default function Quick({ onOpenAdvanced }) {
  const [defaults, setDefaults] = useState(null);
  const [f, setF] = useState({ url: '', mode: 'smoke', users: 3, minutes: 3, stepSec: 30, cart: false, evidence: false, cod: false, navLabel: 'Electrical' });
  const [codApproved, setCodApproved] = useState(false);
  const [codNote, setCodNote] = useState('');              // why COD was switched off (shown next to the mode buttons)
  const [typed, setTyped] = useState('');
  const [upAccounts, setAccounts] = useState([]);            // CSV rows and uploaded session files
  const [sessFiles, setSessFiles] = useState(null);          // session files found on the dashboard machine (names and checks only, never contents)
  const [picked, setPicked] = useState([]);                  // chosen session file names
  const [sessCheck, setSessCheck] = useState({});            // live sign-in check result per file
  const accounts = [...upAccounts, ...picked.map((file) => ({ username: file.replace(/\.json$/, ''), sessionFile: file }))];
  const sessHost = (() => { try { return new URL(f.url).hostname; } catch { return ''; } })();
  const refreshSessions = async () => { try { setSessFiles(await call('GET', `/api/sessions?url=${encodeURIComponent(f.url || '')}`)); } catch { setSessFiles(null); } };
  const checkSession = async (file) => {
    setSessCheck((c) => ({ ...c, [file]: { busy: true } }));
    try { const r = await call('POST', '/api/sessions/validate', { targetUrl: f.url, file }); setSessCheck((c) => ({ ...c, [file]: { ok: r.ok, status: r.status, checkedAt: r.checkedAt, text: r.ok ? `${(r.live.evidence || []).join('; ')}.` : r.live.reason } })); refreshSessions(); }
    catch (e) { setSessCheck((c) => ({ ...c, [file]: { ok: false, status: 'NOT_VERIFIED', checkedAt: new Date().toISOString(), text: e.message } })); }
  };
  const [adv, setAdv] = useState({ browser: 'headless', timeout: 30, recording: 'sample', recordSample: 2, failurePct: 5, p95Ms: 5000 });
  const [authorized, setAuthorized] = useState(false);
  const [phase, setPhase] = useState('form');          // form | analyzing | review | running | done
  const [disc, setDisc] = useState(null);              // { id, status, progress, report, analysis }
  const [discKey, setDiscKey] = useState('');          // what the kept analysis was made for (website + cart inspection)
  const [err, setErr] = useState(null);
  const [run, setRun] = useState(null);
  const [confirm, setConfirm] = useState(null);        // { payload, preflight }
  const [busy, setBusy] = useState(false);
  const es = useRef(null), timer = useRef(null);

  useEffect(() => { if (f.cod && sessHost) refreshSessions(); }, [f.cod, sessHost]);   // eslint-disable-line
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
  const clearCod = () => { setCodApproved(false); setTyped(''); setAccounts([]); setPicked([]); setSessCheck({}); };
  const pickMode = (id) => {
    if (f.cod && !codModeOk(id)) { setF({ ...f, mode: id, cod: false, users: defaultUsers(id) }); clearCod(); setCodNote(`COD Order & Cancellation Testing was turned off: ${COD_SCENARIO_ERROR}`); return; }
    setCodNote(''); setF({ ...f, mode: id, users: f.cod ? f.users : defaultUsers(id) });
  };
  const uErr = urlError(f.url), mErr = f.cod ? codUsersError(f.users) : modeError(f.mode, f.users);
  const unapproved = !uErr && defaults && !hostOk(f.url, defaults.allowedHosts);
  const reuse = !!(disc && disc.report && discKey === `${f.url}|${f.cart || f.evidence}`);   // a finished analysis of this same website is kept; no repeat discovery without a reason
  const canStart = !uErr && !mErr && authorized && !unapproved && phase === 'form';

  // ---- 1. analyze the website automatically ----
  const analysisKey = `${f.url}|${f.cart || f.evidence}`;
  const analyze = async () => {
    setErr(null); setPhase('analyzing'); setDiscKey(analysisKey); setDisc({ status: 'running', progress: [] });
    try {
      const r = await call('POST', '/api/discovery', { targetUrl: f.url, authorized: true, inspectCart: f.cart || f.evidence, cartMutations: f.evidence, maxCategories: 8, maxProducts: 4, pageDelayMs: 600 });
      clearInterval(timer.current);
      timer.current = setInterval(async () => {
        try { const s = await call('GET', `/api/discovery/${r.id}`); setDisc(s); if (s.status !== 'running') { clearInterval(timer.current); setPhase(s.report ? 'review' : 'form'); if (!s.report) { setDiscKey(''); setErr([s.error || 'The website could not be analyzed.']); } } } catch { /* keep polling */ }
      }, 1500);
    } catch (x) { setErr(x.issues || [x.message]); setPhase('form'); }
  };
  const cancelAnalyze = async () => { setDiscKey(''); clearInterval(timer.current); if (disc?.id) await call('POST', `/api/discovery/${disc.id}/stop`).catch(() => {}); setPhase('form'); };

  // ---- 2. approve what was found, build the test, run safety checks ----
  const approveAndRun = async () => {
    setErr(null); setBusy(true);
    try {
      const rep = disc.report, sel = {};
      for (const k of SHOP_KEYS) { const x = rep.selectors[k]; if (x && x.selector && x.stability !== 'low') sel[k] = x.selector; }
      const ap = await call('POST', `/api/discovery/${disc.id}/approve`, { selectors: sel });
      const users = f.users, steps = Math.ceil(users / 10);
      const timing = f.mode === 'smoke' ? { rampUpMinutes: 0.5, durationMinutes: 1 } : f.mode === 'low' ? { rampUpMinutes: 1, durationMinutes: f.minutes } : { rampUpMinutes: (steps * f.stepSec) / 60, durationMinutes: 1 };
      const login = accounts.length ? { loginMode: rep.auth.method === 'email-otp' ? 'otp' : 'password', authenticatedPath: '/cart', signedOutSelector: 'main a[href*="sign-in" i], main a[href*="login" i]',
        ...(rep.selectors.loginPath ? { loginPath: rep.selectors.loginPath.selector } : {}), ...(rep.selectors.usernameSelector ? { usernameSelector: rep.selectors.usernameSelector.selector } : {}), ...(rep.selectors.submitSelector ? { submitSelector: rep.selectors.submitSelector.selector } : {}) } : {};
      if (f.cod && !codModeOk(f.mode)) { setErr([COD_SCENARIO_ERROR]); setBusy(false); return; }
      const codJob = f.cod ? { journey: 'cod', scenario: f.mode, accounts, rampUpMinutes: 0.1 * users, durationMinutes: 0.5, cod: { navLabel: f.navLabel, stagingApproved: accounts.length > 0 && codApproved }, ...login } : null;
      const evJob = f.evidence ? {
        journey: 'evidence', accounts, evidence: { navLabel: f.navLabel, cartPath: (rep.selectors.cartPath && rep.selectors.cartPath.selector) || '/cart', requireLogin: accounts.length > 0 },
        ...(accounts.length ? { loginMode: rep.auth.method === 'email-otp' ? 'otp' : 'password', authenticatedPath: '/cart', signedOutSelector: 'main a[href*="sign-in" i], main a[href*="login" i]',
          ...(rep.selectors.loginPath ? { loginPath: rep.selectors.loginPath.selector } : {}), ...(rep.selectors.usernameSelector ? { usernameSelector: rep.selectors.usernameSelector.selector } : {}), ...(rep.selectors.submitSelector ? { submitSelector: rep.selectors.submitSelector.selector } : {}) } : {}) } : null;
      const payload = { journey: 'shopping', scenario: f.mode, targetUrl: f.url, users, mode: adv.browser, ...timing, timeoutSeconds: adv.timeout, authorized: true, discoveryId: disc.id,
        recording: adv.recording, recordSample: adv.recordSample, liveView: true, shop: { ...ap.config.shop, depth: journeyDepth(f.cart, disc.analysis.recommended), productsPerJourney: 1 }, ...(evJob || {}), ...(codJob || {}),
        ...(f.mode === 'threshold' ? { thresholdLimits: { failurePct: adv.failurePct, p95Ms: adv.p95Ms, stepSize: 10 } } : {}), ...(users > 100 ? { confirmText: `START ${users}` } : {}) };
      if (evJob || codJob) delete payload.shop;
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
  const codJ = f.cod && an && disc.report ? (() => {
    const browse = an.journeys.find((j) => j.id === 'browse');
    if (!browse || !browse.available) return { available: false, reason: browse ? browse.reason : 'No products were found.' };
    if (!accounts.length) return { available: true, readiness: true, reason: 'No approved test account or saved sign-in session was selected (being signed in in your normal Chrome/Edge does not count), so only a READ-ONLY readiness check runs: product discovery, price eligibility (below ₹10,000) and the product-details screenshot. No sign-in, cart, checkout or order action happens.' };
    if (accounts.length < f.users) return { available: false, reason: `Not enough approved test accounts: ${f.users} user(s) need ${f.users} different accounts but ${accounts.length} were uploaded. Upload more or reduce the users.` };
    if (!codApproved) return { available: false, reason: 'Tick the approval box in the form: this must be an approved STAGING environment with approved test accounts and test products.' };
    return { available: true, reason: 'Full COD test: each user signs in with their own approved account, orders ONE in-stock product priced below ₹10,000 with Cash on Delivery only, verifies it in My Orders, cancels that same order and verifies the status is Cancelled.' };
  })() : null;
  const evJ = f.evidence && an && disc.report ? (() => {
    const browse = an.journeys.find((j) => j.id === 'browse'), guest = disc.report.auth.guestCartAvailable;
    if (!browse || !browse.available) return { available: false, reason: browse ? browse.reason : 'No products were found.' };
    if (guest === false && accounts.length < f.users) return { available: false, reason: `Your site needs customers to sign in before the cart works. Upload ${f.users} staging test accounts (one per user) in the form, then analyze again. Nothing bypasses your sign-in or Cloudflare.` };
    return { available: true, reason: guest === false ? 'Each user signs in with their own staging test account and gets an isolated cart.' : 'Each user gets an isolated cart.' };
  })() : null;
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
          {codNote && <p className="warnline small">{codNote}</p>}

          {f.cod ? (
            <div className="grid">
              <label>Number of users (1 to 5; start with 1)<input type="number" min="1" max="5" value={Number.isNaN(f.users) ? '' : f.users} onChange={set('users')} aria-invalid={!!mErr} /></label>
              <label>Menu to open first<input value={f.navLabel} onChange={set('navLabel')} placeholder="Electrical" /></label>
            </div>
          ) : (<>
          <div className="grid">
            <label>{f.mode === 'threshold' ? 'Maximum number of users' : 'Number of users'}
              <input type="number" min={RANGE[f.mode]?.[0]} max={RANGE[f.mode]?.[1]} value={Number.isNaN(f.users) ? '' : f.users} onChange={set('users')} aria-invalid={!!mErr} /></label>
            {f.mode === 'low' && <label>Test length (minutes)<input type="number" min="1" max="60" value={f.minutes} onChange={set('minutes')} /></label>}
            {f.mode === 'threshold' && <label>Seconds per step (10 users per step)<input type="number" min="10" max="300" value={f.stepSec} onChange={set('stepSec')} /></label>}
            {f.mode === 'smoke' && <label>Test length<input value="about 1.5 minutes" disabled /></label>}
          </div>
          {mErr && <p className="err small">{mErr}</p>}
          {f.mode === 'threshold' && <p className="muted small">Users join 10 at a time. The test stops by itself when {adv.failurePct}% of users fail, pages become slower than {adv.p95Ms / 1000} seconds, or a browser crashes, and then reports how many users your site handled.</p>}
          </>)}
          {f.cod && mErr && <p className="err small">{mErr}</p>}

          <label className="check"><input type="checkbox" checked={f.cart} onChange={set('cart')} /> Also test <b>add to cart</b> (adds one test product to a test cart; only works if your site allows guests)</label>
          <label className="check"><input type="checkbox" checked={f.evidence} onChange={(e) => setF({ ...f, evidence: e.target.checked, cod: e.target.checked ? false : f.cod })} /> Capture <b>screenshot evidence</b> of <b>add to cart</b> and <b>remove from cart</b> for every user (each user adds one product to their own test cart, then removes it)</label>
          <label className="check"><input type="checkbox" checked={f.cod} disabled={!codModeOk(f.mode)} onChange={(e) => { const on = e.target.checked && codModeOk(f.mode); setCodNote(''); setF({ ...f, cod: on, evidence: on ? false : f.evidence, users: on ? 1 : defaultUsers(f.mode) }); if (!on) { clearCod(); setErr(null); } }} /> <b>COD Order &amp; Cancellation Testing</b>: place a Cash on Delivery <b>test order</b> and cancel it, with screenshot evidence (approved staging only)</label>
          {!codModeOk(f.mode) && <p className="muted small cod-unavailable">COD Order &amp; Cancellation Testing is available only in <b>Low load</b> and <b>Threshold</b> tests. Choose one of them above to enable it.</p>}
          {f.cod && (
            <div className="card inner">
              <ul className="plain small">
                <li>✔ Only products <b>priced below ₹10,000</b> are ever selected (₹10,000 itself is excluded). Cash on Delivery is the <b>only</b> payment method ever used.</li>
                <li>✔ Each user signs in with <b>their own approved test account</b>, has its own browser, cart and order, and cancels <b>only the order it created</b>.</li>
                <li>✔ Nothing bypasses sign-in, OTP, CAPTCHA or Cloudflare. If something cannot be confirmed it is reported as UNVERIFIED or BLOCKED, never PASS.</li>
                <li>✔ Start with <b>1 user</b>. More users unlock only after a single-user run passes on this website.</li>
                <li>⚠ If the checkout shows a <b>"Verify you are human"</b> box, the Place order button stays disabled until a person ticks it. The tool never ticks or bypasses it. Open <b>Advanced settings → How to run the browsers → Visible windows</b>, start the test, and tick the box yourself when the window shows it (the test waits several minutes).</li>
              </ul>
              <label>Approved test accounts: a CSV with <code>email,password-or-test-code</code>, <b>or</b> one saved sign-in session file (<code>.json</code>) per user. Sign-in on the real site uses an emailed code that automation never handles: sign in yourself once with <code>node scripts/save-session.mjs &lt;site&gt; session-1.json</code> and upload that file. Without accounts only a read-only readiness check runs.
                <input type="file" multiple accept=".csv,.json,text/csv,text/plain,application/json" onChange={async (e) => { const fl = [...e.target.files]; if (fl.length) setAccounts(await loadAccountFiles(fl)); }} /></label>
              <span className={accounts.length >= f.users && accounts.length > 0 ? 'ok small' : 'muted small'}>{accounts.length} account(s) loaded for {f.users} user(s).</span>
              <div className="callout">
                <b>{accounts.length ? 'Sign-in session selected.' : 'No sign-in session selected: this run will only be a read-only readiness check (BLOCKED).'}</b>
                <p className="small">Being signed in to AsureMart in your normal Chrome/Edge does <b>not</b> sign in the test browser. The test browser is a separate Playwright browser with its own empty cookie jar, and this tool <b>never copies cookies, passwords or sessions from your normal browser</b>. You sign in once, yourself, inside the test browser, and save that session:</p>
                <ol className="small">
                  <li>In a terminal in the project folder run <code>node scripts/save-session.mjs {f.url || '<site-url>'} session-1.json</code>. A visible Playwright browser window opens on the site.</li>
                  <li>In that window, sign in yourself: your e-mail, Cloudflare's security check if it appears, then the 6-digit code from your e-mail. Nothing is typed or clicked for you.</li>
                  <li>The session is saved only after the real orders page confirms you are signed in, and its exact path is printed.</li>
                  <li>Come back here, press <b>refresh</b>, tick the file, press <b>Check sign-in</b> (it must say <b>SIGNED_IN</b>), then start the test.</li>
                </ol>
                <p className="small">If Cloudflare keeps blocking the test browser, stop. It is never bypassed: AsureMart must give this machine authorized staging access (<code>docs/AUTHORIZED-STAGING-ACCESS.md</code>).</p>
              </div>
              <div className="sessbox"><div className="row between"><b>Saved sign-in sessions on this computer</b><button type="button" className="linkbtn" onClick={refreshSessions}>refresh</button></div>
                {sessFiles && (!sessFiles.exists || !sessFiles.files.length) && <p className="muted small">No session file found in <code>{sessFiles.dir}</code>. Create one: <code>node scripts/save-session.mjs {f.url || '<site-url>'} session-1.json</code> (you sign in yourself; the file is saved in that folder). Then press refresh.</p>}
                {sessFiles && sessFiles.files.map((x) => { const chk = sessCheck[x.file], last = chk && !chk.busy ? chk : x.lastCheck, st = last ? last.status : null; return (
                  <div key={x.file} className="sessrow"><label className="check inl"><input type="checkbox" checked={picked.includes(x.file)} disabled={x.state !== 'ok'} onChange={(e) => setPicked(e.target.checked ? [...picked, x.file] : picked.filter((n) => n !== x.file))} /> <b>{x.file}</b></label>{' '}
                    <span className="jchip PASS" title="The file is in the sessions folder">file exists</span>{' '}
                    <span className={`jchip ${st === 'SIGNED_IN' ? 'PASS' : st ? 'BLOCKED' : 'WAITING'}`} title="Result of the last real sign-in check">{st || 'NOT_CHECKED'}</span>
                    <div className="muted small">modified {new Date(x.modifiedAt).toLocaleString()} · {x.state === 'ok' ? `${x.hostCookies} cookie(s) for ${sessHost || 'the site'}${x.expiresAt ? `, first expiry ${new Date(x.expiresAt).toLocaleString()}` : ''}` : `file problem: ${x.state}`} · {last ? `last sign-in check ${new Date(last.checkedAt).toLocaleString()}` : 'never checked: a file existing does not prove you are signed in'}</div>
                    {(x.state !== 'ok' ? x.reason : last && st !== 'SIGNED_IN' ? last.reason || last.text : '') && <div className="warnline small" style={{ whiteSpace: 'normal' }}>⛔ {x.state !== 'ok' ? x.reason : (last.reason || last.text)}</div>}
                    {st === 'SIGNED_IN' && <div className="ok small">✔ Signed in{chk && chk.text ? `: ${chk.text}` : ''}</div>}
                    <button type="button" className="btn small" disabled={x.state !== 'ok' || !f.url || chk?.busy} onClick={() => checkSession(x.file)}>{chk?.busy ? 'Checking...' : 'Check sign-in'}</button></div>); })}
                <p className="muted small">"Check sign-in" opens the site once with that session and looks at the real page (read-only). A session that is not signed in is never used: the test is reported BLOCKED.</p></div>

              <label className="check err"><input type="checkbox" checked={codApproved} onChange={(e) => setCodApproved(e.target.checked)} /> This is an <b>approved staging environment</b>. These are <b>approved test accounts</b> and <b>test products</b>; orders may be created and will be cancelled. (The server also requires the website in ORDER_ALLOWED_HOSTS.)</label>
            </div>)}
          {f.evidence && (
            <div className="card inner">
              <label>Menu to open first<input value={f.navLabel} onChange={set('navLabel')} placeholder="Electrical" /></label>
              <p className="muted small">Each user: homepage, that menu, its first child category, the first in-stock product, Add to cart, check the cart, Remove, check the cart again, with screenshots at each key step. Pass or fail is decided from the backend response and the real cart, never from a picture. No orders are placed.</p>
              <label>Test accounts (needed only if your site asks customers to sign in): CSV with <code>email,password-or-test-code</code>, one different account per user
                <input type="file" accept=".csv,text/csv,text/plain" onChange={async (e) => { const fl = e.target.files[0]; if (fl) setAccounts(parseAccounts(await fl.text())); }} /></label>
              <span className={accounts.length >= f.users ? 'ok small' : 'muted small'}>{accounts.length} account(s) loaded for {f.users} user(s). Use staging accounts only.</span>
            </div>)}
          <label className="check"><input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} /> I own this website or have <b>explicit permission</b> to test it.</label>
          {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>⚠ {e}</li>)}</ul>}
          <div className="row"><button className="btn primary big" disabled={!canStart} onClick={reuse ? () => { setErr(null); setPhase('review'); } : analyze}>▶ Start Load Testing</button>
            {canStart && reuse && <span className="muted small">Your earlier analysis of this website is kept (no need to analyze again).</span>}{!canStart && <span className="muted small">{!f.url || uErr ? 'Enter a valid website address.' : mErr ? mErr : unapproved ? 'This website is not approved.' : 'Tick the permission box to continue.'}</span>}</div>

          <details className="adv"><summary>Advanced settings (optional)</summary>
            <div className="grid">
              <label>How to run the browsers<select value={adv.browser} onChange={(e) => setAdv({ ...adv, browser: e.target.value })}><option value="headless">Invisible (recommended)</option><option value="headed">Visible windows (up to about 10)</option>{defaults?.modes?.find((m) => m.id === 'distributed')?.available && <option value="distributed">Several machines</option>}</select></label>
              {adv.browser === 'headed' ? <p className="muted small">Visible windows: if Cloudflare shows a security check, the authorized tester can complete it by hand in the window. The test waits up to a few minutes and never clicks, refreshes or retries it.</p> : adv.browser === 'headless' ? <p className="muted small">Invisible browsers: if Cloudflare shows a security check that does not complete by itself, the test stops and shows exactly why. Use Visible windows to let an authorized tester complete it by hand.</p> : null}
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
          {disc.report.cloudflare && <CloudflarePanel items={[{ ...disc.report.cloudflare, sessionId: 'discovery' }]} />}
          <div className="tiles"><div className="tile"><strong>{disc.report.categories.filter((c) => !c.error).length}</strong><span>categories</span></div><div className="tile"><strong>{disc.report.products.length}</strong><span>products</span></div>
            <div className="tile"><strong>{disc.report.pagesVisited}</strong><span>pages checked</span></div></div>
          {codJ && <div className="card inner"><b>{codJ.available ? (codJ.readiness ? '🔎' : '✅') : '⛔'} COD Order &amp; Cancellation Testing{codJ.readiness ? ' (readiness check only)' : ''}</b>{codJ.available && <span className="badge PASS" style={{ marginLeft: 8 }}>will run</span>}<div className="muted small">{codJ.reason}</div></div>}
          {evJ && <div className="card inner"><b>{evJ.available ? '✅' : '⛔'} Add to cart and remove, with screenshot evidence</b>{evJ.available && <span className="badge PASS" style={{ marginLeft: 8 }}>will be tested</span>}<div className="muted small">{evJ.reason}</div></div>}
          <h3>Journeys your site supports</h3>
          <ul className="steps-list">{an.journeys.filter((j) => (!evJ && !codJ) || j.id === 'browse').map((j) => <li key={j.id}><span className="ico">{JICON[String(j.available)]}</span><div><b>{j.label}</b>{!evJ && !codJ && j.id === an.recommended && <span className="badge PASS" style={{ marginLeft: 8 }}>will be tested</span>}<div className="muted small">{j.reason}</div></div></li>)}</ul>
          {disc.report.auth.turnstile && (f.cod || f.evidence) && <p className="warnline">⚠ Your sign-in page uses a Cloudflare bot check. It is never bypassed. Ask your team to allow the test machine if you need sign-in tests.</p>}
          {!evJ && !codJ && <p>{an.summary}</p>}
          {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>⚠ {e}</li>)}</ul>}
          <div className="row"><button className="btn primary big" disabled={(codJ ? !codJ.available : evJ ? !evJ.available : !an.recommended) || busy} onClick={approveAndRun}>{busy ? 'Checking...' : '✔ Approve and run the test'}</button><button className="btn" onClick={() => setPhase('form')}>← Change settings</button><button className="btn" onClick={analyze}>Analyze again</button></div>
          <details className="adv"><summary>Technical details (how the pages were found)</summary>
            <div className="scroll"><table><thead><tr><th>What</th><th>How it is found</th><th>Reliability</th></tr></thead><tbody>{Object.entries(disc.report.selectors).filter(([k]) => SHOP_KEYS.includes(k)).map(([k, v]) => <tr key={k}><td>{k.replace('Selector', '')}</td><td><code>{v.selector}</code></td><td>{v.stability}</td></tr>)}</tbody></table></div>
            <p className="muted small">Approving saves the reliable selectors only. Unreliable ones are left out.</p></details>
        </section>)}

      {phase !== 'running' && <WorkersPanel browser={adv.browser} />}
      {phase === 'running' && run && <Monitor run={run} onStop={stop} />}
      {phase === 'done' && run && (<><Results runId={run.id} /><div className="row"><button className="btn primary big" onClick={again}>Run another test</button></div></>)}

      {confirm && (
        <div className="overlay" role="dialog" aria-modal="true"><div className="card dialog">
          <h2>Ready to start?</h2>
          <p>This opens <b>{confirm.payload.users}</b> real browser(s) on <b>{confirm.payload.targetUrl}</b> and they will {confirm.payload.journey === 'cod' ? (confirm.payload.accounts.length ? 'place REAL TEST ORDERS with Cash on Delivery (one product each, priced below ₹10,000), then cancel those same orders, with screenshots as evidence' : 'only run a READ-ONLY readiness check (product eligibility and details; no sign-in, cart or order)') : confirm.payload.journey === 'evidence' ? 'each add one product to their own test cart, remove it again, and take screenshots as evidence' : confirm.payload.shop.depth === 'browse' ? 'browse your pages' : 'browse and use the cart'}. {confirm.payload.journey === 'cod' && confirm.payload.accounts.length > 0 ? ' Only approved staging test accounts are used.' : ' No orders are placed.'}</p>
          {confirm.payload.journey === 'cod' && confirm.payload.accounts.length > 0 && <label>Type <code>PLACE TEST ORDERS</code> to confirm<input value={typed} onChange={(e) => setTyped(e.target.value)} /></label>}
          <h4>Safety checks</h4>
          {confirm.preflight.workers?.map((w, i) => <p key={i} className="small">{w.id ? (w.state && w.state !== 'ok' ? `⚠ ${w.id}${w.hostname ? ` (${w.hostname})` : ''}: not used - ${w.reason}` : `✔ ${w.id}${w.hostname ? ` (${w.hostname})` : ''}: can safely run up to ${w.maxSessions} browsers`) : `✔ Website reachable (HTTP ${w.httpStatus})`}</p>)}
          {confirm.preflight.sessions?.map((x, i) => <p key={`s${i}`} className={x.state === 'valid' ? 'small ok' : 'small warnline'}>{x.state === 'valid' ? `✔ SIGNED_IN: session verified (${x.account}): ${x.evidence.join('; ')}` : `⛔ ${x.status || 'NOT_VERIFIED'}: session ${x.account} is not usable: ${x.reason}`}</p>)}
          {confirm.preflight.checkedAt && <p className="muted small">Capacity and sign-in checked at {new Date(confirm.preflight.checkedAt).toLocaleTimeString()} (re-checked when you start).</p>}
          {confirm.preflight.warnings?.map((x, i) => <p key={`w${i}`} className="small warnline">⚠ {x}</p>)}
          {confirm.preflight.issues?.map((s, i) => <p key={i} className="err">⚠ {s}</p>)}
          {confirm.preflight.ok && <p className="ok">✔ All checks passed</p>}
          <div className="row end"><button className="btn" onClick={() => setConfirm(null)}>Cancel</button><button className="btn primary big" disabled={!confirm.preflight.ok || busy || (confirm.payload.journey === 'cod' && confirm.payload.accounts.length > 0 && typed !== 'PLACE TEST ORDERS')} onClick={start}>{busy ? 'Starting...' : 'Start test'}</button></div>
        </div></div>)}
    </div>
  );
}
