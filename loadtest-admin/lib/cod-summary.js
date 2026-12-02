// One honest summary of a COD run, used by the report (HTML + JSON) and by the dashboard.
// It only READS what the journey recorded (step results, checks, cart summary, checkout checks); it never turns a missing or unverified step into a pass.
//
// overall:  PASS     every required check completed and the order was cancelled with status Cancelled
//           BLOCKED  execution was stopped by a safety rule, a human check or a missing requirement; nothing was ordered
//           FAILED   at least one required check failed
//           PARTIAL  some checks passed but the complete journey did not finish / could not be verified
// area status: PASS | FAILED | BLOCKED | UNVERIFIED | NOT_REQUIRED (e.g. no human check was shown) | NOT_REACHED

const STEP_AREAS = [
  ['session', 'Session authentication', ['login']],
  ['discovery', 'Product discovery', ['discovery']],
  ['eligibility', 'Product eligibility (price below the limit)', ['eligibility']],
  ['cart', 'Cart validation (whole-order total below the limit)', ['add_to_cart']],
];
const TAIL_AREAS = [
  ['order', 'COD order placement (found in My Orders)', ['place_order', 'verify_order']],
  ['cancel', 'Order cancellation', ['cancel_order', 'verify_cancel']],
];

const worst = (statuses) => {
  if (statuses.includes('FAIL')) return 'FAILED';
  if (statuses.includes('BLOCKED')) return 'BLOCKED';
  if (statuses.includes('UNVERIFIED')) return 'UNVERIFIED';
  if (statuses.length && statuses.every((s) => s === 'PASS')) return 'PASS';
  return 'NOT_REACHED';
};
const OK = new Set(['PASS', 'NOT_REQUIRED']);

