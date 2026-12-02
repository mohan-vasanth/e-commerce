// Browser-observed HTTP request metrics, verified with REAL Chromium sessions on the local test-harness shop.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop, SHOP_CFG } from './fixture-shop.js';
import { HttpStats } from '../worker/http-stats.js';
import { summarizeHttp } from '../server/http-summary.js';
import { newHist, histAdd, histMerge, histPercentile, histStats } from '../lib/hist.js';

describe('latency histogram', () => {
  it('percentiles are within the ~15% bucket error and merge across workers', () => {
    const a = newHist(), b = newHist(), exact = [];
    for (let i = 1; i <= 1000; i++) { const v = 20 + i * 2; (i % 2 ? a : b); histAdd(i % 2 ? a : b, v); exact.push(v); }
    histMerge(a, b);
    const true95 = exact[Math.ceil(0.95 * exact.length) - 1];
    const p95 = histPercentile(a, 95);
    expect(a.n).toBe(1000); expect(p95).toBeGreaterThanOrEqual(true95); expect(p95).toBeLessThanOrEqual(true95 * 1.16);
    expect(histStats(a).avg).toBe(Math.round(exact.reduce((x, y) => x + y, 0) / 1000)); // average is exact
    expect(histStats(newHist()).p95).toBeNull();                                          // no data stays null, never 0
  });
});

describe('HTTP stats classification', () => {
  it('counts cancelled requests separately, never as errors, and separates third-party hosts', () => {
    const h = new HttpStats('https://shop.example.com');
    h.record({ url: 'https://shop.example.com/a', status: 200, ms: 100, section: 'Homepage' });
    h.record({ url: 'https://shop.example.com/b', status: 503, ms: 300, section: 'Homepage' });
    h.record({ url: 'https://shop.example.com/c.png', failed: true, aborted: true, ms: 0, section: 'Homepage' });   // navigated away mid-load
    h.record({ url: 'https://shop.example.com/d', failed: true, aborted: false, ms: 0, section: 'Homepage' });       // real connection failure
    h.record({ url: 'https://cdn.other.net/x.js', status: 200, ms: 50 });
    h.record({ url: 'data:image/png;base64,AAAA', status: 200, ms: 1 });
    const t = summarizeHttp({ w: h.snapshot() }, 10);
    expect(t.target.requests).toBe(3); expect(t.target.aborted).toBe(1); expect(t.target.errors).toBe(2); expect(t.target.errorRate).toBeCloseTo(66.7, 1);
    expect(t.thirdParty.requests).toBe(1); expect(t.sections[0].section).toBe('Homepage');
  });
});

describe.skipIf(!browserInstalled())('HTTP request metrics (real browsers)', () => {
  let shop, agent, orch; const H = { 'x-requested-with': 'loadtest-admin' };
  const wait = async (id) => { for (let i = 0; i < 150; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 100, brokenImage: true });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' }));
    orch = made.orch; agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); await shop?.close(); });

  it('reports requests, status codes, error rate, P50/P95/P99 and RPS separately from page navigations', async () => {
    const r = await agent.post('/api/loadtests').set(H).send({ journey: 'shopping', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.25, timeoutSeconds: 15, authorized: true, shop: { ...SHOP_CFG, depth: 'cart' } }).expect(202);
    const st = await wait(r.body.id);
    expect(st.status).toBe('completed');
    const h = st.http.target;
    expect(h.requests).toBeGreaterThan(st.navigations);          // many requests per page navigation: the two are different numbers
    expect(st.navigations).toBeGreaterThan(0);
    expect(h.status['2xx']).toBeGreaterThan(0); expect(h.status['4xx']).toBeGreaterThanOrEqual(3); // the deliberately broken image
    expect(h.errorRate).toBeGreaterThan(0); expect(h.errors).toBe(h.status['4xx'] + h.status['5xx'] + h.status.failed);
    expect(h.p50).toBeGreaterThan(0); expect(h.p95).toBeGreaterThanOrEqual(h.p50); expect(h.p99).toBeGreaterThanOrEqual(h.p95); expect(h.rps).toBeGreaterThan(0);
    expect(st.http.thirdParty.requests).toBe(0);
    expect(st.http.sections.map((s) => s.section)).toEqual(expect.arrayContaining(['Homepage', 'Product page', 'Cart']));
    expect(st.http.note).toMatch(/not server-side logs/i);
    expect(st.series.some((p) => p.rps > 0)).toBe(true);
    const rep = (await agent.get(`/api/loadtests/${r.body.id}/report?format=json`).expect(200)).body;
    expect(rep.httpMetrics.target.requests).toBe(h.requests); expect(rep.navigationMetrics.pageNavigations).toBe(st.navigations);
    expect(rep.sectionResults.find((s) => s.section === 'Cart').requests).toBeGreaterThan(0);
    expect(rep.recommendations.length).toBeGreaterThan(0);
    const html = (await agent.get(`/api/loadtests/${r.body.id}/report?format=html`).expect(200)).text;
    expect(html).toContain('Browser navigation metrics'); expect(html).toContain('HTTP request metrics'); expect(html).toContain('Results by website section');
  }, 150000);
});
