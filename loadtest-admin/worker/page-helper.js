/* Injected into inspected pages as a plain browser script (window.__lt). Suggests Playwright selectors, most stable first:
   data-testid > name attribute > stable id > aria-label > placeholder > visible text > href pattern > type > css class (fragile). */
(() => {
  const UNSTABLE = /(\d{3,}|[0-9a-f]{8,}|reka|radix|headlessui|:r[0-9a-z]+:|^ember|^react-|^css-)/i;
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const visible = (e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const shortText = (t) => clean(String(t).split(/[,\n]/)[0]).slice(0, 40);

  function candidates(el) {
    const tag = el.tagName.toLowerCase(), out = [];
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy']) { const v = el.getAttribute(a); if (v) out.push({ selector: `[${a}="${esc(v)}"]`, strategy: a, stability: 'high' }); }
    const nm = el.getAttribute('name');
    if (nm && ['input', 'select', 'textarea', 'button'].includes(tag) && !UNSTABLE.test(nm)) out.push({ selector: `${tag}[name="${esc(nm)}"]`, strategy: 'name', stability: 'high' });
    if (el.id && !UNSTABLE.test(el.id)) out.push({ selector: `#${CSS.escape(el.id)}`, strategy: 'id', stability: 'high' });
    const al = clean(el.getAttribute('aria-label'));
    if (al) { // labels with 3+ words or a comma usually embed a product name ("Quantity of Mug"): use the stable leading words as a prefix
      const head = clean(al.split(',')[0]), words = head.split(' '), exact = words.length <= 2 && head === al, val = exact ? al : words.slice(0, 2).join(' ');
      out.push({ selector: `${tag}[aria-label${exact ? '=' : '^='}"${esc(val)}"]`, strategy: 'aria-label', stability: exact ? 'high' : 'medium' }); }
    const ph = el.getAttribute('placeholder');
    if (ph) out.push({ selector: `${tag}[placeholder="${esc(ph)}"]`, strategy: 'placeholder', stability: 'medium' });
    if (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button') {
      const t = shortText(el.innerText || '');
      if (t.length >= 2 && !/\d{3,}/.test(t)) out.push({ selector: `${tag}:visible:has-text("${esc(t)}")`, strategy: 'text', stability: 'medium' });
    }
    if (tag === 'a') { const h = el.getAttribute('href'); if (h && h.startsWith('/') && h.split('/')[1]) out.push({ selector: `a[href*="/${h.split('/')[1]}/"]`, strategy: 'href-pattern', stability: 'medium' }); }
    if (/^h[1-3]$/.test(tag)) out.push({ selector: tag, strategy: 'tag', stability: 'medium' }); // a page's main heading is normally unique
    if (tag === 'input' && el.type) out.push({ selector: `input[type="${el.type}"]`, strategy: 'type', stability: 'low' });
    const cls = [...el.classList].filter((c) => !/[:\[\]\/]/.test(c) && c.length < 30 && !UNSTABLE.test(c)).slice(0, 2);
    if (cls.length) out.push({ selector: `${tag}.${cls.map((c) => CSS.escape(c)).join('.')}`, strategy: 'css-class', stability: 'low' });
    return out;
  }

  // Label text for a form control: aria-label, <label for>, wrapping label, aria-labelledby, placeholder.
  function labelOf(el) {
    const al = el.getAttribute('aria-label'); if (al) return clean(al);
    if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l) return clean(l.innerText); }
    const wrap = el.closest('label'); if (wrap) return clean(wrap.innerText);
    const by = el.getAttribute('aria-labelledby'); if (by) { const t = by.split(' ').map((i) => document.getElementById(i)?.innerText || '').join(' '); if (clean(t)) return clean(t); }
    return clean(el.getAttribute('placeholder') || '');
  }

  // Container of a cart total line: the label element's parent that also holds the amount.
  function amountContainer(labelEl) {
    let n = labelEl; for (let i = 0; i < 3 && n; i++, n = n.parentElement) if (/[\d]/.test(n.innerText || '') && n !== document.body) return n;
    return null;
  }

  window.__lt = { candidates, labelOf, clean, visible, amountContainer, shortText };
})();
