// Shopping-journey evidence, verified with REAL Chromium sessions against a local TEST-HARNESS shop modelled on the real site.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import request from 'supertest';
import { unzipSync } from 'fflate';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startEvidenceShop } from './fixture-evidence-shop.js';

describe.skipIf(!browserInstalled())('shopping journey evidence (real browsers)', () => {
  let agent, orch, made; const H = { 'x-requested-with': 'loadtest-admin' }; const shops = [];
  const wait = async (id) => { for (let i = 0; i < 240; i++) { const r = await agent.get(`/api/loadtests/${id}/status`); if (['completed', 'failed', 'stopped'].includes(r.body.status)) return r.body; await new Promise((x) => setTimeout(x, 1000)); } throw new Error('timeout'); };
  const go = async (mode) => {
    const shop = await startEvidenceShop({ delayMs: 40, mode }); shops.push(shop);
    const r = await agent.post('/api/loadtests').set(H).send({ journey: 'evidence', scenario: 'smoke', targetUrl: shop.url, users: 3, mode: 'headless', rampUpMinutes: 0.05, durationMinutes: 0.1, timeoutSeconds: 20, authorized: true, recording: 'off', evidence: { navLabel: 'Electrical' } }).expect(202);
    const st = await wait(r.body.id); const ev = (await agent.get(`/api/loadtests/${r.body.id}/evidence`)).body.users;
    return { shop, id: r.body.id, st, ev, step: (m, id) => m.steps.find((s) => s.id === id), shot: (m, name) => m.screenshots.find((x) => x.name === name) };
  };
  beforeAll(async () => {
    made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', EVIDENCE_DIR: './data/test-evidence' }));
    orch = made.orch; agent = request.agent(made.app); await agent.post('/api/auth/login').set(H).send({ username: 'admin', password: 'pass-1234' }).expect(200);
  }, 60000);
  afterAll(async () => { await orch?.shutdown(); for (const s of shops) await s.close(); });

  it('PASS: every user adds the first in-stock product, proves it is in THEIR cart, removes it, proves it is gone, with independent screenshots', async () => {
    const t = await go('');
    expect(t.st.status).toBe('completed'); expect(t.ev.length).toBe(3);
    const used = [...new Set(t.shop.log.adds.map((a) => a.sid))]; const carts = used.map((sid) => t.shop.carts.get(sid));   // the 3 carts that really received a product
    for (const m of t.ev) {
      expect(m.verdict, JSON.stringify(m.steps.map((s) => [s.id, s.status, s.error]))).toBe('PASS');
      expect(m.steps.map((s) => s.status)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
      expect(m.product.name).toBe('Copper Wire 2.5mm');                                   // first IN-STOCK product: the sold-out one is skipped
      expect(t.step(m, 'product').skippedOutOfStock.join()).toMatch(/sold out|out of stock/i);
      expect(t.step(m, 'child_category').childName).toBe('House Wires & Cables');         // first child category (a filter, like the real site)
      const add = t.step(m, 'add_to_cart'), rem = t.step(m, 'remove');
      expect(add.api).toMatchObject({ method: 'POST', status: 200 }); expect(add.api.url).toContain('/customer/v1/cart/lines'); expect(add.api.ms).toBeGreaterThan(0);
      expect(add.checks.map((c) => `${c.name}:${c.status}`)).toEqual(expect.arrayContaining(["Product visible in this user's cart:PASS", 'Quantity is 1:PASS', 'Correct product identifier in the request/response:PASS']));
      expect(rem.api).toMatchObject({ method: 'DELETE', status: 200 });
      expect(rem.checks.find((c) => /no longer in the cart/.test(c.name)).status).toBe('PASS');
      expect(m.cleanup.status).toBe('PASS');
      for (const n of ['homepage', 'navigation-electrical', 'parent-category', 'child-category', 'product-details', 'cart-after-add', 'cart-after-remove', 'final-cart']) {
        const sh = t.shot(m, n); expect(sh, `${m.sessionId} ${n}`).toBeTruthy();
        const b = fs.readFileSync(`./data/test-evidence/${t.id}/${m.sessionId}/${sh.file}`);
        expect(b.length).toBeGreaterThan(3000); expect(b.subarray(0, 2).toString('hex')).toBe('ffd8');      // a real JPEG, not a placeholder
      }
    }
    // isolation: three separate carts, three different backend line ids, every cart really emptied by the journey
    expect(carts.length).toBe(3); expect(carts.every((c) => c.length === 0)).toBe(true);
    expect(new Set(t.ev.map((m) => JSON.parse(t.step(m, 'add_to_cart').api.responseBody).lineId)).size).toBe(3);
    expect(new Set(t.shop.log.adds.map((a) => a.sid)).size).toBe(3);
    const files = t.ev.flatMap((m) => m.screenshots.map((s) => `${m.sessionId}/${s.file}`)); expect(new Set(files).size).toBe(files.length);
    expect(t.st.result, JSON.stringify(t.st.checks.filter((c) => c.status !== 'pass'))).toBe('PASS'); expect(t.st.evidence.counts.add.PASS).toBe(3); expect(t.st.evidence.counts.remove.PASS).toBe(3);

    // serving: auth, validation, per-user images
    const sh = t.shot(t.ev[0], 'cart-after-add');
    const img = await agent.get(`/api/loadtests/${t.id}/evidence/${t.ev[0].sessionId}/${sh.file}`).expect(200); expect(img.headers['content-type']).toBe('image/jpeg');
    await request(made.app).get(`/api/loadtests/${t.id}/evidence/${t.ev[0].sessionId}/${sh.file}`).expect(401);
    await agent.get(`/api/loadtests/${t.id}/evidence/u0002/99-nope.jpg`).expect(404);                   // a file that is not in the user's manifest is never served
    const own2 = await agent.get(`/api/loadtests/${t.id}/evidence/u0002/${t.shot(t.ev[1], 'cart-after-add').file}`).expect(200);
    expect(own2.body.length).toBeGreaterThan(3000);                                                      // user 2 has its own stored screenshot
    await agent.get(`/api/loadtests/${t.id}/evidence/u0001/..%2F..%2Fx.jpg`).expect(400);
    // report: JSON + HTML section + one zip organised by run and user
    const rep = (await agent.get(`/api/loadtests/${t.id}/report?format=json`)).body;
    expect(rep.evidence.length).toBe(3); expect(rep.evidence[0].screenshots[0].path).toMatch(/^evidence\/u0001\//);
    const html = (await agent.get(`/api/loadtests/${t.id}/report?format=html`)).text;
    expect(html).toContain('Shopping Journey Evidence'); expect(html).toContain('data:image/jpeg;base64'); expect(html).toContain('/customer/v1/cart/lines'); expect(html).toContain('HTTP 200'); expect(html).toContain('User u0003');
    const z = await agent.get(`/api/loadtests/${t.id}/evidence.zip`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(z.headers['content-type']).toBe('application/zip');
    const names = Object.keys(unzipSync(new Uint8Array(z.body)));
    expect(names).toEqual(expect.arrayContaining([`${t.id}/report.html`, `${t.id}/report.json`, `${t.id}/evidence/manifest.json`]));
    for (const u of ['u0001', 'u0002', 'u0003']) expect(names.filter((n) => n.includes(`/evidence/${u}/`)).length).toBeGreaterThanOrEqual(8);
  }, 300000);

  it('FAILED: backend says OK but the product is not in the cart -> Add FAILED, removal NOT attempted', async () => {
    const t = await go('brokenAdd');
    for (const m of t.ev) {
      const add = t.step(m, 'add_to_cart'); expect(add.api.status).toBe(200); expect(add.status).toBe('FAILED');
      expect(add.checks.find((c) => /visible in this user/.test(c.name))).toMatchObject({ status: 'FAILED' });
      expect(t.step(m, 'remove').status).toBe('SKIPPED'); expect(m.cleanup.status).toBe('SKIPPED'); expect(m.verdict).toBe('FAILED');
      expect(t.shot(m, 'cart-after-add')).toBeTruthy();                                           // the real (empty) cart is captured as proof
    }
    expect(t.shop.log.removes.length).toBe(0); expect(t.st.result).toBe('FAIL');
  }, 300000);

  it('FAILED: add rejected (HTTP 401) -> error state captured with API details, removal NOT attempted', async () => {
    const t = await go('signIn');
    for (const m of t.ev) {
      const add = t.step(m, 'add_to_cart'); expect(add.status).toBe('FAILED'); expect(add.api.status).toBe(401); expect(add.error).toMatch(/401/);
      expect(t.shot(m, 'error-add-to-cart')).toBeTruthy(); expect(t.step(m, 'remove').status).toBe('SKIPPED');
    }
    expect(t.shop.log.removes.length).toBe(0); expect(t.st.result).toBe('FAIL');
  }, 300000);

  it('FAILED cleanup: remove returns 500 -> cart state captured and "may remain in the test cart" reported', async () => {
    const t = await go('removeFails');
    for (const m of t.ev) {
      expect(t.step(m, 'add_to_cart').status).toBe('PASS'); const rem = t.step(m, 'remove');
      expect(rem.status).toBe('FAILED'); expect(rem.api.status).toBe(500); expect(m.cleanup.status).toBe('FAILED'); expect(m.cleanup.note).toMatch(/may remain/i);
      expect(t.shot(m, 'remove-failed-cart-state')).toBeTruthy();
    }
    const used = [...new Set(t.shop.log.adds.map((a) => a.sid))]; expect(used.length).toBe(3);
    expect(used.every((sid) => t.shop.carts.get(sid).length === 1)).toBe(true);                  // the product truly is still in each user's cart
    expect(t.st.result).toBe('FAIL');
  }, 300000);

  it('FAILED: remove API says 200 but the product is still in the cart', async () => {
    const t = await go('removeLies');
    for (const m of t.ev) { const rem = t.step(m, 'remove'); expect(rem.api.status).toBe(200); expect(rem.status).toBe('FAILED'); expect(rem.checks.find((c) => /no longer in the cart/.test(c.name))).toMatchObject({ status: 'FAILED', detail: expect.stringMatching(/STILL/) }); }
    expect(t.st.result).toBe('FAIL');
  }, 300000);

  it('UNVERIFIED (never PASS): the cart state cannot be read after removal -> run is INCONCLUSIVE', async () => {
    const t = await go('opaqueEmpty');
    for (const m of t.ev) { const rem = t.step(m, 'remove'); expect(rem.api.status).toBe(200); expect(rem.status).toBe('UNVERIFIED'); expect(m.verdict).toBe('UNVERIFIED'); }
    expect(t.st.counts.unverified).toBe(3); expect(t.st.counts.successful).toBe(0); expect(t.st.result, JSON.stringify(t.st.checks.filter((c) => c.status === 'fail'))).toBe('INCONCLUSIVE');
    expect(t.st.successPct).toBeNull();                                                          // nothing could be decided: no success rate is claimed
  }, 300000);
});
