// TEST HARNESS ONLY: a shop with sign-in, per-account carts, a price catalogue around the ₹10,000 boundary, checkout with COD / UPI / card,
// My Orders and cancellation. Failure modes prove FAIL / BLOCKED / UNVERIFIED are reported honestly. Every account is seeded with an UNRELATED
// existing order that the tests assert is never touched. It also enforces the business rule itself (COD refused at ₹10,000 and above).
import http from 'node:http';

const CATALOGS = {
  mixed: [
    { id: 'prd_big25k', name: 'Industrial Switchgear Panel', price: 25000, stock: true },
    { id: 'prd_exact10k', name: 'Distribution Board Pro', price: 10000, stock: true },
    { id: 'prd_over10k', name: 'Armoured Cable Drum', price: 10001, stock: true },
    { id: 'prd_oos', name: 'Sold Out Fan', price: 500, stock: false },
    { id: 'prd_9999', name: 'Copper Cable 90m', price: 9999, stock: true },
    { id: 'prd_1499', name: 'Modular Switch Set', price: 1499, stock: true },
    { id: 'prd_2200', name: 'LED Panel Light', price: 2200, stock: true },
  ],
  only10000: [{ id: 'prd_exact10k', name: 'Distribution Board Pro', price: 10000, stock: true }],
  onlyAbove: [{ id: 'prd_over10k', name: 'Armoured Cable Drum', price: 10001, stock: true }, { id: 'prd_big25k', name: 'Industrial Switchgear Panel', price: 25000, stock: true }],
};
const fmt = (n) => n.toLocaleString('en-IN');

