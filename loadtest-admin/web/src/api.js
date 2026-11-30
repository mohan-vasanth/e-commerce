export async function call(method, url, body) {
  const r = await fetch(url, {
    method, credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'loadtest-admin' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || `HTTP ${r.status}`); e.status = r.status; e.issues = data.issues; throw e; }
  return data;
}
export const api = {
  login: (u, p) => call('POST', '/api/auth/login', { username: u, password: p }),
  logout: () => call('POST', '/api/auth/logout'),
  me: () => call('GET', '/api/auth/me'),
  defaults: () => call('GET', '/api/defaults'),
  preflight: (b) => call('POST', '/api/loadtests/preflight', b),
  start: (b) => call('POST', '/api/loadtests', b),
  stop: (id) => call('POST', `/api/loadtests/${id}/stop`),
  active: () => call('GET', '/api/loadtests/active'),
  status: (id) => call('GET', `/api/loadtests/${id}/status`),
  history: () => call('GET', '/api/loadtests'),
};