export function codOutcome(m) {
  const steps = (m && m.steps) || [], by = (id) => steps.find((s) => s.id === id), limit = (m && m.cartSummary && m.cartSummary.limitInr) || (m && m.product && m.product.limitInr) || 10000;
  const stat = (ids) => worst(ids.map((id) => (by(id) ? by(id).status : 'SKIPPED')));
  const detail = (ids) => { const s = ids.map(by).find((x) => x && ['FAIL', 'BLOCKED', 'UNVERIFIED'].includes(x.status)); return s ? String(s.error || s.reason || '').slice(0, 300) : ''; };
  const mk = ([id, label, ids]) => ({ id, label, status: stat(ids), detail: detail(ids) });
  const areas = [...STEP_AREAS.map(mk)];
  const co = (m && m.checkout) || null, orderPlaced = !!(m && m.order && m.order.id);
  const fromCheckout = (key, label, fallback) => { const c = co && co[key]; return { id: key === 'payment' ? 'payment' : key === 'verification' ? 'verification' : 'button', label, status: c ? c.status : fallback.status, detail: c ? (c.detail || '') : fallback.detail }; };
  // a manifest from before these checks were recorded: an order that really exists implies they passed; anything else is simply not known
  const legacyPass = !co && orderPlaced && m.verdict === 'PASS';
  areas.push(fromCheckout('payment', 'COD payment selection (only COD selected)', legacyPass ? { status: 'PASS', detail: '' } : { status: by('cod_available') && by('cod_available').status === 'PASS' ? 'NOT_REACHED' : stat(['cod_available']), detail: detail(['cod_available']) }));
  areas.push(fromCheckout('verification', 'Cloudflare human verification', legacyPass ? { status: 'NOT_REQUIRED', detail: '' } : { status: 'NOT_REACHED', detail: '' }));
  areas.push(fromCheckout('button', 'Place Order button readiness (visible, enabled, clickable)', legacyPass ? { status: 'PASS', detail: '' } : { status: 'NOT_REACHED', detail: '' }));
  areas.push(...TAIL_AREAS.map(mk));
  const area = (id) => areas.find((x) => x.id === id), set = (id, patch) => Object.assign(area(id), patch);

  if (m && m.mode === 'readiness') set('session', { status: 'NOT_REACHED', detail: 'No saved session or approved account was selected, so nothing was signed in.' });
  // cart validation also needs the real whole-order total: a cart that was added to but whose total is unknown or too high is not "validated"
  const cs = m && m.cartSummary;
  if (cs) {
    if (cs.totalInr == null) set('cart', { status: 'BLOCKED', detail: 'The order total could not be read from the checkout page.' });
    else if (cs.totalInr >= limit) set('cart', { status: 'BLOCKED', detail: `Cart total ₹${cs.totalInr} is not below ₹${limit}.` });
    else if (area('cart').status === 'PASS') set('cart', { detail: `Cart total ₹${cs.totalInr}${cs.items != null ? ` for ${cs.items} item(s)` : ''}, below ₹${limit}.` });
  } else if (area('cart').status === 'PASS') set('cart', { status: 'UNVERIFIED', detail: 'The product is in the cart, but the whole-order total was not checked.' });
  // an order counts only when it was placed AND found in My Orders; a cancellation only when its final status was read back as Cancelled
  if (area('order').status === 'PASS' && !orderPlaced) set('order', { status: 'UNVERIFIED', detail: 'No real order ID was recorded.' });
  if (area('cancel').status === 'PASS' && !/cancel/i.test(String(m.orderStatus || ''))) set('cancel', { status: 'UNVERIFIED', detail: 'The final order status was not read back as Cancelled.' });
  // an order can only exist if the earlier gates were genuinely passed
  if (area('order').status === 'PASS' && !(OK.has(area('verification').status) && area('button').status === 'PASS' && area('payment').status === 'PASS')) set('order', { status: 'UNVERIFIED', detail: 'The checkout checks (payment selection, human verification, Place order button) were not all recorded as passed.' });

  const allPass = areas.every((a) => OK.has(a.status));
  const orderId = m && m.order && m.order.id, orderMayBeActive = !!orderId && area('cancel').status !== 'PASS';
  const v = m && m.verdict, hvBlocked = ['BLOCKED', 'FAILED'].includes(area('verification').status) && !orderPlaced;
  let overall, message;
  if (allPass && v === 'PASS') { overall = 'PASS'; message = `All required checks completed successfully: the COD order ${orderId} was placed, found in My Orders, cancelled, and its final status is Cancelled.`; }
  else if (v === 'FAIL') { overall = 'FAILED'; message = 'One or more required checks failed. See the failing area below.'; }
  else if (v === 'BLOCKED' || (m && m.mode === 'readiness')) {
    overall = 'BLOCKED';
    message = hvBlocked ? (area('verification').status === 'FAILED' ? 'BLOCKED – Human verification required: the Cloudflare check reported that verification failed; no order was placed.' : 'BLOCKED – Human verification required: no order was placed.')
      : orderId ? `Execution was blocked after an order was created (${orderId}).` : 'Execution was blocked; no order was placed.';
  } else { overall = 'PARTIAL'; message = 'Some checks passed, but the complete journey did not finish or could not be verified.'; }   // includes UNVERIFIED and anything that is not a clean PASS
  if (overall !== 'PASS' && m && m.blockedReason) message += ` Reason: ${m.blockedReason}`;
  if (orderMayBeActive) message += ` WARNING: order ${orderId} was placed but its cancellation is not verified: it may still be ACTIVE. Check My Orders and cancel it yourself if needed.`;
  return { overall, message, areas, orderId: orderId || null, orderMayBeActive, humanVerificationRequired: hvBlocked };
}

/** Plain-language next steps for the report's recommendations list. Never says "no problems" for anything but a verified PASS. */
export function codAdvice(outcome) {
  const { overall, areas } = outcome, bad = areas.find((a) => ['FAILED', 'BLOCKED', 'UNVERIFIED'].includes(a.status));
  if (overall === 'PASS') return [{ level: 'info', text: outcome.message }];
  const head = { BLOCKED: 'This run was BLOCKED. No order was placed and nothing passed.', FAILED: 'This run FAILED.', PARTIAL: 'This run is PARTIAL: it did not finish, so it is not a pass.' }[overall];
  const out = [{ level: overall === 'FAILED' ? 'high' : 'medium', text: `${head} ${bad ? `First problem: ${bad.label} - ${bad.status}${bad.detail ? ` (${bad.detail})` : ''}.` : ''}` }];
  if (areas.find((a) => a.id === 'session').status !== 'PASS') out.push({ level: 'medium', text: 'Select a saved sign-in session in the COD form and press "Check sign-in" until the check confirms the session is signed in. Create one with: node scripts/save-session.mjs <site-url> session-1.json' });
  if (outcome.humanVerificationRequired) out.push({ level: 'medium', text: 'The checkout shows a "Verify you are human" check that only a person can complete. Run again with "Visible windows" (Advanced settings) and tick the box yourself when the browser window shows it. The tool never ticks or bypasses it.' });
  if (outcome.orderMayBeActive) out.push({ level: 'high', text: `Order ${outcome.orderId} may still be active. Open My Orders on the staging site and cancel it.` });
  return out;
}
