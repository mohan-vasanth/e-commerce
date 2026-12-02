import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import Discovery from './Discovery.jsx';
import Quick from './Quick.jsx';
import Reports from './Reports.jsx';
import { Tile, Chart, fmtMs, fmtT } from './ui.jsx';

const DEFAULT_SHOP = { depth: 'browse', categorySelector: '', productLinkSelector: '', productDetailSelector: '', variantSelector: '', quantitySelector: '', quantityMin: 1, quantityMax: 1, priceSelector: '', productsPerJourney: 1,
  addToCartSelector: '', addToCartSuccessSelector: '', cartPath: '', cartLinkSelector: '', cartItemSelector: '', cartTotalSelector: '', checkoutSelector: '', guestCheckoutSelector: '',
  orderSummarySelector: '', placeOrderSelector: '', orderConfirmationSelector: '', emailDomain: 'example.test', requireLogin: false };
const SHOP_FIELDS = [['categorySelector', 'Category links'], ['productLinkSelector', 'Product links (required)'], ['productDetailSelector', 'Product page marker'], ['variantSelector', 'Variant option (optional)'],
  ['quantitySelector', 'Quantity box (optional)'], ['priceSelector', 'Price (enables cart total check)'], ['addToCartSelector', 'Add to cart button'], ['addToCartSuccessSelector', 'Added-to-cart marker (optional)'],
  ['cartPath', 'Cart page path (e.g. /cart)'], ['cartLinkSelector', 'or Cart link'], ['cartItemSelector', 'Cart line items'], ['cartTotalSelector', 'Cart total'],
  ['checkoutSelector', 'Checkout button'], ['guestCheckoutSelector', 'Guest checkout button (optional)'], ['orderSummarySelector', 'Order summary'],
  ['placeOrderSelector', 'Place-order button (sandbox only)'], ['orderConfirmationSelector', 'Order confirmation']];
const DEFAULT_FORM = { loginMode: 'password', otpSelector: '', otpSubmitSelector: '', signedOutSelector: '', journey: 'shopping', scenario: 'smoke', targetUrl: '', loginUrl: '', users: 3, mode: 'headless', rampUpMinutes: 1, durationMinutes: 2, timeoutSeconds: 30,
  loginPath: '', authenticatedPath: '', usernameSelector: '', passwordSelector: '', submitSelector: '', successSelector: '', failureSelector: '' };
/** What the CURRENT journey really still needs. Browse-only needs only product links; cart/checkout/order items are asked for only at those depths.
 *  A selector counts as configured when it holds any non-blank value (typed by hand or approved from the analysis). Exported for tests. */
export const missingFor = (shop, shopping) => {
  if (!shopping) return [];
  const has = (k) => typeof shop[k] === 'string' && shop[k].trim().length > 0;
  const depth = shop.depth || 'browse', deeper = ['cart', 'checkout', 'order'].includes(depth);
  const need = [['productLinkSelector', 'Product links']];
  if (deeper) need.push(['addToCartSelector', 'Add to cart button'], ['cartItemSelector', 'Cart line items']);
  if (['checkout', 'order'].includes(depth)) need.push(['checkoutSelector', 'Checkout button']);
  if (depth === 'order') need.push(['placeOrderSelector', 'Place-order button'], ['orderConfirmationSelector', 'Order confirmation']);
  const m = need.filter(([k]) => !has(k)).map(([, l]) => l);
  if (deeper && !has('cartPath') && !has('cartLinkSelector')) m.push('Cart page or link');
  return m;
};
const PRESETS = [3, 10, 50, 100, 250, 500, 750, 1000];
const SCENARIO_UI = { smoke: ['Quick check', 'Just 3 users. Is everything working?', '🚦'], low: ['Light load', '10 to 100 users', '🌱'], gradual: ['Step-by-step growth', '100 to 1,000 users in 10 steps', '📈'],
  spike: ['Sudden surge', 'A few users, then everyone arrives at once', '⚡'], stability: ['Steady load', 'Hold the load for a long time', '⏱'], custom: ['Custom', 'Choose your own numbers', '🎛'] };