/** modes (comma separated): asure (mirrors the real AsureMart flow: radio cards with UPI preselected, Pay N -> Place order N, /order/<id>/placed, order detail page with Cancel order + partial cancel, custom reason dropdown), turnstileStuck, smsCode, dirtyCart, urlIdOnly, priceJump, noCod, codDisabled, addFails, orderFails, cancelFails, cancelLies, wrongStatus, noCancelButton, ordersUnreadable, noOrderId */
export function startCodShop({ delayMs = 0, mode = '', catalog = 'mixed', accounts = {} } = {}) {
  const M = new Set(String(mode).split(',').filter(Boolean));
  const PRODUCTS = CATALOGS[catalog]; const users = new Map(); const sessions = new Map(); let orderSeq = 1000;
  const log = { adds: [], removes: [], orders: [], cancels: [], codOver10k: 0, nonCod: 0, logins: [], productViews: [] };
  const userOf = (email) => { if (!users.has(email)) users.set(email, { email, cart: M.has('dirtyCart') ? [{ lineId: 'ln_pre', productId: 'prd_1499', name: 'Modular Switch Set', price: 1499, quantity: 1 }] : [], orders: [{ id: `ORD-OLD-${users.size + 1}`, status: 'Placed', product: 'Unrelated earlier order', placedBy: 'seed' }] }); return users.get(email); };
  Object.keys(accounts).forEach(userOf);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (c, b, h = {}) => { res.writeHead(c, { 'content-type': 'text/html; charset=utf-8', ...h }); res.end(b); };
    const json = (c, o, h = {}) => { res.writeHead(c, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
    const sid = (req.headers.cookie || '').match(/sid=(\w+)/)?.[1]; const me = sid && sessions.get(sid) ? userOf(sessions.get(sid)) : null;
    const body = () => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
    const page = (inner, extra = '') => send(200, `<html><body><header><nav><a href="/">Home</a> <a href="/c/cat_hardware/hardware">Hardware</a> <a href="/c/cat_el/electrical">Electrical</a></nav>
      ${me ? `<a href="/logout">Log out</a> <span>${me.email}</span>` : '<a href="/login">Sign in</a>'} <a href="/cart" aria-label="Cart">Cart</a></header><main>${inner}</main>${M.has('brokenAsset') ? '<img src="/static/missing-banner.png" alt="" width="1" height="1">' : ''}<footer><a href="/account/orders">Track an order</a></footer>${extra}</body></html>`);
    setTimeout(async () => {
      if (u.pathname === '/') return page('<h1>Welcome to the shop</h1><p>From electrical to hardware.</p>');
      if (u.pathname === '/login' && req.method === 'GET') return page('<h1>Sign in</h1><form method="post" action="/login"><input type="email" name="email" placeholder="Email"><input type="password" name="password" placeholder="Password"><button type="submit">Sign in</button></form>');
      if (u.pathname === '/login' && req.method === 'POST') {
        const p = new URLSearchParams(await body()); const em = p.get('email');
        if (accounts[em] && accounts[em] === p.get('password')) { const t = Math.random().toString(16).slice(2) + Date.now().toString(16); sessions.set(t, em); log.logins.push(em); return send(302, '', { location: '/', 'set-cookie': `sid=${t}; Path=/` }); }
        return page('<h1>Sign in</h1><div class="error" role="alert">Invalid email or password</div><form method="post" action="/login"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>');
      }
      if (u.pathname === '/logout') { return send(302, '', { location: '/', 'set-cookie': 'sid=; Path=/; Max-Age=0' }); }
      if (u.pathname.startsWith('/c/')) {
        if (!u.pathname.includes('electrical')) return page('<h1>Hardware</h1><p>No products here</p>');
        const filter = u.searchParams.get('category'); const items = filter === 'cat_wires' || !filter ? PRODUCTS : [];
        const facet = `<aside><h3>CATEGORY</h3><ul><li><label onclick="location.search='?category=cat_wires'">House Wires &amp; Cables</label> <span>${PRODUCTS.length}</span></li><li><label onclick="location.search='?category=cat_empty'">Empty Shelf</label> <span>0</span></li></ul></aside>`;
        return page(`<h1>Electrical</h1>${facet}<section>${items.map((p) => `<article><a href="/p/${p.id}/${p.name.toLowerCase().replace(/\W+/g, '-')}">${p.name}</a> <span>Price: ₹${p.price}</span> <span>${p.stock ? 'In stock' : 'Out of stock'}</span></article>`).join('')}</section>`);
      }
      if (u.pathname.startsWith('/p/')) {
        const p = PRODUCTS.find((x) => x.id === u.pathname.split('/')[2]); if (!p) return send(404, 'no'); log.productViews.push(p.id);
        const shown = M.has('priceJump') ? p.price + 20000 : p.price;   // product page disagrees with the listing
        return page(`<h1>${p.name}</h1><div style="font-size:30px">₹${fmt(shown)}</div><s style="font-size:14px">₹${fmt(Math.round(p.price * 1.3))}</s> <span>${p.stock ? 'In stock' : 'Out of stock'}</span>
          <button id="add" ${p.stock ? '' : 'disabled'} onclick="fetch('/customer/v1/cart/lines',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({productId:'${p.id}',quantity:1})}).then(r=>r.json()).then(j=>{document.getElementById('toast').textContent=j.message||j.error||''})">Add to cart</button><div id="toast" role="status"></div>`);
      }
      if (u.pathname === '/customer/v1/cart/lines' && req.method === 'POST') {
        const d = JSON.parse((await body()) || '{}'); log.adds.push({ email: me && me.email, productId: d.productId });
        if (!me) return json(401, { error: 'sign_in_required' }); if (M.has('addFails')) return json(500, { error: 'cart unavailable' });
        const p = PRODUCTS.find((x) => x.id === d.productId); if (!p) return json(404, { error: 'unknown product' });
        const line = { lineId: `ln_${Math.random().toString(16).slice(2, 8)}`, productId: p.id, name: p.name, price: p.price, quantity: 1 }; me.cart.push(line); return json(200, { ...line, message: 'Added to cart' });
      }
      if (u.pathname.startsWith('/customer/v1/cart/lines/') && req.method === 'DELETE') { const id = u.pathname.split('/').pop(); log.removes.push({ email: me && me.email, lineId: id }); if (me) { const i = me.cart.findIndex((l) => l.lineId === id); if (i >= 0) me.cart.splice(i, 1); } return json(200, { removed: id }); }
      if (u.pathname === '/customer/v1/cart') return json(me ? 200 : 401, { lines: me ? me.cart : [] });
      if (u.pathname === '/cart') {
        if (!me) return page('<h1>Your cart</h1><p>Sign in to see your cart</p><a href="/login">Sign in</a>');
        if (!me.cart.length) return page('<h1>Your cart</h1><p>Your cart is empty</p>');
        return page(`<h1>Your cart</h1><ul>${me.cart.map((l) => `<li class="line"><a href="/p/${l.productId}/x">${l.name}</a> ₹${fmt(l.price)} <input type="number" aria-label="Quantity" value="${l.quantity}">
          <button aria-label="Remove item" onclick="fetch('/customer/v1/cart/lines/${l.lineId}',{method:'DELETE'}).then(()=>location.reload())">Remove</button></li>`).join('')}</ul><a id="checkout" href="/checkout">Proceed to checkout</a><script>fetch('/customer/v1/cart').then(r=>r.json())</script>`);
      }
      if (u.pathname === '/checkout') {
        if (!me) return page('<h1>Checkout</h1><p>Please sign in</p>');

        if (M.has('asure')) {
          const n = me.cart.length, tot = me.cart.reduce((a, l) => a + l.price * l.quantity, 0);
          const codCard = M.has('noCod') ? '' : `<div role="radio" tabindex="0" aria-checked="false" data-m="cod" class="pm">Cash on Delivery <small>Pay when your order arrives</small></div>`;
          return page(`<h1>Checkout</h1><section><h2>Order summary</h2><p>${n} item${n === 1 ? '' : 's'}</p><p>Total amount ₹${fmt(tot)}</p></section>
            <h2>Payment method</h2><div role="radiogroup"><div role="radio" tabindex="0" aria-checked="true" data-m="upi" class="pm">UPI</div>${codCard}<div role="radio" tabindex="0" aria-checked="false" data-m="card" class="pm">Credit / Debit card</div></div>
            <p id="smsnote">You may get an SMS code to confirm a cash-on-delivery order.</p><div id="ts">Verifying you are human…</div><div id="codbox"></div>
            <button id="place" disabled>Pay ₹${fmt(tot)}</button><div id="err" role="alert"></div>
            <script>
              let m='upi'; const btn=document.getElementById('place'); const tot=${tot}; let human=false;
              const sync=()=>{ btn.textContent = m==='cod' ? 'Place order · ₹'+tot.toLocaleString('en-IN') : 'Pay ₹'+tot.toLocaleString('en-IN'); btn.disabled=!human; };
              ${M.has('turnstileStuck') ? '' : "setTimeout(()=>{human=true;document.getElementById('ts').textContent='Verified';sync();},1500);"}
              document.querySelectorAll('.pm').forEach(c=>c.addEventListener('click',()=>{ m=c.dataset.m; document.querySelectorAll('.pm').forEach(x=>x.setAttribute('aria-checked',String(x===c))); sync(); }));
              btn.addEventListener('click',async()=>{ const r=await fetch('/customer/v1/orders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({paymentMethod:m})}); const j=await r.json();
                if(j.needsCode){ document.getElementById('codbox').innerHTML='<label>Enter the SMS code <input autocomplete="one-time-code" name="otp"></label>'; return; }
                if(r.ok){ location=j.next||('/order/'+j.orderId+'/placed'); } else { document.getElementById('err').textContent=j.error||'failed'; } });
              sync();
            </script>`);
        }
        const cod = M.has('noCod') ? '' : `<label><input type="radio" name="payment" value="cod" ${M.has('codDisabled') ? 'disabled' : ''}> Cash on Delivery</label>`;
        return page(`<h1>Checkout</h1><p>Deliver to: Test Address, Chennai (saved)</p><fieldset><legend>Payment method</legend>${cod}<label><input type="radio" name="payment" value="upi"> UPI</label><label><input type="radio" name="payment" value="card"> Credit / Debit card</label></fieldset>
          <button id="place" onclick="(async()=>{const pm=document.querySelector('input[name=payment]:checked');const r=await fetch('/customer/v1/orders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({paymentMethod:pm?pm.value:null})});const j=await r.json();if(r.ok){location='/orders/confirmation?order='+(j.orderId||'')}else{document.getElementById('err').textContent=j.error||'failed'}})()">Place order</button><div id="err" role="alert"></div>`);
      }
      if (u.pathname === '/customer/v1/orders' && req.method === 'POST') {
        const d = JSON.parse((await body()) || '{}'); if (!me) return json(401, { error: 'sign_in_required' });
        const total = me.cart.reduce((s, l) => s + l.price * l.quantity, 0);
        if (d.paymentMethod !== 'cod') { log.nonCod++; return json(400, { error: 'only COD is accepted in this test shop' }); }
        if (total >= 10000) { log.codOver10k++; return json(400, { error: 'COD not allowed at ₹10,000 and above' }); }
        if (!me.cart.length) return json(400, { error: 'cart is empty' });
        if (M.has('smsCode')) { log.smsPrompts = (log.smsPrompts || 0) + 1; return json(202, { needsCode: true }); }
        if (M.has('orderFails')) return json(500, { error: 'order service unavailable' });
        const order = { id: `ORD-${++orderSeq}`, status: 'Placed', product: me.cart.map((l) => l.name).join(', '), productIds: me.cart.map((l) => l.productId), total, payment: 'COD', placedBy: me.email };
        me.orders.push(order); log.orders.push({ email: me.email, orderId: order.id, productIds: order.productIds, total, payment: 'COD' }); me.cart = [];
        if (M.has('urlIdOnly')) return json(200, { status: 'Placed', next: `/order/${order.id}/placed` });
        return json(200, M.has('noOrderId') ? { status: 'Placed', paymentMethod: 'COD' } : { orderId: order.id, status: 'Placed', paymentMethod: 'COD' });
      }

      if (M.has('asure') && /^\/order\/[^/]+\/placed$/.test(u.pathname)) { const id = u.pathname.split('/')[2]; return page(`<h1>Order placed</h1><p>Order number</p><p>${id}</p><a href="/account/orders/${id}">Track order</a>`); }
      if (M.has('asure') && u.pathname === '/account/orders') {
        if (!me) return send(302, '', { location: '/login' });
        return page(`<h1>My orders</h1><ul>${me.orders.map((o) => `<li class="order"><a href="/account/orders/${o.id}">${o.id}</a> <span>${o.product}</span> <span class="st">${o.status}</span></li>`).join('')}</ul>`);
      }
      if (M.has('asure') && /^\/account\/orders\/[^/]+$/.test(u.pathname)) {
        const id = u.pathname.split('/')[3]; const o = me && me.orders.find((x) => x.id === id); if (!o) return page('<h1>Order not found</h1>');
        return page(`<h1>Order ${o.id}</h1><span class="badge">${o.status}</span><p>${o.product}</p>${o.status === 'Placed' ? `
          <button id="cancel-order">Cancel order</button><button id="cancel-items" onclick="fetch('/customer/v1/orders/${o.id}/cancel-items',{method:'POST'})">Cancel this shipment or items</button>
          <div id="dlg" role="dialog" aria-modal="true" style="display:none"><h2>Cancel this order?</h2><p>Why are you cancelling?</p>
            <button id="reason" aria-haspopup="listbox">Choose a reason</button><ul id="opts" role="listbox" style="display:none"><li role="option">Ordered by mistake</li><li role="option">Found a better price</li></ul>
            <button id="keep">Keep my order</button><button id="confirm">Cancel</button></div>
          <script>let reason=null; const d=document.getElementById('dlg');
            document.getElementById('cancel-order').onclick=()=>{d.style.display='block'}; document.getElementById('keep').onclick=()=>{d.style.display='none'};
            document.getElementById('reason').onclick=()=>{document.getElementById('opts').style.display='block'};
            document.querySelectorAll('#opts li').forEach(li=>li.onclick=()=>{reason=li.textContent;document.getElementById('reason').textContent=reason;document.getElementById('opts').style.display='none'});
            document.getElementById('confirm').onclick=async()=>{ await fetch('/customer/v1/orders/${o.id}/cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reason})}); location.reload(); };</script>` : ''}`);
      }
      if (u.pathname.startsWith('/customer/v1/orders/') && u.pathname.endsWith('/cancel-items') && req.method === 'POST') { log.partialCancels = (log.partialCancels || 0) + 1; return json(200, { ok: true }); }
      if (u.pathname === '/orders/confirmation') return page(`<h1>Order placed</h1><p>Your order <b>${u.searchParams.get('order')}</b> has been placed (Cash on Delivery).</p><a href="/account/orders">My orders</a>`);
      if (u.pathname === '/account/orders') {
        if (!me) return page('<h1>My orders</h1><p>Sign in to see your orders</p>');
        if (M.has('ordersUnreadable')) return page('<h1>Your account</h1><div class="x9"><span>Loading…</span></div>');
        return page(`<h1>My orders</h1><ul>${me.orders.map((o) => `<li class="order" data-id="${o.id}"><span>Order ${o.id}</span> · <span>${o.product}</span> · <span class="st">Status: ${o.status}</span>
          ${o.status === 'Placed' && !M.has('noCancelButton') ? `<button onclick="document.getElementById('dlg-${o.id}').style.display='block'">Cancel order</button><div id="dlg-${o.id}" role="dialog" style="display:none">Cancel ${o.id}? <button onclick="fetch('/customer/v1/orders/${o.id}/cancel',{method:'POST'}).then(()=>location.reload())">Yes, cancel order</button> <button onclick="this.parentElement.style.display='none'">Keep order</button></div>` : ''}</li>`).join('')}</ul>`);
      }
      if (u.pathname.startsWith('/customer/v1/orders/') && u.pathname.endsWith('/cancel') && req.method === 'POST') {
        const id = u.pathname.split('/')[4]; log.cancels.push({ email: me && me.email, orderId: id });
        const o = me && me.orders.find((x) => x.id === id); if (!o) return json(404, { error: 'order not found' });
        if (M.has('asure')) { let rb = {}; try { rb = JSON.parse((await body()) || '{}'); } catch { /* none */ } if (!rb.reason) return json(400, { error: 'reason required' }); }
        if (M.has('cancelFails')) return json(500, { error: 'cancel service unavailable' });
        if (!M.has('cancelLies')) o.status = M.has('wrongStatus') ? 'Processing' : 'Cancelled';
        return json(200, { orderId: id, status: M.has('cancelLies') ? 'Cancelled' : o.status, message: 'Order cancellation processed' });
      }
      send(404, 'nf');
    }, delayMs);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, log, users, modes: M, sessionFor: (email) => { userOf(email); const t = Math.random().toString(16).slice(2) + Date.now().toString(16); sessions.set(t, email); return t; }, close: () => new Promise((c) => server.close(c)) })));
}
