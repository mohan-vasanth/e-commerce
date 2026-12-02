import React, { useEffect, useRef, useState } from 'react';
import { call } from './api.js';

const ICON = { inspected: '✅', running: '⏳', blocked: '⛔', 'not-inspected': '➖', failed: '❌' };
const WORDS = { inspected: 'Done', running: 'Working...', blocked: 'Blocked', 'not-inspected': 'Skipped', failed: 'Failed' };
const SEL_LABELS = { navigationSelector: 'Navigation', searchSelector: 'Search box', categorySelector: 'Category links', productLinkSelector: 'Product links', productDetailSelector: 'Product name', priceSelector: 'Price',
  variantSelector: 'Variant option', quantitySelector: 'Quantity box', addToCartSelector: 'Add to cart button', cartPath: 'Cart page', cartLinkSelector: 'Cart link', cartItemSelector: 'Cart items', cartTotalSelector: 'Cart total',
  checkoutSelector: 'Checkout button', orderSummarySelector: 'Order summary', placeOrderSelector: 'Place-order button (never clicked)', loginPath: 'Sign-in page', usernameSelector: 'E-mail field', submitSelector: 'Sign-in button', shippingFields: 'Shipping form fields' };
const PUBLIC_KEYS = new Set(['categorySelector', 'productLinkSelector', 'productDetailSelector', 'priceSelector', 'variantSelector', 'quantitySelector', 'addToCartSelector', 'cartPath', 'cartLinkSelector', 'cartItemSelector', 'cartTotalSelector', 'checkoutSelector', 'orderSummarySelector', 'placeOrderSelector', 'loginPath', 'usernameSelector', 'submitSelector', 'shippingFields', 'navigationSelector', 'searchSelector']);

function meaning(rep) {
  const out = [];
  const empties = rep.categories.filter((c) => c.empty).length;
  out.push({ tone: 'ok', text: `Browsing works: found ${rep.categories.filter((c) => !c.error).length} categories and ${rep.products.length} products${empties ? ` (${empties} categor${empties > 1 ? 'ies are' : 'y is'} empty)` : ''}.` });
  if (rep.auth.guestCartAvailable === false) out.push({ tone: 'warn', text: `Your website needs customers to sign in (${rep.auth.method === 'email-otp' ? 'with an e-mail code' : rep.auth.method}) before using the cart. Browse tests will work. Cart and checkout tests need an approved test account.` });
  if (rep.auth.guestCartAvailable === true) out.push({ tone: 'ok', text: 'Guests can add to cart without signing in.' });
  if (rep.auth.turnstile) out.push({ tone: 'warn', text: 'The sign-in page uses Cloudflare Turnstile (bot check). Ask your team to allow the load-test machine or use a staging test key; this tool does not bypass it.' });
  if (rep.cloudflare) out.push({ tone: rep.cloudflare.ok ? 'ok' : 'bad', text: `Cloudflare verification: ${rep.cloudflare.label}. ${rep.cloudflare.ok ? rep.cloudflare.reason : rep.cloudflare.message}` });
  if (rep.blocked && !(rep.cloudflare && !rep.cloudflare.ok)) out.push({ tone: 'bad', text: `Stopped early: ${rep.blocked}` });
  if (rep.cart?.inspected) out.push({ tone: 'ok', text: `Cart inspected: ${rep.cart.items.length} item(s), totals found: ${Object.keys(rep.cart.totals).join(', ') || 'none'}.` });
  if (rep.checkout?.inspected) out.push({ tone: 'ok', text: `Checkout inspected: ${rep.checkout.fields.length} fields (${rep.checkout.requiredFields.length} required), payment options: ${rep.checkout.paymentOptions.join(', ') || 'not recognised'}. No order was placed.` });
  return out;
}