const DEPTHS = [['browse', 'Browse only', 'Open the homepage, categories and products. Safest.'], ['cart', 'Browse + add to cart', 'Also adds products to the cart and checks the totals.'],
  ['checkout', 'Up to checkout', 'Also goes to checkout and fills test shipping details. No order.'], ['order', 'Place a TEST order', 'Also places a sandbox order. Only for approved sandbox payment setups.']];
const MODES = [['headless', 'Invisible browsers', 'Recommended. Fast and light.'], ['headed', 'Visible windows', 'Watch the browsers work (up to about 10).'], ['distributed', 'Several machines', 'For big tests (uses your worker machines).']];
const STEPS = ['Website', 'Analyze', 'Test setup', 'Run', 'Reports'];
const STEP_NAMES = { homepage: 'Homepage', category: 'Category page', listing: 'Product list', product: 'Product page', add_to_cart: 'Add to cart', cart: 'Cart page', checkout: 'Checkout page', order: 'Place order' };

function parseCsv(text) {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rows.length && /^username\s*,\s*password$/i.test(rows[0])) rows.shift();
  return rows.map((l) => { const i = l.indexOf(','); return { username: l.slice(0, i).trim(), password: l.slice(i + 1).trim() }; }).filter((a) => a.username && a.password);
}


function ThemeToggle({ className = '' }) {
  const read = () => { try { const t = localStorage.getItem('lt-theme'); return t === 'light' || t === 'dark' ? t : 'auto'; } catch { return 'auto'; } };
  const [mode, setMode] = useState(read);
  const choose = (m) => {
    setMode(m);
    try { if (m === 'auto') localStorage.removeItem('lt-theme'); else localStorage.setItem('lt-theme', m); } catch { /* storage unavailable */ }
    if (m === 'auto') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', m);
  };
  return (
    <div className={`theme ${className}`} role="group" aria-label="Colour theme">
      {[['light', '☀ Light'], ['dark', '🌙 Dark'], ['auto', 'Auto']].map(([m, l]) => <button key={m} className={mode === m ? 'on' : ''} onClick={() => choose(m)} aria-pressed={mode === m}>{l}</button>)}
    </div>
  );
}

function Login({ onDone }) {
  const [u, setU] = useState(''); const [p, setP] = useState(''); const [err, setErr] = useState('');
  const submit = async (e) => { e.preventDefault(); try { await api.login(u, p); onDone(); } catch (x) { setErr(x.message); } };
  return (
    <main className="login"><ThemeToggle className="login-theme" /><form className="card" onSubmit={submit}>
      <h1>Website Load Testing</h1><p className="muted">Sign in to test how many customers your website can handle.</p>
      <label>Username<input value={u} onChange={(e) => setU(e.target.value)} autoComplete="username" autoFocus /></label>
      <label>Password<input type="password" value={p} onChange={(e) => setP(e.target.value)} autoComplete="current-password" /></label>
      {err && <p className="err" role="alert">{err}</p>}
      <button className="btn primary big">Sign in</button>
    </form></main>
  );
}

function Stepper({ step, setStep, done }) {
  return (
    <nav className="stepper" aria-label="Progress">
      {STEPS.map((s, i) => (
        <button key={s} className={`stp ${step === i + 1 ? 'on' : ''} ${done[i] ? 'done' : ''}`} onClick={() => setStep(i + 1)}>
          <span className="num">{done[i] && step !== i + 1 ? '✓' : i + 1}</span><span className="lbl">{s}</span>
        </button>))}
    </nav>
  );
}

