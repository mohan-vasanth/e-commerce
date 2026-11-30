// Helpers shared by the evidence and COD journeys: redaction, API watching (real backend requests/responses), and reading a user's real cart.
import { sleep } from './session.js';

export const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const idFromUrl = (u) => { try { const m = new URL(u).pathname.match(/\/p\/([^/]+)/); return m ? decodeURIComponent(m[1]) : null; } catch { return null; } };
export const safeUrl = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u).slice(0, 200); } };
/** Tokens, passwords and one-time codes never reach stored evidence. */
export const redact = (s) => String(s || '').replace(/("(?:access_?token|refresh_?token|id_?token|token|authorization|password|code|otp|secret|card[\w]*|cvv|cvc)"\s*:\s*")[^"]*"/gi, '$1***"').slice(0, 800);
export const roll = (checks) => (checks.some((c) => c.status === 'FAILED') ? 'FAILED' : checks.some((c) => c.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'PASS');

/** Watch backend calls (method + path pattern) while an action runs. */
export function watchApi(page, methods, pathRe) {
  const got = [], started = Date.now();
  const h = async (resp) => {
    try {
      const rq = resp.request(); const p = new URL(resp.url()).pathname;
      if (!methods.includes(rq.method()) || !pathRe.test(p)) return;
      let body = ''; try { body = await resp.text(); } catch { /* streamed */ }
      const tm = rq.timing();
      got.push({ method: rq.method(), url: safeUrl(resp.url()), path: p, status: resp.status(), ms: tm && tm.responseEnd > 0 ? Math.round(tm.responseEnd) : Date.now() - started,
        requestBody: redact(rq.postData()), responseBody: redact(body), rawResponse: body, rawRequest: rq.postData() || '' });
    } catch { /* page closing */ }
  };
  page.on('response', h);
  return { got, async first(ms = 9000) { const end = Date.now() + ms; while (!got.length && Date.now() < end) await sleep(150); return got[0] || null; }, stop() { page.off('response', h); } };
}

/** Open the cart (fresh navigation) and read what is really in THIS user's cart, from the page and from any cart JSON the page loads. */
export async function readCartState(page, { cartUrl, pid, name, settle }) {
  const pend = [];
  const h = (r) => { try { if (r.request().method() === 'GET' && /cart|basket/i.test(new URL(r.url()).pathname) && /json/i.test(r.headers()['content-type'] || '')) pend.push(r); } catch { /* ignore */ } };
  page.on('response', h);
  const resp = await page.goto(cartUrl, { waitUntil: 'load' }); await settle(); page.off('response', h);
  const texts = []; for (const r of pend) { try { texts.push(await r.text()); } catch { /* ignore */ } }
  const ui = await page.evaluate(({ pid, name }) => {
    const root = document.querySelector('main') || document.body, text = root.innerText || '';
    const anchors = [...root.querySelectorAll('a[href]')].filter((a) => pid && a.getAttribute('href').includes(pid));
    const nameHit = !!name && text.toLowerCase().includes(String(name).toLowerCase().slice(0, 28));
    const empty = /(cart|basket|bag) is empty|no items|nothing in your (cart|basket)/i.test(text);
    const signin = /sign in to (see|view) your cart|please (sign|log) ?in/i.test(text);
    let row = null; if (anchors[0]) { let n = anchors[0]; for (let i = 0; i < 7 && n && n !== root; i++, n = n.parentElement) if (n.querySelector('button, input[type=number]')) { row = n; break; } }
    let qty = null, removeFound = false;
    if (row) {
      const inp = row.querySelector('input[type=number], input[aria-label*="quantity" i]');
      if (inp && inp.value) qty = Number(inp.value); else { const m = (row.innerText || '').match(/(?:qty|quantity)\s*[:×x]?\s*(\d+)|[×x]\s*(\d+)\b/i); if (m) qty = Number(m[1] || m[2]); }
      document.querySelectorAll('[data-lt-remove]').forEach((x) => x.removeAttribute('data-lt-remove'));
      const rb = [...row.querySelectorAll('button, a, [role=button]')].find((b) => /remove|delete|cancel|trash|clear/i.test(`${b.innerText || ''} ${b.getAttribute('aria-label') || ''} ${b.title || ''}`));
      if (rb) { rb.setAttribute('data-lt-remove', '1'); removeFound = true; }
    }
    return { linkHits: anchors.length, nameHit, empty, signin, qty, removeFound, otherProducts: root.querySelectorAll('a[href*="/p/"]').length, hasRow: !!row };
  }, { pid, name });
  const apiObserved = texts.length > 0, apiHit = texts.some((t) => pid && t.includes(pid));
  return { ...ui, status: resp ? resp.status() : 0, apiObserved, apiHit, present: ui.linkHits > 0 || ui.nameHit, recognized: ui.linkHits > 0 || ui.nameHit || ui.empty || ui.otherProducts > 0 || apiObserved };
}

/** Marks up to `max` child-category controls (sidebar filters or links) with data-lt-child="i" and returns their names. Re-run after every re-render. */
export async function markChildCategories(page, max = 5) {
  const r = await page.evaluate((max) => {
    document.querySelectorAll('[data-lt-child]').forEach((x) => x.removeAttribute('data-lt-child'));
    const bad = /^(sub-?)?categor(y|ies)$|show \d* ?more|view all|clear|reset/i, out = [];
    const heads = [...document.querySelectorAll('aside h2, aside h3, aside h4, aside legend, aside summary, aside div, aside span, aside p')].filter((e) => e.offsetParent && /^(sub-?)?categor(y|ies)$/i.test((e.innerText || '').trim()));
    for (const h of heads) {
      let box = h;
      for (let i = 0; i < 4 && box && !out.length; i++, box = box.parentElement) {
        const items = [...box.querySelectorAll('li label, li a[href], label')].filter((e) => e.offsetParent && (e.innerText || '').trim().length > 1 && !bad.test((e.innerText || '').trim()));
        items.slice(0, max).forEach((e, k) => { e.setAttribute('data-lt-child', String(k)); out.push({ i: k, name: (e.innerText || '').trim().split('\n')[0] }); });
      }
      if (out.length) break;
    }
    let via = 'facet';
    if (!out.length) { via = 'links'; // fallback: ordinary category links inside the page body
      const main = document.querySelector('main') || document.body, here = location.pathname;
      [...main.querySelectorAll('a[href*="/c/"]')].filter((a) => a.offsetParent && !a.closest('header, nav') && a.getAttribute('href').split('?')[0] !== here && (a.innerText || '').trim().length > 1).slice(0, max)
        .forEach((a, k) => { a.setAttribute('data-lt-child', String(k)); out.push({ i: k, name: (a.innerText || '').trim().split('\n')[0] }); });
    }
    return { via, items: out };
  }, max);
  const arr = r.items; arr.via = r.via; return arr;
}