export default function Discovery({ targetUrl, authorized, onApplied, locked, onNext }) {
  const [o, setO] = useState({ maxCategories: 10, maxProducts: 5, inspectCart: false, cartMutations: false, inspectCheckout: false, headed: false, authMode: 'none' });
  const [acct, setAcct] = useState({ username: '', password: '' });
  const [ss, setSs] = useState('');
  const [err, setErr] = useState(null);
  const [run, setRun] = useState(null);
  const [edit, setEdit] = useState({});
  const [applied, setApplied] = useState(false);
  const timer = useRef(null);

  const seedEdit = (report) => {
    const e = {};
    for (const [k, v] of Object.entries(report.selectors || {})) if (PUBLIC_KEYS.has(k)) e[k] = k === 'shippingFields' ? { json: JSON.stringify(v.value, null, 1), include: true } : { selector: v.selector, include: v.stability !== 'low' };
    setEdit(e);
  };
  const poll = (id) => {
    clearInterval(timer.current);
    timer.current = setInterval(async () => {
      try { const s = await call('GET', `/api/discovery/${id}`); setRun(s); if (s.status !== 'running') { clearInterval(timer.current); if (s.report) seedEdit(s.report); } } catch { /* keep polling */ }
    }, 2000);
  };
  useEffect(() => () => clearInterval(timer.current), []);

  const start = async () => {
    setErr(null); setApplied(false);
    try {
      const body = { targetUrl, authorized, ...o, maxCategories: Number(o.maxCategories), maxProducts: Number(o.maxProducts) };
      if (o.authMode === 'otp') body.account = acct;
      if (o.authMode === 'storageState') body.storageState = JSON.parse(ss);
      const r = await call('POST', '/api/discovery', body);
      setRun({ id: r.id, status: 'running', progress: [] }); poll(r.id);
    } catch (x) { setErr(x.issues || [x.message]); }
  };
  const stop = () => call('POST', `/api/discovery/${run.id}/stop`).catch((x) => setErr([x.message]));
  const approve = async (onlyStable) => {
    try {
      const selectors = {};
      for (const [k, v] of Object.entries(edit)) {
        if (k === 'shippingFields') { if (v.include) selectors[k] = JSON.parse(v.json); continue; }
        const stability = run.report.selectors[k]?.stability;
        if (onlyStable ? stability !== 'low' && v.selector : v.include && v.selector) selectors[k] = v.selector;
      }
      const r = await call('POST', `/api/discovery/${run.id}/approve`, { selectors });
      setApplied(true); onApplied(r.config, run.id, run.report.auth);
    } catch (x) { setErr(x.issues || [x.message]); }
  };

  const running = run && run.status === 'running';
  const rep = run?.report;
  const nothingFound = !!rep && rep.products.length === 0 && rep.categories.filter((c) => !c.error).length === 0;   // e.g. a wrong or unreachable address: there is nothing to apply
  const last = {}; (run?.progress || []).forEach((p) => { last[p.section] = p; });
  const sections = rep ? rep.sections : Object.values(last).map((p) => ({ name: p.section, status: p.status, reason: p.reason }));

  return (
    <div>
      <div className="card hero">
        <h2>Analyze my website</h2>
        <p>The tool opens your site in a real browser, looks around like a customer, and finds the categories, products, cart and checkout by itself. <b>No orders are placed and nothing is paid.</b> You don't need to type any selectors.</p>
        <div className="row">
          <button className="btn primary big" onClick={start} disabled={running || locked || !targetUrl || !authorized}>{running ? 'Analyzing...' : run ? 'Analyze again' : 'Analyze my website'}</button>
          {running && <button className="btn danger" onClick={stop}>Stop</button>}
          {(!targetUrl || !authorized) && <span className="muted">Complete step 1 first (website address and authorization).</span>}
        </div>
        <details className="adv"><summary>More options (optional)</summary>
          <div className="grid">
            <label>How many categories to check<input type="number" min="1" max="60" value={o.maxCategories} onChange={(e) => setO({ ...o, maxCategories: e.target.value })} disabled={running} /></label>
            <label>How many products to open<input type="number" min="1" max="20" value={o.maxProducts} onChange={(e) => setO({ ...o, maxProducts: e.target.value })} disabled={running} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={o.inspectCart} onChange={(e) => setO({ ...o, inspectCart: e.target.checked })} disabled={running} /> Also check the cart (adds <b>one</b> product to a test cart)</label>
          <label className="check"><input type="checkbox" checked={o.cartMutations} onChange={(e) => setO({ ...o, cartMutations: e.target.checked, inspectCart: e.target.checked || o.inspectCart })} disabled={running} /> Also test quantity change and remove (on that test item only)</label>
          <label className="check"><input type="checkbox" checked={o.inspectCheckout} onChange={(e) => setO({ ...o, inspectCheckout: e.target.checked, inspectCart: e.target.checked || o.inspectCart })} disabled={running} /> Also read the checkout form (never submitted)</label>
          <label className="check"><input type="checkbox" checked={o.headed} onChange={(e) => setO({ ...o, headed: e.target.checked })} disabled={running} /> Show the browser window while analyzing</label>
          <label>Test customer sign-in (only if your cart needs a login)<select value={o.authMode} onChange={(e) => setO({ ...o, authMode: e.target.value })} disabled={running}>
            <option value="none">None, just stop at the sign-in screen</option><option value="otp">Staging test account with a fixed test code</option><option value="storageState">Saved logged-in browser session</option></select></label>
          {o.authMode === 'otp' && <div className="grid"><label>Test account e-mail<input value={acct.username} onChange={(e) => setAcct({ ...acct, username: e.target.value })} /></label><label>Fixed test code (staging only)<input type="password" value={acct.password} onChange={(e) => setAcct({ ...acct, password: e.target.value })} /></label></div>}
          {o.authMode === 'storageState' && <label>Saved session (Playwright storageState JSON)<textarea rows="3" value={ss} onChange={(e) => setSs(e.target.value)} /></label>}
        </details>
        {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>{e}</li>)}</ul>}
      </div>

      {run && (
        <div className="card">
          <h3>Progress {running && <span className="spinner" aria-hidden />}</h3>
          <ul className="steps-list">{sections.map((s) => <li key={s.name} className={`st-${s.status}`}><span className="ico">{ICON[s.status] || '•'}</span><div><b>{s.name}</b> <span className="muted">· {WORDS[s.status] || s.status}</span>{s.reason && <div className="muted small">{s.reason}</div>}</div></li>)}
            {!sections.length && <li className="muted">Starting the browser...</li>}</ul>
          {run.status === 'failed' && <p className="err">Analysis failed: {run.error}</p>}
        </div>
      )}

      {rep && (<>
        <div className="callout use-bar" style={{ position: 'sticky', bottom: 8, zIndex: 5 }}>
          {nothingFound
            ? <div className="err"><b>⚠ Nothing could be analyzed.</b> The website did not open, so there is nothing to apply. Check the website address in step 1 (it must be reachable and on the approved list), then press Analyze again.</div>
            : applied || run.approvedAt
            ? <div className="row between"><span className="ok"><b>✔ Settings saved and applied.</b> Your analysis is kept if you go back.</span><button className="btn primary" onClick={onNext}>Continue to Test setup →</button></div>
            : <div className="row between"><span><b>Analysis finished.</b> Press this to apply what was found to your test.</span><button className="btn primary big" onClick={() => approve(true)}>✔ Use these settings</button></div>}
        </div>
        <div className="tiles">
          <div className="tile"><strong>{rep.categories.filter((c) => !c.error).length}</strong><span>categories checked</span></div>
          <div className="tile"><strong>{rep.products.length}</strong><span>products found</span></div>
          <div className="tile"><strong>{rep.auth.guestCartAvailable === false ? 'Sign-in needed' : rep.auth.guestCartAvailable === true ? 'Guest OK' : 'Not checked'}</strong><span>cart access</span></div>
          <div className="tile"><strong>{rep.checkout?.inspected ? `${rep.checkout.fields.length} fields` : 'Not checked'}</strong><span>checkout form</span></div>
        </div>
        <div className="card"><h3>What this means</h3>
          <ul className="plain">{meaning(rep).map((m, i) => <li key={i} className={m.tone === 'ok' ? 'ok' : m.tone === 'bad' ? 'err' : 'warnline'}>{m.tone === 'ok' ? '✔ ' : '⚠ '}{m.text}</li>)}</ul>
          <div className="row">
            <button className="btn primary big" disabled={nothingFound} onClick={() => approve(true)}>✔ Use these settings</button>
            {applied || run.approvedAt ? <><span className="ok">Settings saved and applied.</span><button className="btn" onClick={onNext}>Continue to Test setup →</button></> : <span className="muted">Uses the reliable selectors found (fragile ones are left out). You can review them below.</span>}
          </div>
          {err && <ul className="err plain" role="alert">{err.map((e, i) => <li key={i}>{e}</li>)}</ul>}
        </div>

        <details className="card adv"><summary><b>Review and edit what was found</b> (advanced)</summary>
          <p className="muted">Tick what to keep. “Reliability”: high = very stable, medium = good, low = may break when the site design changes (off by default).</p>
          <div className="scroll"><table><thead><tr><th>Keep</th><th>What</th><th>How it is found (editable)</th><th>Reliability</th></tr></thead><tbody>
            {Object.entries(rep.selectors).filter(([k]) => PUBLIC_KEYS.has(k)).map(([k, v]) => k === 'shippingFields' ? (
              <tr key={k}><td><input type="checkbox" checked={edit[k]?.include || false} onChange={(e) => setEdit({ ...edit, [k]: { ...edit[k], include: e.target.checked } })} /></td><td>{SEL_LABELS[k]}</td>
                <td><textarea rows="5" style={{ width: '100%' }} value={edit[k]?.json || ''} onChange={(e) => setEdit({ ...edit, [k]: { ...edit[k], json: e.target.value } })} /></td><td>{v.stability}</td></tr>
            ) : (
              <tr key={k}><td><input type="checkbox" checked={edit[k]?.include || false} onChange={(e) => setEdit({ ...edit, [k]: { ...edit[k], include: e.target.checked } })} /></td><td>{SEL_LABELS[k] || k}{v.note ? <div className="muted small">{v.note}</div> : null}</td>
                <td><input style={{ width: '100%' }} value={edit[k]?.selector || ''} onChange={(e) => setEdit({ ...edit, [k]: { ...edit[k], selector: e.target.value } })} /></td>
                <td><span className={`badge ${v.stability === 'high' ? 'PASS' : v.stability === 'medium' ? 'INCONCLUSIVE' : 'FAIL'}`}>{v.stability}</span></td></tr>))}
          </tbody></table></div>
          <button className="btn" onClick={() => approve(false)}>Approve my selection</button>
        </details>

        <details className="card adv"><summary><b>Full discovery report</b> (categories, products, cart, checkout, skipped parts)</summary>
          <h4>Categories</h4><div className="scroll"><table><thead><tr><th>Category</th><th>Products</th><th>Note</th></tr></thead><tbody>
            {rep.categories.map((c, i) => <tr key={i}><td>{c.name}</td><td>{c.error ? '-' : c.products}</td><td>{c.error ? <span className="err">{c.error}</span> : c.empty ? 'empty' : ''}</td></tr>)}</tbody></table></div>
          <h4>Products opened</h4><div className="scroll"><table><thead><tr><th>Name</th><th>Price</th><th>Variants</th><th>Add to cart</th><th>Stock</th></tr></thead><tbody>
            {rep.products.filter((p) => p.detail).map((p, i) => <tr key={i}><td style={{ whiteSpace: 'normal' }}>{p.name}</td><td>{p.price || '-'}</td><td style={{ whiteSpace: 'normal' }}>{p.detail.variants.map((v) => `${v.label}: ${v.options.join('/')}`).join('; ') || 'none'}</td><td>{p.detail.addToCart ? p.detail.addToCart.text : 'not found'}</td><td>{p.detail.stock || '-'}</td></tr>)}</tbody></table></div>
          {rep.checkout.inspected && <><h4>Checkout fields</h4><div className="scroll"><table><thead><tr><th>Label</th><th>Type</th><th>Required</th><th>Options</th></tr></thead><tbody>
            {rep.checkout.fields.map((f, i) => <tr key={i}><td>{f.label}</td><td>{f.type}</td><td>{f.required ? 'required' : ''}</td><td style={{ whiteSpace: 'normal' }}>{(f.options || []).slice(0, 6).join(', ')}</td></tr>)}</tbody></table></div></>}
          <h4>Not checked</h4><ul className="plain">{rep.uninspected.map((u, i) => <li key={i}><b>{u.section}:</b> {u.reason}</li>)}{!rep.uninspected.length && <li className="muted">Nothing skipped.</li>}</ul>
          {rep.auth.notes.map((n, i) => <p key={i} className="muted small">{n}</p>)}
        </details>
      </>)}
    </div>
  );
}
