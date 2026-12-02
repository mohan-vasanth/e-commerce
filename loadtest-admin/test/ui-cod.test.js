// COD journey driven through the real dashboard UI in a real browser, against the local TEST-HARNESS shop.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startCodShop } from './fixture-cod-shop.js';

describe.skipIf(!browserInstalled())('COD order & cancellation in the UI', () => {
  let shop, server, base, browser, orch;
  const login = async (pg) => { await pg.goto(base); await pg.fill('input[autocomplete=username]', 'admin'); await pg.fill('input[type=password]', 'pass-1234'); await pg.click('button:has-text("Sign in")'); await pg.waitForSelector('text=Test your website'); };
  beforeAll(async () => {
    shop = await startCodShop({ delayMs: 60, accounts: { 'u1@t.test': 'pw1' } });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', ORDER_ALLOWED_HOSTS: '127.0.0.1', DB_FILE: ':memory:', TEST_RESULTS_DIR: './data/test-results-ui', EVIDENCE_DIR: './data/test-evidence' }));
    orch = made.orch; await new Promise((r) => { server = made.app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch();
  }, 60000);
  afterAll(async () => { await browser?.close(); await orch?.shutdown(); server?.close(); await shop?.close(); });

  const openCod = async (p) => {
    await login(p); await p.fill('input[type=url]', shop.url);
    expect(await p.locator('label:has-text("COD Order") input').isDisabled()).toBe(true);          // Smoke (the default): COD is not offered, and says why
    expect(await p.locator('text=available only in Low load and Threshold tests').count()).toBe(1);
    await p.click('button:has-text("Low load test")');
    await p.check('label:has-text("COD Order") input'); await p.check('label:has-text("explicit permission") input');
  };

  it('validates the user count; without an approved account it runs a READ-ONLY readiness check and reports BLOCKED (nothing ordered)', async () => {
    const errors = []; const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message));
    await openCod(p);
    await p.waitForSelector('text=does not sign in the test browser'); expect(await p.locator('text=never copies cookies, passwords or sessions from your normal browser').count()).toBeGreaterThan(0);   // the normal-browser login is explained
    expect(await p.locator('text=No sign-in session selected').count()).toBeGreaterThan(0); expect(await p.locator('text=save-session.mjs').count()).toBeGreaterThan(0); expect(await p.locator('text=SIGNED_IN').count()).toBeGreaterThan(0);
    expect(await p.locator('button.opt.on:has-text("Low load test")').count()).toBe(1);               // the chosen COD mode stays selected (and is the scenario sent)
    await p.fill('input[type=number] >> nth=0', '6'); await p.waitForSelector('text=COD order testing uses 1 to 5 users');
    expect(await p.locator('button:has-text("Start Load Testing")').isDisabled()).toBe(true);
    await p.fill('input[type=number] >> nth=0', '1'); expect(await p.locator('button:has-text("Start Load Testing")').isDisabled()).toBe(false);
    await p.click('button:has-text("Start Load Testing")');
    await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
    await p.waitForSelector('text=readiness check only'); await p.waitForSelector('text=READ-ONLY readiness check');
    await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=Ready to start?'); await p.waitForSelector('text=All checks passed', { timeout: 30000 });
    expect(await p.locator('text=PLACE TEST ORDERS').count()).toBe(0); expect(await p.locator('text=only run a READ-ONLY readiness check').count()).toBe(1);
    await p.click('button:has-text("Start test")');
    await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 240000 });
    expect(await p.locator('.badge.BLOCKED').count()).toBeGreaterThan(0); expect(await p.locator('text=Readiness check only').count()).toBeGreaterThan(0);
    await p.waitForFunction(() => [...document.querySelectorAll('#cod-evidence .evshots img')].length >= 1 && [...document.querySelectorAll('#cod-evidence .evshots img')].every((im) => im.complete && im.naturalWidth > 200));
    expect(shop.log.logins).toEqual([]); expect(shop.log.adds).toEqual([]); expect(shop.log.orders).toEqual([]);   // no sign-in, no cart, no order
    // the results screen says what really happened, area by area, and never "No problems"
    const ro = p.locator('#cod-evidence .codoutcome').first(); const rt = await ro.innerText();
    expect(rt).toMatch(/BLOCKED/); expect(rt).toMatch(/no order was placed/i);
    for (const a of ['Product discovery', 'Product eligibility', 'Session authentication', 'Cart validation', 'COD order placement', 'Order cancellation']) expect(rt, a).toContain(a);
    expect(rt).toContain('NOT REACHED'); expect(await p.locator('#cod-evidence').innerText()).toContain('127.0.0.1');   // the approved host is shown
    expect(await p.locator('.card:has-text("What to do next")').innerText()).not.toContain('No problems were found'); expect(await p.locator('.card:has-text("What to do next")').innerText()).toMatch(/BLOCKED/);
    expect(errors).toEqual([]);
  }, 400000);

  it('full COD flow: approval + typed confirmation, live per-user progress, then real PNG evidence, order id, statuses and downloads', async () => {
    const errors = []; const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message));
    await openCod(p);
    await p.setInputFiles('input[type=file] >> nth=0', { name: 'accounts.csv', mimeType: 'text/csv', buffer: Buffer.from('email,password\nu1@t.test,pw1\n') });
    await p.waitForSelector('text=1 account(s) loaded for 1 user(s)');
    await p.click('button:has-text("Start Load Testing")');
    await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
    await p.waitForSelector('text=Tick the approval box');                                               // not approved yet: the run is refused in the UI
    expect(await p.locator('button:has-text("Approve and run the test")').isDisabled()).toBe(true);
    await p.click('button:has-text("Change settings")'); await p.check('label:has-text("approved staging environment") input'); await p.click('button:has-text("Start Load Testing")');
    await p.waitForSelector('text=Here is what was found', { timeout: 120000 }); await p.waitForSelector('text=Full COD test');
    await p.click('button:has-text("Approve and run the test")'); await p.waitForSelector('text=Ready to start?'); await p.waitForSelector('text=All checks passed', { timeout: 30000 });
    expect(await p.locator('text=place REAL TEST ORDERS with Cash on Delivery').count()).toBe(1);
    expect(await p.locator('button:has-text("Start test")').isDisabled()).toBe(true);                    // typed confirmation required
    await p.fill('label:has-text("PLACE TEST ORDERS") input', 'PLACE TEST ORDERS'); expect(await p.locator('button:has-text("Start test")').isDisabled()).toBe(false);
    await p.click('button:has-text("Start test")');

    // live per-user progress
    await p.waitForSelector('text=COD order & cancellation: live progress per user', { timeout: 120000 });
    await p.waitForFunction(() => { const t = document.querySelector('table.codlive'); return t && /PASS/.test(t.innerText) && /Copper Cable 90m/.test(t.innerText); }, null, { timeout: 120000 });
    await p.screenshot({ path: 'reports/ui/e2e-cod-live.png' });

    // results
    await p.waitForSelector('text=COD Order & Cancellation Evidence', { timeout: 240000 });
    const card = p.locator('#cod-evidence .evcard').first();
    expect(await card.locator('h4').innerText()).toContain('Copper Cable 90m'); expect(await card.locator('.badge').first().innerText()).toBe('PASS');
    const text = await card.innerText(); expect(text).toMatch(/ORD-\d+/); expect(text).toContain('9999'); expect(text).toContain('prd_9999'); expect(text).toContain('COD'); expect(text).toMatch(/Cancelled/);
    await p.waitForFunction(() => { const card = document.querySelector('#cod-evidence .evcard'); const im = card ? [...card.querySelectorAll('.evshots img')] : []; return im.length >= 6 && im.every((x) => x.complete && x.naturalWidth > 200); });
    for (const f of ['product-details.png', 'cart-added.png', 'cod-checkout.png', 'order-placed.png', 'my-orders.png', 'order-cancelled.png']) expect(await card.locator(`.evshots img[src$="/${f}"]`).count(), f).toBe(1);
    await card.locator('.evshots img').nth(3).click(); await p.waitForSelector('.lightbox img');
    const cap = await p.locator('.lightbox').innerText(); expect(cap).toContain('COD order placed'); expect(cap).toMatch(/order ORD-\d+/); expect(cap).toContain('product prd_9999'); expect(cap).toContain('user u0001');
    await p.keyboard.press('Escape');
    expect(await p.locator('a:has-text("Download all evidence")').first().getAttribute('href')).toMatch(/evidence\.zip$/);
    expect(await p.locator('text=Passed').count()).toBeGreaterThan(0);
    const po = await card.locator('.codoutcome').innerText(); expect(po).toMatch(/PASS/); expect(po).toContain('All required checks completed successfully'); expect(po).not.toMatch(/BLOCKED|FAIL|NOT REACHED|NOT VERIFIED/);   // all six areas verified
    expect(text).toMatch(/Cart total at checkout\s*₹9999/); expect(text).toMatch(/Yes, eligible/); expect(text).toMatch(/Order ID\s*ORD-\d+/);
    await p.locator('#cod-evidence').screenshot({ path: 'reports/ui/e2e-cod-evidence.png' });
    expect(shop.log.orders).toHaveLength(1); expect(shop.log.cancels).toHaveLength(1); expect(shop.log.nonCod).toBe(0);
    expect(errors).toEqual([]);
  }, 600000);
});
