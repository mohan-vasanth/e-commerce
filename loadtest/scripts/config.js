// Central, env-driven configuration. Override with: k6 run -e BASE_URL=https://staging.example.com ...
export const BASE_URL = __ENV.BASE_URL || 'https://staging.example.com';
export const LOGIN_PAGE_PATH = __ENV.LOGIN_PAGE_PATH || '/login';          // GET (optional, for CSRF)
export const LOGIN_PATH = __ENV.LOGIN_PATH || '/api/login';                // POST
export const AUTH_CHECK_PATH = __ENV.AUTH_CHECK_PATH || '/account';        // GET after login ('' to skip)
export const USER_FIELD = __ENV.USER_FIELD || 'username';
export const PASS_FIELD = __ENV.PASS_FIELD || 'password';
export const LOGIN_AS_JSON = (__ENV.LOGIN_AS_JSON || 'true') === 'true';   // false => form-encoded
export const CSRF_REGEX = __ENV.CSRF_REGEX || '';                          // e.g. name="csrf" value="([^"]+)"
export const CSRF_FIELD = __ENV.CSRF_FIELD || 'csrf';
export const SUCCESS_MARKER = __ENV.SUCCESS_MARKER || '';                  // text/regex expected in a successful login body
export const REQUEST_TIMEOUT = __ENV.REQUEST_TIMEOUT || '30s';
export const THINK_TIME_SEC = Number(__ENV.THINK_TIME_SEC || 1);

const r = (s) => ({ duration: s });

// Load profiles. Pick with: -e PROFILE=smoke|load|spike|stress|soak
export const PROFILES = {
  smoke: {
    executor: 'constant-vus', vus: 3, duration: '1m',
  },
  load: {
    executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s',
    stages: [
      { ...r('2m'), target: 100 }, { ...r('2m'), target: 250 },
      { ...r('2m'), target: 500 }, { ...r('2m'), target: 750 },
      { ...r('2m'), target: 1000 }, { ...r('10m'), target: 1000 }, // hold target load
      { ...r('2m'), target: 0 },
    ],
  },
  spike: {
    executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s',
    stages: [
      { ...r('20s'), target: 1000 }, { ...r('3m'), target: 1000 }, { ...r('30s'), target: 0 },
    ],
  },
  stress: {
    executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '1m',
    stages: [
      { ...r('3m'), target: 1000 }, { ...r('3m'), target: 1250 },
      { ...r('3m'), target: 1500 }, { ...r('3m'), target: 2000 },
      { ...r('3m'), target: 0 },
    ],
  },
  soak: {
    executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '1m',
    stages: [
      { ...r('5m'), target: 400 }, { ...r('45m'), target: 400 }, { ...r('3m'), target: 0 },
    ],
  },
};

// Admin-tool profile: fully env-driven (VUS, RAMP_UP_SEC, DURATION_SEC, ITERATIONS).
// ITERATIONS > 0 caps iterations per VU (VU idles after reaching the cap); 0 = unlimited.
export const AUTH_TOKEN_FIELD = __ENV.AUTH_TOKEN_FIELD || 'token';          // JSON field holding the session token (cookie also accepted)
export const ITERATIONS = Number(__ENV.ITERATIONS || 0);
PROFILES.custom = {
  executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s',
  stages: [
    { duration: `${Number(__ENV.RAMP_UP_SEC || 60)}s`, target: Number(__ENV.VUS || 10) },
    { duration: `${Number(__ENV.DURATION_SEC || 60)}s`, target: Number(__ENV.VUS || 10) },
    { duration: '30s', target: 0 },
  ],
};

// Pass/fail criteria (adjust with stakeholders).
export const THRESHOLDS = {
  login_success_rate: [{ threshold: 'rate>=0.99', abortOnFail: false }],
  http_req_failed: ['rate<0.01'],
  'http_req_duration{name:login}': ['p(95)<2000', 'p(99)<4000', 'max<10000'],
  login_timeouts: ['count==0'],
};
