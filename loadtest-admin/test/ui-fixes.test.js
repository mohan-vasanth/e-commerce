// Real-browser regression test for the Quick Test and Advanced setup fixes (local TEST-HARNESS shop only; no real website, no orders).
//   A. unticking COD returns to a clean browse-only test with a valid user count; Smoke shows exactly 3
//   B. the browse-only test sent to the server is browse depth with no COD/cart parts
//   C. a finished analysis is kept: Quick "Change settings" -> Start reuses it; Advanced keeps it across steps; "Use these settings" is visible
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startFixtureShop } from './fixture-shop.js';

describe.skipIf(!browserInstalled())('Quick Test and Advanced setup fixes (real browser)', () => {
  let shop, server, base, browser, page, orch; const posts = [];
  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 50 });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:' }));
    orch = made.orch; await new Promise((r) => { server = made.app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch(); page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.on('request', (q) => { if (q.method() === 'POST') posts.push({ path: new URL(q.url()).pathname, body: q.postData() }); });
  }, 60000);
  afterAll(async () => { await browser?.close(); await orch?.shutdown(); server?.close(); await shop?.close(); });

  it('A + B + C on the Quick Test screen', async () => {
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[type=password]', 'pass-1234'); await page.click('button:has-text("Sign in")');
    await page.waitForSelector('text=Test your website');
    await page.fill('input[type=url]', shop.url);
    const users = page.locator('input[type=number] >> nth=0'), cod = page.locator('label:has-text("COD Order") input');

    // A: Low -> tick COD (1 user) -> untick: back to Low with a valid Low count, no COD leftovers
    await page.click('button:has-text("Low load test")'); expect(await users.inputValue()).toBe('10');
    await cod.check(); await page.waitForSelector('text=Number of users (1 to 5'); expect(await users.inputValue()).toBe('1');
    await cod.uncheck(); await page.waitForSelector('text=What kind of test?');
    expect(await page.locator('button.opt.on:has-text("Low load test")').count()).toBe(1);
    expect(await users.inputValue()).toBe('10'); expect(await page.locator('text=Low testing needs 10 to 100 users').count()).toBe(0);
    expect(await page.locator('text=Saved sign-in sessions on this computer').count()).toBe(0);
    await page.click('button:has-text("Smoke test")'); expect(await users.inputValue()).toBe('3'); expect(await users.isDisabled()).toBe(false);

    // C: analyze once, go back, Start again -> the kept analysis is reused (no second discovery)
    await page.check('label:has-text("explicit permission") input');
    await page.click('button:has-text("Start Load Testing")');
    await page.waitForSelector('text=Here is what was found', { timeout: 120000 });
    const discoveries = () => posts.filter((p) => p.path === '/api/discovery').length;
    expect(discoveries()).toBe(1);
    await page.click('button:has-text("Change settings")'); await page.waitForSelector('text=Your earlier analysis of this website is kept');
    await page.click('button:has-text("Start Load Testing")'); await page.waitForSelector('text=Here is what was found');
    expect(discoveries()).toBe(1);                                                                 // reused, not re-run
    // B: browse-only review shows no sign-in / cart warnings, and the test sent is browse depth with no COD parts
    expect(await page.locator('text=Cloudflare bot check').count()).toBe(0);
    await page.click('button:has-text("Approve and run the test")'); await page.waitForSelector('text=Ready to start?');
    const pf = posts.filter((p) => p.path === '/api/loadtests/preflight').pop(); const body = JSON.parse(pf.body);
    expect(body.journey).toBe('shopping'); expect(body.shop.depth).toBe('browse'); expect(body.cod).toBeUndefined(); expect(body.accounts).toBeUndefined(); expect(body.users).toBe(3);
    await page.waitForSelector('text=All checks passed', { timeout: 30000 });
    await page.click('.dialog button:has-text("Cancel")');                                         // nothing is started

    // COD only in Low / Threshold: switching to another mode turns it off (with the reason); the chosen mode is the scenario sent
    await page.click('button:has-text("Change settings")');
    expect(await cod.isDisabled()).toBe(true); await page.waitForSelector('text=available only in Low load and Threshold tests');   // Smoke: not offered
    await page.click('button:has-text("Threshold test")'); expect(await cod.isDisabled()).toBe(false);
    await cod.check(); await page.click('button:has-text("Low load test")'); expect(await cod.isChecked()).toBe(true);   // Low <-> Threshold keeps COD
    await page.click('button:has-text("Smoke test")');
    expect(await cod.isChecked()).toBe(false); expect(await cod.isDisabled()).toBe(true); await page.waitForSelector('text=COD Order & Cancellation Testing was turned off');
    expect(await users.inputValue()).toBe('3');
    await page.click('button:has-text("Threshold test")'); await cod.check();
    await page.click('button:has-text("Start Load Testing")'); await page.waitForSelector('text=Here is what was found');
    await page.click('button:has-text("Approve and run the test")'); await page.waitForSelector('text=Ready to start?');
    const pf2 = JSON.parse(posts.filter((p) => p.path === '/api/loadtests/preflight').pop().body);
    expect(pf2.journey).toBe('cod'); expect(pf2.scenario).toBe('threshold'); expect(pf2.users).toBe(1);   // not overwritten with "custom"
    await page.click('.dialog button:has-text("Cancel")');                                         // nothing is started (no account: it would only be a read-only check anyway)
    // a different website address is a reason to analyze again
    await page.click('button:has-text("Change settings")'); await page.fill('input[type=url]', shop.url.replace('127.0.0.1', 'localhost'));
    expect(await page.locator('text=Your earlier analysis of this website is kept').count()).toBe(0);
    expect(errors).toEqual([]);
  }, 240000);

  it('C on the Advanced setup: the analysis survives going back and forward; "Use these settings" is visible without scrolling', async () => {
    await page.goto(base); await page.waitForSelector('text=Test your website');
    await page.click('button:has-text("Advanced setup")');
    await page.locator('input[type=url]:visible').fill(shop.url);
    await page.locator('label:has-text("explicit permission"):visible input').check();
    await page.click('button:has-text("Next: Analyze website")');
    await page.click('button:has-text("Analyze my website")');
    const bar = page.locator('.use-bar button:has-text("Use these settings")');
    await bar.waitFor({ timeout: 120000 });
    const box = await bar.boundingBox(); expect(box && box.y).toBeLessThan(900);                    // visible without scrolling to the bottom
    await bar.click(); await page.waitForSelector('.use-bar >> text=Settings saved and applied');
    await page.click('button:has-text("Next: Test setup")'); await page.waitForSelector('text=Test setup');
    await page.click('.stp:has-text("Website")'); await page.click('.stp:has-text("Analyze")');
    expect(await page.locator('.use-bar >> text=Settings saved and applied').isVisible()).toBe(true);   // kept, not reset
    expect(await page.locator('button:has-text("Analyze again")').count()).toBe(1);
    expect(posts.filter((p) => p.path === '/api/discovery').length).toBe(2);                         // one Quick + one Advanced; going back did not re-run it
  }, 240000);

  it('a failed analysis (unreachable website) never offers to "use" the empty result', async () => {
    const dead = await new Promise((r) => { const n = http.createServer(); n.listen(0, '127.0.0.1', () => { const port = n.address().port; n.close(() => r(port)); }); });   // a port nothing listens on
    await page.goto(base); await page.waitForSelector('text=Test your website'); await page.click('button:has-text("Advanced setup")');
    await page.locator('input[type=url]:visible').fill(`http://127.0.0.1:${dead}`); await page.locator('label:has-text("explicit permission"):visible input').check();
    await page.click('button:has-text("Next: Analyze website")'); await page.click('button:has-text("Analyze my website")');
    await page.waitForSelector('text=Nothing could be analyzed', { timeout: 120000 });
    expect(await page.locator('.use-bar button:has-text("Use these settings")').count()).toBe(0);
    expect(await page.locator('button:has-text("Use these settings")').isDisabled()).toBe(true);
  }, 240000);
});
