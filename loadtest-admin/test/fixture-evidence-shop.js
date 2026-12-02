// TEST HARNESS ONLY: a shop modelled on the structure of the real staging site (Electrical menu -> parent category with child-category FILTERS ->
// product cards with stock labels -> product page -> JSON cart API with per-visitor carts). Each cookie = one isolated cart.
// Failure modes let the tests prove that FAILED / UNVERIFIED / SKIPPED are reported honestly.
import http from 'node:http';

const CHILDREN = [{ id: 'cat_wires', name: 'House Wires & Cables' }, { id: 'cat_switches', name: 'Modular Switches & Sockets' }];
const PRODUCTS = {
  cat_wires: [{ id: 'prd_oos1', name: 'Copper Wire 1.5mm (sold out)', price: 900, stock: false }, { id: 'prd_wire2', name: 'Copper Wire 2.5mm', price: 1400, stock: true }, { id: 'prd_wire3', name: 'Flexible Cable 3-core', price: 2100, stock: true }],
  cat_switches: [{ id: 'prd_sw1', name: 'Modular Switch 6A', price: 85, stock: true }],
};
const ALL = Object.values(PRODUCTS).flat();

/** modes: brokenAdd (200 but nothing added), signIn (401 for add), removeFails (500), removeLies (200 but item stays), opaqueCart (cart page cannot be interpreted) */
export function startEvidenceShop({ delayMs = 0, mode = '' } = {}) {
  const carts = new Map(); let lineSeq = 0; const log = { adds: [], removes: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (c, b, h = {}) => { res.writeHead(c, { 'content-type': 'text/html', ...h }); res.end(b); };
    const json = (c, o, h = {}) => { res.writeHead(c, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
    let sid = (req.headers.cookie || '').match(/sid=(\w+)/)?.[1]; const fresh = !sid;
    if (!sid) sid = Math.random().toString(16).slice(2) + Date.now().toString(16);
    const setc = fresh ? { 'set-cookie': `sid=${sid}; Path=/` } : {};
    if (!carts.has(sid)) carts.set(sid, []);
    const cart = carts.get(sid);
    const body = () => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
    const page = (inner) => send(200, `<html><body><header><nav><a href="/">Home</a> <a href="/c/cat_hardware/hardware">Hardware</a> <a href="/c/cat_el/electrical">Electrical</a> <a href="/c/cat_plumb/plumbing">Plumbing</a></nav><a href="/cart" aria-label="Cart">Cart</a></header><main>${inner}</main></body></html>`, setc);
    setTimeout(async () => {
      if (String(mode).includes('cfFailed') && u.pathname === '/') { log.homeHits = (log.homeHits || 0) + 1; return send(200, '<html><head><title>Security check</title></head><body><h1>Security check</h1><div class="cf-turnstile"><iframe src="about:blank"></iframe></div><p>Verification failed. Please try again.</p></body></html>'); }
      if (u.pathname === '/') return page('<h1>Welcome</h1><a href="/c/cat_hardware/hardware">Hardware</a><h2>Featured</h2>');
      if (u.pathname.startsWith('/c/')) {
        const filter = u.searchParams.get('category');
        const isEl = u.pathname.includes('electrical');
        if (!isEl) return page('<h1>Other category</h1><p>No products here</p>');
        const items = filter ? (PRODUCTS[filter] || []) : ALL;
        // child categories are FILTER checkboxes that re-render the list (URL gets ?category=...), exactly like the real site
        const facet = `<aside><h3>CATEGORY</h3><ul>${CHILDREN.map((c) => `<li><button type="button" role="checkbox" aria-checked="${filter === c.id}" id="f-${c.id}" onclick="location.search='?category=${c.id}'"></button><label for="f-${c.id}" onclick="location.search='?category=${c.id}'">${c.name}</label> <span>${PRODUCTS[c.id].length}</span></li>`).join('')}</ul></aside>`;
        return page(`<h1>Electrical</h1><p>${items.length} products</p>${facet}<section>${items.map((p) => `<article><a href="/p/${p.id}/${p.name.toLowerCase().replace(/\W+/g, '-')}">${p.name}</a> <span>Price: ₹${p.price}</span> <span>${p.stock ? 'In stock' : 'Out of stock'}</span></article>`).join('')}</section>`);
      }
      if (u.pathname.startsWith('/p/')) {
        const p = ALL.find((x) => x.id === u.pathname.split('/')[2]); if (!p) return send(404, 'no');
        return page(`<h1>${p.name}</h1><span>₹${p.price}</span><span>${p.stock ? 'In stock' : 'Out of stock'}</span>
          <button id="add" ${p.stock ? '' : 'disabled'} onclick="fetch('/customer/v1/cart/lines',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({productId:'${p.id}',quantity:1})}).then(r=>r.json()).then(j=>{document.title=j.message||'added';document.getElementById('toast').textContent=j.message||'Added to cart'}).catch(()=>{})">Add to cart</button><div id="toast" role="status"></div>`);
      }
      if (u.pathname === '/customer/v1/cart/lines' && req.method === 'POST') {
        const d = JSON.parse((await body()) || '{}'); log.adds.push({ sid, productId: d.productId });
        if (mode === 'signIn') return json(401, { error: 'sign_in_required' });
        const p = ALL.find((x) => x.id === d.productId);
        if (!p) return json(404, { error: 'unknown product' });
        if (mode === 'brokenAdd') return json(200, { lineId: 'ghost', productId: d.productId, quantity: 1, message: 'Added to cart' }); // lies: nothing is stored
        const line = { lineId: `ln_${++lineSeq}`, productId: p.id, name: p.name, price: p.price, quantity: 1 }; cart.push(line);
        return json(200, { ...line, message: 'Added to cart' });
      }
      if (u.pathname.startsWith('/customer/v1/cart/lines/') && req.method === 'DELETE') {
        const lineId = u.pathname.split('/').pop(); log.removes.push({ sid, lineId });
        if (mode === 'removeFails') return json(500, { error: 'cannot remove' });
        if (mode !== 'removeLies') { const i = cart.findIndex((l) => l.lineId === lineId); if (i >= 0) cart.splice(i, 1); }
        return json(200, { removed: lineId });
      }
      if (u.pathname === '/customer/v1/cart') return json(200, { lines: cart });
      if (u.pathname === '/cart') {
        if (mode === 'opaqueCart') return page('<h1>Your basket</h1><div class="x9f"><span>Items: loading…</span></div>'); // nothing recognisable: not a product link, not "empty"
        if (!cart.length && mode === 'opaqueEmpty') return page('<h1>Your basket</h1><div class="x9f"><span>Items: loading…</span></div>'); // an empty cart that cannot be interpreted
        if (!cart.length) return page('<h1>Your cart</h1><p>Your cart is empty</p>');
        return page(`<h1>Your cart</h1><ul>${cart.map((l) => `<li class="line"><a href="/p/${l.productId}/x">${l.name}</a> <span>₹${l.price}</span> <input type="number" aria-label="Quantity" value="${l.quantity}">
          <button aria-label="Remove item" onclick="fetch('/customer/v1/cart/lines/${l.lineId}',{method:'DELETE'}).then(r=>{ if(r.ok) location.reload(); else document.getElementById('err').textContent='Could not remove' })">Remove</button></li>`).join('')}</ul><div id="err" role="alert"></div>
          <script>fetch('/customer/v1/cart').then(r=>r.json())</script>`);
      }
      send(404, 'nf');
    }, delayMs);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, log, carts, close: () => new Promise((c) => server.close(c)) })));
}
