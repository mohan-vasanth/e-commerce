// Aggregates REAL events emitted by browser workers. No values are invented: empty stats are null.
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
const stats = (a) => ({ n: a.length, avg: avg(a), p90: pct(a, 90), p95: pct(a, 95), p99: pct(a, 99), max: a.length ? Math.max(...a) : null });

const MAX_ERRORS = 500;
const MAX_SERIES = 3000;

export class Aggregator {
  constructor(mode = 'login') {
    this.mode = mode; // 'login' or 'shopping'
    this.journeysOk = 0; this.journeysFailed = 0; this.ordersPlaced = 0; this.usersReported = new Set(); this.steps = {};
    this.started = new Set(); this.closed = new Set(); this.loggedIn = new Set(); this.failedLogin = new Set();
    this.pageLoad = []; this.loginResp = []; this.loginTotal = [];
    this.cat = { auth_failure: 0, navigation_failure: 0, timeout: 0, browser_crash: 0, unresponsive: 0, other: 0, worker_lost: 0, functional_failure: 0, bot_protection: 0, cart_total_mismatch: 0 };
    this.postLogin = 0; // failures that happened after a successful login (crash/freeze while holding session)
    this.errors = []; this.errorGroups = new Map();
    this.series = []; this.lastSample = { pl: 0, lt: 0 };
    this.browserDisconnects = 0; this.skipped = new Set(); this.pageLoadWarm = []; this.navSeen = {};
  }

  ingest(e) {
    const id = e.sessionId;
    switch (e.type) {
      case 'started': this.started.add(id); break;
      case 'skipped': this.skipped.add(id); break;
      case 'step': {
        const st = (this.steps[e.step] ||= { ms: [], ok: 0, fail: 0 });
        if (e.ok) { st.ok++; st.ms.push(e.ms); if (e.nav) { this.pageLoad.push(e.ms); const k = (this.navSeen[id] = (this.navSeen[id] || 0) + 1); if (k > 1) this.pageLoadWarm.push(e.ms); } } else st.fail++; // warm = excludes each user's first (cold-start) page load
        break;
      }
      case 'journey_ok':
        this.journeysOk++; this.usersReported.add(id); this.loginTotal.push(e.journeyMs); if (e.ordered) this.ordersPlaced++;
        break;
      case 'journey_failed': this.ingest({ ...e, type: 'failed' }); break;
      case 'page_loaded': if (e.pageLoadMs != null) this.pageLoad.push(e.pageLoadMs); break;
      case 'login_ok':
        this.loggedIn.add(id);
        if (e.loginResponseMs != null) this.loginResp.push(e.loginResponseMs);
        if (e.loginTotalMs != null) this.loginTotal.push(e.loginTotalMs);
        break;
      case 'failed': {
        const cat = this.cat[e.category] !== undefined ? e.category : 'other';
        this.cat[cat]++;
        if (this.mode === 'shopping') { this.journeysFailed++; this.usersReported.add(id); }
        else if (this.loggedIn.has(id)) this.postLogin++; else this.failedLogin.add(id);
        const key = `${cat}|${e.step}|${e.message}`;
        this.errorGroups.set(key, { category: cat, step: e.step, message: e.message, count: (this.errorGroups.get(key)?.count || 0) + 1 });
        if (this.errors.length < MAX_ERRORS) this.errors.push({ t: e.t, sessionId: id, category: cat, step: e.step, message: e.message });
        break;
      }
      case 'browser_disconnected': this.browserDisconnects++; break;
      case 'worker_error': this.cat.other++; this.errors.length < MAX_ERRORS && this.errors.push({ t: e.t, category: 'other', step: 'worker', message: e.message }); break;
      case 'closed': this.closed.add(id); break;
      default: break;
    }
  }

  get active() { let n = 0; for (const s of this.started) if (!this.closed.has(s)) n++; return n; }

  snapshot() {
    const shop = this.mode === 'shopping';
    const successful = shop ? this.journeysOk : this.loggedIn.size, failed = shop ? this.journeysFailed : this.failedLogin.size;
    const attempts = successful + failed;
    return {
      counts: {
        started: this.started.size, active: this.active, successful, failed, attempts, usersReported: shop ? this.usersReported.size : attempts,
        crashes: this.cat.browser_crash + this.browserDisconnects, timeouts: this.cat.timeout, navFailures: this.cat.navigation_failure,
        functional: this.cat.functional_failure + this.cat.cart_total_mismatch, botProtection: this.cat.bot_protection, authFailures: this.cat.auth_failure, unresponsive: this.cat.unresponsive, other: this.cat.other, workerLost: this.cat.worker_lost, postLoginFailures: this.postLogin,
      },
      successPct: attempts ? Math.round((successful / attempts) * 1000) / 10 : null,
      pageLoad: stats(this.pageLoad), loginResponse: stats(this.loginResp), login: stats(this.loginTotal),
      steps: Object.fromEntries(Object.entries(this.steps).map(([k, v]) => [k, { ...stats(v.ms), ok: v.ok, fail: v.fail, successPct: v.ok + v.fail ? Math.round((v.ok / (v.ok + v.fail)) * 1000) / 10 : null }])),
      funnel: shop ? { productSelections: this.steps.product?.ok || 0, addToCart: this.steps.add_to_cart?.ok || 0, checkouts: this.steps.checkout?.ok || 0, orders: this.steps.order?.ok || 0 } : null,
      errorSummary: [...this.errorGroups.values()].sort((a, b) => b.count - a.count).slice(0, 25),
      errors: this.errors.slice(-50),
    };
  }

  /** Called every sampling tick; interval averages come from real values added since the last sample. */
  sample(t, resources = {}) {
    const plNew = this.pageLoad.slice(this.lastSample.pl), ltNew = this.loginTotal.slice(this.lastSample.lt);
    this.lastSample = { pl: this.pageLoad.length, lt: this.loginTotal.length };
    const point = {
      t, active: this.active, successful: this.mode === 'shopping' ? this.journeysOk : this.loggedIn.size, failed: this.mode === 'shopping' ? this.journeysFailed : this.failedLogin.size,
      avgPageLoadMs: avg(plNew), avgLoginMs: avg(ltNew), cpuPct: resources.cpuPct ?? null, memPct: resources.memPct ?? null, rps: resources.rps ?? null,
    };
    if (this.series.length < MAX_SERIES) this.series.push(point);
    return point;
  }
}
