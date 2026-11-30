import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import * as C from './config.js';

const PROFILE = __ENV.PROFILE || 'smoke';
const USERS_CSV = __ENV.USERS_CSV || '../data/users.csv';

export const options = {
  scenarios: { login: { ...C.PROFILES[PROFILE] } },
  thresholds: C.THRESHOLDS,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  tags: { profile: PROFILE },
};

// users.csv: username,password  (header row, then one unique test account per line)
const users = new SharedArray('users', () =>
  open(USERS_CSV).split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
    const [username, password] = l.split(',');
    return { username: username.trim(), password: password.trim() };
  }));

// Custom metrics (the admin tool reads these names from the k6 REST API / summary export)
const loginSuccess = new Rate('login_success_rate');
const loginAttempts = new Counter('login_attempts');
const loginOk = new Counter('login_success');
const loginFailAuth = new Counter('login_fail_auth');            // 401/403/invalid creds/lockout
const loginFailHttp = new Counter('login_fail_http');            // other 4xx/5xx incl. 429/502/503/504
const loginFailConn = new Counter('login_fail_connection');      // refused/reset/DNS/TLS
const loginFailFunc = new Counter('login_fail_functional');      // 2xx/3xx but no real authentication
const loginTimeouts = new Counter('login_timeouts');
const loginDuration = new Trend('login_duration', true);

let errorLogged = 0;

function classify(res) {
  if (res.error_code === 1050) return 'timeout';
  if (res.error_code >= 1000 && res.error_code < 1100) return 'connection';
  if (res.status === 0) return 'connection';
  if (res.status === 401 || res.status === 403) return 'auth';
  if (res.status >= 400) return 'http';
  return 'functional';
}

// Real authentication evidence: a non-empty token field in a JSON body, or a session cookie.
function extractToken(res) {
  try {
    const j = res.json();
    const t = j && j[C.AUTH_TOKEN_FIELD];
    if (typeof t === 'string' && t.length > 0) return t;
  } catch (e) { /* not JSON */ }
  return '';
}

export default function () {
  if (C.ITERATIONS > 0 && exec.vu.iterationInScenario >= C.ITERATIONS) { sleep(1); return; }
  const user = users[(exec.vu.idInTest - 1) % users.length];
  const reqOpts = { timeout: C.REQUEST_TIMEOUT, redirects: 5 };
  let csrf = '';

  if (C.CSRF_REGEX) {
    const page = http.get(`${C.BASE_URL}${C.LOGIN_PAGE_PATH}`, { ...reqOpts, tags: { name: 'login_page' } });
    const m = page.body && page.body.match(new RegExp(C.CSRF_REGEX));
    csrf = m ? m[1] : '';
  }

  const fields = { [C.USER_FIELD]: user.username, [C.PASS_FIELD]: user.password };
  if (csrf) fields[C.CSRF_FIELD] = csrf;
  const body = C.LOGIN_AS_JSON ? JSON.stringify(fields) : fields;
  const headers = C.LOGIN_AS_JSON ? { 'Content-Type': 'application/json' } : {};

  const res = http.post(`${C.BASE_URL}${C.LOGIN_PATH}`, body, { ...reqOpts, headers, tags: { name: 'login' } });
  loginAttempts.add(1);
  loginDuration.add(res.timings.duration);

  const token = extractToken(res);
  const hasSession = token !== '' || Object.keys(res.cookies || {}).length > 0;
  const markerOk = !C.SUCCESS_MARKER || new RegExp(C.SUCCESS_MARKER).test(res.body || '');
  const loginChecks = check(res, {
    'login status 2xx/3xx': (r) => r.status >= 200 && r.status < 400,
    'session/token established': () => hasSession,
    'success marker present': () => markerOk,
  });

  // A 2xx alone is NOT success: when configured, the session must open an authenticated page.
  let authOk = true;
  if (loginChecks && C.AUTH_CHECK_PATH) {
    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
    const acct = http.get(`${C.BASE_URL}${C.AUTH_CHECK_PATH}`, { ...reqOpts, headers: authHeaders, tags: { name: 'auth_check' } });
    authOk = check(acct, { 'authenticated endpoint 200': (r) => r.status === 200 });
  }

  const success = loginChecks && authOk;
  loginSuccess.add(success);
  if (success) {
    loginOk.add(1);
  } else {
    const kind = classify(res);
    if (kind === 'timeout') loginTimeouts.add(1);
    else if (kind === 'connection') loginFailConn.add(1);
    else if (kind === 'auth') loginFailAuth.add(1);
    else if (kind === 'http') loginFailHttp.add(1);
    else loginFailFunc.add(1);
    if (errorLogged++ < 20) { // sampled; never logs credentials or tokens
      console.error(`LOGIN_FAIL kind=${kind} status=${res.status} err=${res.error || ''} vu=${exec.vu.idInTest}`);
    }
  }
  sleep(C.THINK_TIME_SEC);
}