function ConfirmDialog({ form, depth, shopping, preflight, onCancel, onConfirm, busy, authorizedBefore }) {
  const [authorized, setAuthorized] = useState(authorizedBefore); const [typed, setTyped] = useState('');
  const need = form.users > 100 ? `START ${form.users}` : '';
  const ok = authorized && (!need || typed === need) && preflight?.ok;
  return (
    <div className="overlay" role="dialog" aria-modal="true"><div className="card dialog">
      <h2>Ready to start?</h2>
      <p>This will open <b>{form.users}</b> real browser(s) on <b>{form.targetUrl}</b> and act like {form.users} customers{shopping ? ` (${DEPTHS.find((d) => d[0] === depth)?.[1].toLowerCase()})` : ' logging in'} for about {Number(form.rampUpMinutes) + Number(form.durationMinutes)} minutes. Only use an approved staging/test website.</p>
      <h4>Safety checks</h4>
      {!preflight ? <p className="muted">Checking your machines and the website...</p> : (
        <ul className="plain">
          {preflight.workers?.map((w, i) => <li key={i}>{w.id ? (w.state && w.state !== 'ok' ? `⚠ ${w.id}: not used - ${w.reason}` : `${w.id}: can safely run up to ${w.maxSessions} browsers (${w.cpus} CPUs, ${w.freeMb} MB free memory)`) : `Website reachable (HTTP ${w.httpStatus})`}</li>)}
          {preflight.issues?.map((s, i) => <li key={i} className="err">⚠ {s}</li>)}
          {preflight.ok && <li className="ok">✔ All checks passed</li>}
        </ul>)}
      <label className="check"><input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} /> I own this site or have explicit permission to load test it.</label>
      {need && <label>Big test: type <code>{need}</code> to confirm<input value={typed} onChange={(e) => setTyped(e.target.value)} /></label>}
      <div className="row end"><button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn primary big" disabled={!ok || busy} onClick={() => onConfirm(authorized, typed)}>{busy ? 'Starting...' : 'Start test'}</button></div>
    </div></div>
  );
}

