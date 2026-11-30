// TEST HARNESS ONLY: a tiny local login site used to exercise the real Playwright workers in automated tests.
// It is not a stand-in for the target e-commerce site and results against it are never reported as load-test results.
import http from 'node:http';

export function startFixtureSite({ users = {}, delayMs = 0 } = {}) {
  const sessions = new Set();
  const server = http.createServer((req, res) => {
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html', ...headers }); res.end(body); };
    const cookie = (req.headers.cookie || '').match(/sid=(\w+)/)?.[1];
    if (req.url === '/' ) return send(200, '<html><body><h1>Shop</h1><a href="/login">Log in</a></body></html>');
    if (req.url === '/login' && req.method === 'GET')
      return send(200, `<html><body><form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button type="submit">Log in</button></form></body></html>`);
    if (req.url === '/login' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => setTimeout(() => {
        const p = new URLSearchParams(b);
        if (users[p.get('email')] && users[p.get('email')] === p.get('password')) {
          const sid = Math.random().toString(16).slice(2); sessions.add(sid);
          return send(200, '<html><body><h1>Welcome</h1><a href="/logout">Log out</a></body></html>', { 'set-cookie': `sid=${sid}; Path=/` });
        }
        send(200, '<html><body><div class="error">Invalid email or password</div><form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button type="submit">Log in</button></form></body></html>');
      }, delayMs));
      return;
    }
    if (req.url === '/otp' && req.method === 'GET')
      return send(200, `<html><body><main><h1>Sign in</h1><input name="email" type="email"><button id="send" onclick="fetch('/otp/send',{method:'POST'}).then(()=>{document.getElementById('step2').style.display='block'})">Send code</button>
        <div id="step2" style="display:none"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button id="verify" onclick="fetch('/otp/verify',{method:'POST',body:JSON.stringify({email:document.querySelector('[name=email]').value,code:document.querySelector('[name=code]').value})}).then(r=>r.ok?location='/account':(document.body.insertAdjacentHTML('beforeend','<div class=error>Invalid code</div>')))">Verify</button></div></main></body></html>`);
    if (req.url === '/otp/send' && req.method === 'POST') return send(200, 'sent');
    if (req.url === '/otp/verify' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const d = JSON.parse(b || '{}');
        if (users[d.email] && users[d.email] === d.code) { const sid = Math.random().toString(16).slice(2); sessions.add(sid); return send(200, 'ok', { 'set-cookie': `sid=${sid}; Path=/` }); }
        send(401, 'bad');
      }); return;
    }
    if (req.url === '/account') return sessions.has(cookie) ? send(200, '<html><body><a href="/logout">Log out</a>Account</body></html>') : send(302, '', { location: '/login' });
    send(404, 'not found');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((c) => server.close(c)) })));
}
