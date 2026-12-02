// TEST HARNESS ONLY: a tiny shop used to exercise the shopping journey and site discovery with real browsers.
// Not a stand-in for the target site; results against it are never reported as load-test results.
import http from 'node:http';

const PRODUCTS = [{ id: 1, name: 'Mug', price: 10 }, { id: 2, name: 'Shirt', price: 25.5 }, { id: 3, name: 'Hat', price: 15 }, { id: 4, name: 'Bag', price: 40 }];

// brokenImage: product pages include an image that returns a real 404 (only for tests that need to prove 4xx handling). Default OFF so ordinary runs see no unexpected errors.
// cf: simulate a Cloudflare-style verification page on the homepage until it is passed. Modes: 'pending' (resolves by itself after ~2.5 s, like a managed challenge),
//     'pending-forever', 'manual' (resolves only when a human calls shop.cfPass()), 'failed', 'expired', 'widget' (the widget never loads).
export function startFixtureShop({ delayMs = 0, requireSignIn = false, failAfterProductRequests = 0, brokenImage = false, cf = '' } = {}) {
  const carts = new Map(); const orders = []; const emails = new Set(); let duplicates = 0; const hits = { placeOrder: 0, cartAdd: 0, product: 0, all: 0, home: 0, productViews: 0 }; let cfPassed = false;
  const cfPage = (mode) => {
    const pend = (extra = '') => `<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking if the site connection is secure</p><div id="challenge-stage"></div>${extra}</body></html>`;
    const box = (inner, msg) => `<html><head><title>Security check</title></head><body><h1>Security check</h1>${inner}<p>${msg}</p></body></html>`;
    if (mode === 'pending') return pend("<script>setTimeout(function(){fetch('/__cf/pass',{method:'POST'}).then(function(){location.reload()})},2500)</script>");
    if (mode === 'pending-forever') return pend();
    if (mode === 'manual') return pend("<p>Verify you are human by completing the action below.</p><script>setInterval(function(){fetch('/__cf/status').then(function(r){return r.json()}).then(function(j){if(j.passed)location.reload()})},400)</script>");
    if (mode === 'failed') return box('<div class="cf-turnstile"><iframe src="about:blank" title="challenge"></iframe></div>', 'Verification failed. Please try again.');
    if (mode === 'expired') return box('<div class="cf-turnstile"><iframe src="about:blank" title="challenge"></iframe></div>', 'Challenge expired. Check the box to refresh.');
    return box('<div class="cf-turnstile"></div>', 'Complete the security check, then try again.');   // 'widget': nothing ever renders
  };
  const page = (b) => `<html><body>${b}</body></html>`;
  const server = http.createServer((req, res) => {
    const send = (c, b, h = {}) => { res.writeHead(c, { 'content-type': 'text/html', ...h }); res.end(b); };
    const sid = (req.headers.cookie || '').match(/sid=(\w+)/)?.[1];
    const cart = sid ? carts.get(sid) : null;
    const u = new URL(req.url, 'http://x'); hits.all++;   // every HTTP request the shop really receives (used to cross-check the dashboard's request totals)
    const body = () => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
    setTimeout(async () => {
      if (cf && u.pathname === '/__cf/pass' && req.method === 'POST') { cfPassed = true; return send(200, 'ok'); }
      if (u.pathname === '/__cf/status') return send(200, JSON.stringify({ passed: cfPassed }), { 'content-type': 'application/json' });
      if (u.pathname === '/') hits.home++;
      if (cf && !cfPassed && u.pathname === '/') return send(200, cfPage(cf));
      if (u.pathname.startsWith('/p/')) hits.productViews++;
      if (u.pathname === '/') return send(200, page('<nav><a class="cat" href="/c/1">Kitchen</a><a class="cat" href="/c/2">Apparel</a><a class="cat" href="/c/3">Empty shelf</a></nav><h1>Shop</h1><input type="search" placeholder="Search products" name="q"><h2>Featured</h2>'));
      if (u.pathname === '/c/3') return send(200, page('<h1>Empty shelf</h1><p>No products here yet</p>'));
      if (u.pathname.startsWith('/c/')) return send(200, page(`<h1>Category</h1>${PRODUCTS.map((p) => `<div><a class="product" href="/p/${p.id}">${p.name}</a> <span>$${p.price.toFixed(2)}</span></div>`).join('')}<a rel="next" href="/c/1?page=2">Next</a>`));
      if (u.pathname.startsWith('/p/')) {
        if (failAfterProductRequests && ++hits.product > failAfterProductRequests) return send(503, 'overloaded'); // simulated breaking point
        const p = PRODUCTS.find((x) => x.id === Number(u.pathname.split('/')[2]));
        if (!p) return send(404, 'no');
        return send(200, page(`<main>${brokenImage ? `<img src="/missing-${p.id}.png" width="1" height="1" alt="">` : ''}<h1 class="name" data-testid="product-name">${p.name}</h1><span class="price" style="font-size:24px">$${p.price.toFixed(2)}</span> <s>$${(p.price * 2).toFixed(2)}</s> <span>In stock</span><select class="variant" name="size" aria-label="Size"><option>Pick</option><option>S</option><option>M</option></select><input class="qty" name="qty" aria-label="Quantity of ${p.name}" value="1">
          <button id="add" data-testid="add-to-cart" onclick="fetch('/cart/add',{method:'POST',body:JSON.stringify({id:${p.id},qty:+document.querySelector('.qty').value})})">Add to cart</button><a href="/cart" aria-label="Cart">Cart</a></main>`));
      }
      if (u.pathname === '/cart/add' && req.method === 'POST') {
        hits.cartAdd++;
        if (requireSignIn) return send(401, 'sign in');
        const d = JSON.parse(await body()); const id = sid || Math.random().toString(16).slice(2);
        const c = carts.get(id) || []; c.push(d); carts.set(id, c);
        return send(200, 'ok', { 'set-cookie': `sid=${id}; Path=/` });
      }
      if (u.pathname === '/cart/qty' && req.method === 'POST') { const d = JSON.parse(await body()); if (cart && cart[d.i]) cart[d.i].qty = Math.max(1, cart[d.i].qty + d.d); return send(200, 'ok'); }
      if (u.pathname === '/cart/remove' && req.method === 'POST') { const d = JSON.parse(await body()); if (cart) cart.splice(d.i, 1); return send(200, 'ok'); }
      if (u.pathname === '/account/sign-in') return send(200, page('<main><h1>Sign in</h1><p>Enter your e-mail and we\'ll send you a 6-digit code. No password needed.</p><input type="email" name="email" autocomplete="email"><button type="submit">Send code</button><input type="hidden" name="cf-turnstile-response"></main>'));
      if (u.pathname === '/cart') {
        if (requireSignIn) return send(200, page('<main><h1>Your cart</h1><p>Sign in to see your cart</p><a href="/account/sign-in?next=/cart">Sign in</a></main>'));
        const total = (cart || []).reduce((s, i) => s + PRODUCTS.find((p) => p.id === i.id).price * i.qty, 0);
        const row = (i, k) => `<li class="cart-item"><a href="/p/${i.id}">${PRODUCTS.find((p) => p.id === i.id).name}</a> $${PRODUCTS.find((p) => p.id === i.id).price.toFixed(2)}
          <button aria-label="Decrease quantity" onclick="fetch('/cart/qty',{method:'POST',body:JSON.stringify({i:${k},d:-1})}).then(()=>location.reload())">-</button><input aria-label="Quantity" type="number" value="${i.qty}">
          <button aria-label="Increase quantity" onclick="fetch('/cart/qty',{method:'POST',body:JSON.stringify({i:${k},d:1})}).then(()=>location.reload())">+</button>
          <button aria-label="Remove item" onclick="fetch('/cart/remove',{method:'POST',body:JSON.stringify({i:${k}})}).then(()=>location.reload())">Remove</button></li>`;
        return send(200, page(`<main><h1>Your cart</h1><ul>${(cart || []).map(row).join('')}</ul><div class="cart-total">Subtotal: $${total.toFixed(2)}</div><div>Delivery: $5.00</div><div>Total: $${(total + 5).toFixed(2)}</div><a id="checkout" href="/checkout">Checkout</a></main>`));
      }
      if (u.pathname === '/checkout') return send(200, page(`<main><form method="post" action="/order" onsubmit="return true">
        <label for="email">Email *</label><input id="email" name="email" required autocomplete="email"><label for="name">Full name</label><input id="name" name="name" required autocomplete="name">
        <label for="address">Address</label><input id="address" name="address" required autocomplete="street-address"><label for="country">Country</label><select id="country" name="country"><option>India</option><option>USA</option></select>
        <fieldset><legend>Delivery method</legend><label><input type="radio" name="delivery" value="std" checked> Standard delivery</label><label><input type="radio" name="delivery" value="exp"> Express delivery</label></fieldset>
        <fieldset><legend>Payment</legend><label><input type="radio" name="pay" value="card"> Credit/Debit card</label><label><input type="radio" name="pay" value="cod"> Cash on delivery</label></fieldset>
        <input id="card" name="card" placeholder="Card number"><div id="summary"><h2>Order summary</h2><p>Total: $30.00</p></div><div role="alert" class="error"></div><button id="place" type="submit">Place order</button></form></main>`));
      if (u.pathname === '/order' && req.method === 'POST') {
        hits.placeOrder++;
        const p = new URLSearchParams(await body());
        if (emails.has(p.get('email'))) duplicates++;
        emails.add(p.get('email'));
        orders.push({ email: p.get('email'), card: p.get('card') });
        return send(200, page(`<h1 id="confirmation">Thank you, order #${orders.length}</h1>`));
      }
      send(404, 'nf');
    }, delayMs);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, orders, hits, cfPass: () => { cfPassed = true; }, get duplicates() { return duplicates; }, close: () => new Promise((c) => server.close(c)) })));
}

export const SHOP_CFG = {
  depth: 'order', categorySelector: 'a.cat', productLinkSelector: 'a.product', productDetailSelector: 'h1.name', variantSelector: 'select.variant', quantitySelector: 'input.qty',
  quantityMin: 1, quantityMax: 3, priceSelector: 'span.price', productsPerJourney: 2, addToCartSelector: '#add', cartPath: '/cart', cartItemSelector: '.cart-item', cartTotalSelector: '.cart-total',
  checkoutSelector: '#checkout', orderSummarySelector: '#summary', placeOrderSelector: '#place', orderConfirmationSelector: '#confirmation',
  shippingFields: [{ selector: '#email', value: '{email}' }, { selector: '#name', value: '{firstName} {lastName}' }, { selector: '#address', value: '{address}, {city} {zip}' }],
  paymentFields: [{ selector: '#card', value: '4242424242424242' }],
};