function Dashboard({ embedded }) {
  const [step, setStep] = useState(1);
  const [defaults, setDefaults] = useState(null);
  const [form, setForm] = useState(DEFAULT_FORM);
  const [authorized, setAuthorized] = useState(false);
  const [accounts, setAccounts] = useState([]);
  const [shop, setShop] = useState(DEFAULT_SHOP);
  const [shipJson, setShipJson] = useState('[\n  {"selector": "#email", "value": "{email}"},\n  {"selector": "#name", "value": "{firstName} {lastName}"}\n]');
  const [payJson, setPayJson] = useState('[]');
  const [sandbox, setSandbox] = useState(false);
  const [discoveryId, setDiscoveryId] = useState(null);
  const [auth, setAuth] = useState(null);
  const [msg, setMsg] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [preflight, setPreflight] = useState(null);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState(null);
  const [history, setHistory] = useState([]);
  const esRef = useRef(null);

  const applyDiscovery = (cfg, id, authInfo) => {
    setDiscoveryId(id); setAuth(authInfo || null);
    setShop((prev) => ({ ...prev, ...cfg.shop, shippingFields: undefined }));
    if (cfg.shop?.shippingFields) setShipJson(JSON.stringify(cfg.shop.shippingFields, null, 2));
    setForm((f) => ({ ...f, journey: 'shopping', ...(cfg.loginPath ? { loginPath: cfg.loginPath } : {}), ...(cfg.usernameSelector ? { usernameSelector: cfg.usernameSelector } : {}), ...(cfg.submitSelector ? { submitSelector: cfg.submitSelector } : {}) }));
  };

  useEffect(() => { setMsg((m) => (m && m.go ? null : m)); }, [form.journey, shop.depth, shop.productLinkSelector, shop.addToCartSelector, shop.cartItemSelector, shop.checkoutSelector, shop.cartPath, shop.cartLinkSelector, shop.placeOrderSelector, shop.orderConfirmationSelector]);   // a warning is dropped when what it was about changes

  const loadHistory = () => api.history().then((d) => setHistory(d.runs)).catch(() => {});
  const follow = (id) => {
    esRef.current?.close();
    const es = new EventSource(`/api/loadtests/${id}/stream`); esRef.current = es;
    es.onmessage = (e) => { const s = JSON.parse(e.data); setRun(s); if (['completed', 'failed', 'stopped'].includes(s.status)) { es.close(); loadHistory(); } };
  };
  useEffect(() => {
    api.defaults().then((d) => { setDefaults(d); setForm((f) => ({ ...f, ...d.scenarios[f.scenario].defaults, timeoutSeconds: d.defaults.timeoutSeconds })); });
    loadHistory();
    api.active().then((a) => { if (a.id) { follow(a.id); setStep(4); } }).catch(() => {});
    return () => esRef.current?.close();
  }, []);

  const running = run && ['running', 'stopping', 'starting'].includes(run.status);
  const shopping = form.journey === 'shopping';
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value });
  const setS = (k) => (e) => setShop({ ...shop, [k]: e.target.type === 'number' ? Number(e.target.value) : e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const pickScenario = (id) => setForm({ ...form, scenario: id, ...defaults.scenarios[id].defaults });
  const sc = defaults?.scenarios[form.scenario];
  const needsAccounts = !shopping || shop.requireLogin;
  const urlOk = /^https?:\/\/[^ ]+\.[^ ]+/i.test(form.targetUrl) || /^https?:\/\/localhost/i.test(form.targetUrl);
  const done = [urlOk && authorized, !!discoveryId, step > 3 || !!run, !!run, history.some((h) => h.status === 'completed')];
  const parseFields = (t) => { const v = JSON.parse(t || '[]'); if (!Array.isArray(v)) throw new Error('must be a JSON list'); return v; };
  const payload = (extra = {}) => {
    const base = { ...form, accounts, ...(discoveryId ? { discoveryId } : {}), ...extra };
    if (!shopping) return base;
    return { ...base, sandboxConfirmed: sandbox, shop: { ...shop, shippingFields: parseFields(shipJson), paymentFields: parseFields(payJson) } };
  };

  const missingSelectors = () => missingFor(shop, shopping);

  const openConfirm = async () => {
    setMsg(null);
    if (!urlOk) return setMsg({ err: ['Enter your website address in step 1.'], go: 1 });
    const missing = missingSelectors();
    if (missing.length) return setMsg({ err: [`Still needed for "${DEPTHS.find((d) => d[0] === shop.depth)[1]}": ${missing.join(', ')}.`, 'Go to step 2 and click "Analyze my website", then "Use these settings". Or fill these in under "Advanced" in step 3.'], go: 2 });
    if (needsAccounts && accounts.length < form.users) return setMsg({ err: [`${form.users} users need ${form.users} different test accounts (you added ${accounts.length}). Upload them in step 3.`], go: 3 });
    try { payload(); } catch (x) { return setMsg({ err: [`Shipping/payment details: ${x.message}`], go: 3 }); }
    setPreflight(null); setConfirm(true);
    try { setPreflight(await api.preflight(payload())); } catch (x) { setPreflight({ ok: false, issues: x.issues || [x.message] }); }
  };
  const start = async (ok, typed) => {
    setBusy(true);
    try { const r = await api.start(payload({ authorized: ok, confirmText: typed })); setConfirm(false); setRun({ id: r.id, status: 'running', counts: {}, series: [] }); follow(r.id); }
    catch (x) { setPreflight({ ok: false, issues: x.issues || [x.message] }); }
    setBusy(false);
  };
  const stop = async () => { try { await api.stop(run.id); } catch (x) { setMsg({ err: [x.message] }); } };

  const c = run?.counts || {};
  const workerPeak = (k) => { const v = (run?.workers || []).map((w) => w[k]).filter((x) => x != null); return v.length ? `${Math.max(...v)}%` : 'Unavailable'; };
  const series = useMemo(() => (run?.series || []).map((p) => ({ ...p, time: fmtT(p.t) })), [run?.series]);
  const hostHint = defaults?.allowedHosts?.[0];
  const nav = (back, next, nextLabel, nextDisabled) => (
    <div className="row between nav-row">{back ? <button className="btn" onClick={() => setStep(back)}>← Back</button> : <span />}
      {next && <button className="btn primary big" onClick={() => setStep(next)} disabled={nextDisabled}>{nextLabel || 'Next →'}</button>}</div>);

  return (
    <div className={embedded ? '' : 'wrap'}>
      {!embedded && <header><h1>Website Load Testing <small>real browsers, real customers</small></h1>
        <div className="hdr-right"><ThemeToggle /><button className="btn" onClick={async () => { await api.logout(); location.reload(); }}>Sign out</button></div></header>}
      <Stepper step={step} setStep={setStep} done={done} />

      {/* ---------- 1. WEBSITE ---------- */}
      {step === 1 && (
        <section className="card">
          <h2>1. Which website do you want to test?</h2>
          <p className="muted">Enter the address of your <b>staging or test</b> website.</p>
          <label>Website address<input className="bigin" type="url" placeholder="https://staging.example.com" value={form.targetUrl} onChange={set('targetUrl')} /></label>
          {hostHint && <p className="muted small">Approved sites: <button className="linkbtn" onClick={() => setForm({ ...form, targetUrl: `https://${hostHint}` })}>https://{hostHint}</button> (other sites are blocked for safety)</p>}
          <label className="check"><input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} /> I own this website or have <b>explicit permission</b> to test it.</label>
          {nav(null, 2, 'Next: Analyze website →', !urlOk || !authorized)}
        </section>)}

      {/* ---------- 2. ANALYZE ---------- */}
      <div hidden={step !== 2}>   {/* stays mounted when you leave this step, so the analysis is kept; a different website address starts a fresh one */}
        <h2 className="steph">2. Let the tool look around your website</h2>
        <Discovery key={form.targetUrl} targetUrl={form.targetUrl} authorized={authorized} locked={running} onApplied={applyDiscovery} onNext={() => setStep(3)} />
        {nav(1, 3, 'Next: Test setup →')}
      </div>

      {/* ---------- 3. TEST SETUP ---------- */}
      {step === 3 && defaults && (
        <section className="card">
          <h2>3. What kind of test do you want?</h2>
          <div className="choice">{['smoke', 'low', 'gradual', 'spike', 'stability', 'custom'].filter((id) => defaults.scenarios[id]).map((id) => (
            <button key={id} className={`opt ${form.scenario === id ? 'on' : ''}`} onClick={() => pickScenario(id)}><span className="oi">{SCENARIO_UI[id]?.[2]}</span><b>{SCENARIO_UI[id]?.[0]}</b><small>{SCENARIO_UI[id]?.[1]}</small></button>))}</div>

          <h3 className="group">How many users at the same time?</h3>
          <div className="row">{PRESETS.filter((n) => n >= sc.min && n <= sc.max).map((n) => <button key={n} className={`chip ${form.users === n ? 'on' : ''}`} onClick={() => setForm({ ...form, users: n })}>{n}</button>)}
            <input type="number" min={sc.min} max={sc.max} value={form.users} onChange={set('users')} style={{ width: 110 }} aria-label="Number of users" /></div>
          <p className="muted small">This scenario allows {sc.min === sc.max ? sc.min : `${sc.min} to ${sc.max}`} users. Each user is one real browser. Start small: 3 first, then increase.</p>

          <div className="grid">
            <label>Users join gradually over (minutes)<input type="number" min="0" step="0.5" value={form.rampUpMinutes} onChange={set('rampUpMinutes')} /></label>
            <label>Then stay active for (minutes)<input type="number" min="0.1" step="0.5" value={form.durationMinutes} onChange={set('durationMinutes')} /></label>
          </div>

          <h3 className="group">How should the browsers run?</h3>
          <div className="choice">{MODES.map(([id, t, d]) => <button key={id} className={`opt ${form.mode === id ? 'on' : ''} ${id === 'distributed' && defaults.modes.find((m) => m.id === id)?.available === false ? 'off' : ''}`} onClick={() => setForm({ ...form, mode: id })} disabled={id === 'distributed' && defaults.modes.find((m) => m.id === id)?.available === false}><b>{t}</b><small>{d}</small></button>)}</div>

          <h3 className="group">What should each customer do?</h3>
          <div className="choice">{DEPTHS.map(([id, t, d]) => <button key={id} className={`opt ${shop.depth === id ? 'on' : ''}`} onClick={() => { setShop({ ...shop, depth: id }); setForm({ ...form, journey: 'shopping' }); }}><b>{t}</b><small>{d}</small></button>)}</div>
          {auth && auth.guestCartAvailable === false && shop.depth !== 'browse' && <p className="warnline">⚠ Your website needs a sign-in before the cart works. Choose “Browse only”, or add test accounts below and tick “My website needs login”.</p>}
          {shop.depth === 'order' && <label className="check err"><input type="checkbox" checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} /> This website uses a <b>test/sandbox payment</b> setup. Real orders and real charges must never be created. (The server also requires the site in ORDER_ALLOWED_HOSTS.)</label>}
          <label className="check"><input type="checkbox" checked={shop.requireLogin} onChange={setS('requireLogin')} /> My website needs customers to log in first</label>

          {needsAccounts && (
            <div className="card inner"><h3>Test accounts</h3>
              <p className="muted small">One different test account per user, as a CSV file with <code>username,password</code> (for e-mail-code sites, the password column holds the fixed staging test code). Use staging accounts only, never real customers.</p>
              <input type="file" accept=".csv,text/csv,text/plain" onChange={async (e) => { const f = e.target.files[0]; if (f) setAccounts(parseCsv(await f.text())); }} />
              <textarea rows="2" placeholder="or paste CSV here" onChange={(e) => setAccounts(parseCsv(e.target.value))} />
              <span className={accounts.length >= form.users ? 'ok' : 'muted'}>{accounts.length} of {form.users} accounts loaded</span></div>)}

          <details className="adv"><summary>Advanced settings (selectors, sign-in method, timeouts)</summary>
            <div className="grid">
              <label>Wait up to (seconds) per page<input type="number" min="5" value={form.timeoutSeconds} onChange={set('timeoutSeconds')} /></label>
              <label>Sign-in method<select value={form.loginMode} onChange={set('loginMode')}><option value="password">Username + password</option><option value="otp">E-mail code (fixed staging test code)</option></select></label>
              <label>Products per visit<input type="number" min="1" max="5" value={shop.productsPerJourney} onChange={setS('productsPerJourney')} /></label>
              <label>Quantity from<input type="number" min="1" max="20" value={shop.quantityMin} onChange={setS('quantityMin')} /></label>
              <label>Quantity to<input type="number" min="1" max="20" value={shop.quantityMax} onChange={setS('quantityMax')} /></label>
              <label>Test e-mail domain<input value={shop.emailDomain} onChange={setS('emailDomain')} /></label>
              {SHOP_FIELDS.map(([k, l]) => <label key={k}>{l}<input value={shop[k]} onChange={setS(k)} /></label>)}
              {[['loginPath', 'Sign-in page path'], ['usernameSelector', 'Username/e-mail field'], ['passwordSelector', 'Password field'], ['submitSelector', 'Sign-in button'], ['successSelector', 'Signed-in marker'], ['failureSelector', 'Error message marker'],
                ['otpSelector', 'E-mail code box'], ['otpSubmitSelector', 'Code submit button'], ['signedOutSelector', 'Signed-out marker'], ['authenticatedPath', 'Protected page path']].map(([k, l]) => <label key={k}>{l}<input value={form[k]} onChange={set(k)} /></label>)}
              <label className="wide">Shipping details to fill (JSON list; tokens {'{firstName} {lastName} {email} {phone} {address} {city} {state} {zip} {country}'})<textarea rows="4" value={shipJson} onChange={(e) => setShipJson(e.target.value)} /></label>
              <label className="wide">Sandbox payment details (JSON list; test card values only, never saved in reports)<textarea rows="2" value={payJson} onChange={(e) => setPayJson(e.target.value)} /></label>
              <label className="check wide"><input type="checkbox" checked={shopping} onChange={(e) => setForm({ ...form, journey: e.target.checked ? 'shopping' : 'login' })} /> Shopping test (untick for “login only” test)</label>
            </div></details>
          {nav(2, 4, 'Next: Review & run →')}
        </section>)}

      {/* ---------- 4. RUN ---------- */}
      {step === 4 && (<div>
        {!running && (!run || ['completed', 'failed', 'stopped'].includes(run.status)) && (
          <section className="card">
            <h2>4. Review and start</h2>
            <ul className="review">
              <li><span>Website</span><b>{form.targetUrl || '-'}</b></li>
              <li><span>Test</span><b>{SCENARIO_UI[form.scenario]?.[0]}: {form.users} user(s)</b></li>
              <li><span>Timing</span><b>Join over {form.rampUpMinutes} min, stay {form.durationMinutes} min</b></li>
              <li><span>Each customer</span><b>{shopping ? DEPTHS.find((d) => d[0] === shop.depth)?.[1] : 'Log in only'}</b></li>
              <li><span>Browsers</span><b>{MODES.find((m) => m[0] === form.mode)?.[1]}</b></li>
              <li><span>Settings from analysis</span><b>{discoveryId ? '✔ Approved' : 'Not used (manual or none)'}</b></li>
            </ul>
            {msg?.err && <div className="err" role="alert">{msg.err.map((e, i) => <p key={i}>⚠ {e}</p>)}{msg.go && <button className="btn" onClick={() => setStep(msg.go)}>Fix this →</button>}</div>}
            <div className="row"><button className="btn primary big" onClick={openConfirm}>▶ Start Testing</button></div>
            {nav(3, null)}
          </section>)}

        {run && (<>
          <div className="card hero">
            <div className="row between"><h2>{running ? 'Test running...' : run.status === 'completed' ? 'Test finished' : `Test ${run.status}`} <span className={`badge ${run.status}`}>{run.status}</span></h2>
              {run.result && <span className={`badge big ${run.result}`}>{run.result === 'PASS' ? '✔ PASS' : run.result === 'FAIL' ? '✖ FAIL' : '? INCONCLUSIVE'}</span>}</div>
            <div className="bar"><div style={{ width: `${run.progressPct || 0}%` }} /></div>
            <p className="muted">{run.elapsedS ?? 0}s of about {run.plannedS ?? '?'}s · Test ID {run.id}</p>
            {run.error && <p className="err">{run.error}</p>}
            {running && <button className="btn danger big" onClick={stop} disabled={run.status === 'stopping'}>■ Stop Testing</button>}
            {!running && run.result && <p className="muted">{run.result === 'PASS' ? 'Your website handled this load within the targets.' : run.result === 'FAIL' ? 'Some targets were missed. See details below and in the report.' : 'Not enough valid data to call this a pass or fail (see the report).'}</p>}
          </div>

          <div className="metrics big">
            <Tile label="Users" value={run.users ?? form.users} /><Tile label="Active now" value={c.active ?? 0} />
            <Tile label={run.funnel ? 'Completed visits' : 'Successful logins'} value={c.successful ?? 0} tone="good" /><Tile label={run.funnel ? 'Failed visits' : 'Failed logins'} value={c.failed ?? 0} tone={c.failed ? 'bad' : ''} />
            <Tile label="Success rate" value={run.successPct == null ? '-' : `${run.successPct}%`} /><Tile label="Avg page load" value={fmtMs(run.pageLoad?.avg)} />
            <Tile label="Slowest 5% (P95)" value={fmtMs(run.pageLoad?.p95)} hint="95% of page loads were faster than this" /><Tile label="Browser crashes" value={c.crashes ?? 0} tone={c.crashes ? 'bad' : ''} />
          </div>

          {run.funnel && Object.keys(run.steps || {}).length > 0 && (
            <div className="card"><h3>What customers did</h3><div className="funnel">
              <div><strong>{run.funnel.productSelections}</strong><span>products viewed</span></div><div><strong>{run.funnel.addToCart}</strong><span>added to cart</span></div>
              <div><strong>{run.funnel.checkouts}</strong><span>reached checkout</span></div><div><strong>{run.funnel.orders}</strong><span>test orders</span></div></div></div>)}

          <div className="charts">
            <Chart title="Browsers active" data={series} lines={[{ key: 'active', name: 'Active', color: '#2563eb' }]} />
            <Chart title="Page speed (ms)" data={series} lines={[{ key: 'avgPageLoadMs', name: 'Page load', color: '#9333ea' }, { key: 'avgLoginMs', name: run.funnel ? 'Visit time' : 'Login', color: '#ea580c' }]} />
          </div>

          {(c.failed > 0 || c.timeouts > 0 || c.navFailures > 0) && run.errorSummary?.length > 0 && (
            <div className="card"><h3>Problems found</h3><ul className="plain">{run.errorSummary.slice(0, 8).map((e, i) => <li key={i} className="err">• {e.message} <span className="muted">({e.count}×, {e.step})</span></li>)}</ul></div>)}

          <details className="card adv"><summary><b>More details</b> (every metric, step timings, worker health)</summary>
            <div className="metrics">
              <Tile label="Timeouts" value={c.timeouts ?? 0} /><Tile label="Navigation errors" value={c.navFailures ?? 0} /><Tile label="Auth failures" value={c.authFailures ?? 0} /><Tile label="Unresponsive tabs" value={c.unresponsive ?? 0} />
              <Tile label="Page load P99" value={fmtMs(run.pageLoad?.p99)} /><Tile label={run.funnel ? 'Visit P95' : 'Login P95'} value={fmtMs(run.login?.p95)} /><Tile label={run.funnel ? 'Visit P99' : 'Login P99'} value={fmtMs(run.login?.p99)} />
              <Tile label="Worker CPU (peak)" value={workerPeak('cpuPct')} /><Tile label="Worker memory (peak)" value={workerPeak('memPct')} />
            </div>
            {run.funnel && <div className="scroll"><table><thead><tr><th>Step</th><th>OK</th><th>Failed</th><th>Avg</th><th>P95</th><th>P99</th></tr></thead><tbody>
              {Object.entries(run.steps || {}).map(([k, v]) => <tr key={k}><td>{STEP_NAMES[k] || k}</td><td>{v.ok}</td><td>{v.fail}</td><td>{fmtMs(v.avg)}</td><td>{fmtMs(v.p95)}</td><td>{fmtMs(v.p99)}</td></tr>)}</tbody></table></div>}
            <div className="scroll"><table><thead><tr><th>Worker</th><th>Type</th><th>Browsers</th><th>CPU</th><th>Memory</th></tr></thead><tbody>
              {run.workers?.map((w) => <tr key={w.id}><td>{w.id}</td><td>{w.kind}</td><td>{w.assigned}</td><td>{w.cpuPct == null ? 'Unavailable' : `${w.cpuPct}%`}</td><td>{w.memPct == null ? 'Unavailable' : `${w.memPct}%`}</td></tr>)}</tbody></table></div>
            <p className="muted small">Your website's own server CPU/memory are not measured by this tool.</p>
          </details>
          {!running && <div className="row"><button className="btn" onClick={() => setStep(5)}>View reports →</button></div>}
        </>)}
      </div>)}

      {confirm && <ConfirmDialog form={form} depth={shop.depth} shopping={shopping} preflight={preflight} busy={busy} authorizedBefore={authorized} onCancel={() => setConfirm(false)} onConfirm={start} />}

      {/* ---------- 5. REPORTS ---------- */}
      {step === 5 && (
        <section className="card">
          <div className="row between"><h2>5. Reports and history</h2><button className="btn" onClick={loadHistory}>Refresh</button></div>
          {!history.length ? <p className="muted">No tests yet. Your finished tests will appear here with downloadable reports.</p> : (
            <div className="scroll"><table><thead><tr><th>When</th><th>Test</th><th>Users</th><th>OK</th><th>Failed</th><th>Avg page load</th><th>Status</th><th>Result</th><th>Report</th></tr></thead><tbody>
              {history.map((h) => (
                <tr key={h.id}><td>{new Date(h.started_at).toLocaleString()}</td><td>{h.test_type}</td><td>{h.users}</td><td>{h.successful}</td><td>{h.failed}</td><td>{h.avg_page_load_ms == null ? '-' : fmtMs(Math.round(h.avg_page_load_ms))}</td>
                  <td><span className={`badge ${h.status}`}>{h.status}</span></td><td>{h.result ? <span className={`badge ${h.result}`}>{h.result}</span> : '-'}</td>
                  <td>{['completed', 'failed', 'stopped'].includes(h.status) && <span className="links"><a href={`/api/loadtests/${h.id}/report?format=html`} target="_blank" rel="noreferrer">View</a>
                    <a href={`/api/loadtests/${h.id}/report?format=html&download=1`}>HTML</a><a href={`/api/loadtests/${h.id}/report?format=json&download=1`}>JSON</a></span>}</td></tr>))}</tbody></table></div>)}
          {nav(4, null)}
        </section>)}
    </div>
  );
}

function Shell() {
  const [tab, setTab] = useState('quick');
  return (
    <div className="wrap">
      <header><h1>Website Load Testing <small>real browsers, real customers</small></h1>
        <div className="hdr-right"><ThemeToggle /><button className="btn" onClick={async () => { await api.logout(); location.reload(); }}>Sign out</button></div></header>
      <nav className="tabs" aria-label="Sections">
        {[['quick', '▶ Quick test'], ['reports', '📊 Reports'], ['advanced', '⚙ Advanced setup']].map(([id, label]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </nav>
      <div hidden={tab !== 'quick'}><Quick onOpenAdvanced={() => setTab('advanced')} /></div>
      {tab === 'reports' && <Reports />}
      <div hidden={tab !== 'advanced'}><Dashboard embedded /></div>
    </div>
  );
}

export default function App() {
  const [authed, setAuthed] = useState(null);
  useEffect(() => { api.me().then(() => setAuthed(true)).catch(() => setAuthed(false)); }, []);
  if (authed === null) return null;
  return authed ? <Shell /> : <Login onDone={() => setAuthed(true)} />;
}
