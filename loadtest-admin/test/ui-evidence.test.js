// End-to-end UI test for the screenshot-evidence journey, driven in a real browser against the local TEST-HARNESS shop.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { startEvidenceShop } from './fixture-evidence-shop.js';

describe.skipIf(!browserInstalled())('evidence journey in the UI', () => {
  let shop, authShop, server, base, browser, page, orch;
  const login = async (pg) => { await pg.goto(base); await pg.fill('input[autocomplete=username]', 'admin'); await pg.fill('input[type=password]', 'pass-1234'); await pg.click('button:has-text("Sign in")'); await pg.waitForSelector('text=Test your website'); };
  beforeAll(async () => {
    shop = await startEvidenceShop({ delayMs: 80 }); authShop = await startEvidenceShop({ delayMs: 80, mode: 'signIn' });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', EVIDENCE_DIR: './data/test-evidence', RECORDINGS_DIR: './data/test-recordings' }));
    orch = made.orch; await new Promise((r) => { server = made.app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch(); page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  }, 60000);
  afterAll(async () => { await browser?.close(); await orch?.shutdown(); server?.close(); await shop?.close(); await authShop?.close(); });

  it('explains that sign-in accounts are needed when the cart rejects guests, and does not allow a misleading run', async () => {
    await login(page);
    await page.fill('input[type=url]', authShop.url); await page.check('label:has-text("screenshot evidence") input'); await page.check('label:has-text("explicit permission") input');
    await page.click('button:has-text("Start Load Testing")');
    await page.waitForSelector('text=Here is what was found', { timeout: 120000 });
    await page.waitForSelector('text=needs customers to sign in before the cart works');
    expect(await page.locator('button:has-text("Approve and run the test")').isDisabled()).toBe(true);
  }, 240000);

  it('runs the evidence journey from the UI and shows per-user screenshots, API details, verification and downloads', async () => {
    const errors = []; const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message));
    await login(p);
    await p.fill('input[type=url]', shop.url); await p.check('label:has-text("screenshot evidence") input'); await p.check('label:has-text("explicit permission") input');
    await p.click('button:has-text("Start Load Testing")');
    await p.waitForSelector('text=Here is what was found', { timeout: 120000 });
    await p.waitForSelector('text=Add to cart and remove, with screenshot evidence'); expect(await p.locator('text=will be tested').count()).toBeGreaterThan(0);
    await p.click('button:has-text("Approve and run the test")');
    await p.waitForSelector('text=Ready to start?'); await p.waitForSelector('text=All checks passed', { timeout: 30000 });
    expect(await p.locator('text=take screenshots as evidence').count()).toBe(1);
    await p.click('button:has-text("Start test")');
    await p.waitForSelector('text=Shopping Journey Evidence', { timeout: 240000 });

    // three independent user records with real, rendered screenshots
    const cards = p.locator('.evcard'); expect(await cards.count()).toBe(3);
    for (let i = 0; i < 3; i++) {
      const c = cards.nth(i); expect(await c.locator('h4').innerText()).toContain(`User u000${i + 1}`); expect(await c.locator('.badge').first().innerText()).toBe('PASS');
      expect(await c.locator('h4').innerText()).toContain('Copper Wire 2.5mm');
      const imgs = c.locator('.evshots img'); expect(await imgs.count()).toBeGreaterThanOrEqual(4);
      await p.waitForFunction((el) => [...el.querySelectorAll('.evshots img')].every((im) => im.complete && im.naturalWidth > 200), await c.elementHandle());     // images really loaded, not broken
      expect(await c.locator('.evshots img').first().getAttribute('src')).toContain(`/evidence/u000${i + 1}/`);                                                          // each user's own folder
      expect(await c.locator('td code').first().innerText()).toContain('/customer/v1/cart/lines'); expect(await c.locator('tbody tr').first().innerText()).toMatch(/PASS[\s\S]*POST[\s\S]*200/);
    }
    // full-size viewing
    await cards.nth(0).locator('.evshots img').nth(1).click(); await p.waitForSelector('.lightbox img');
    expect(await p.locator('.lightbox b').innerText()).toContain('Added to cart'); await p.keyboard.press('Escape'); expect(await p.locator('.lightbox').count()).toBe(0);
    // downloads and overall verdict
    expect(await p.locator('a:has-text("Download all evidence")').getAttribute('href')).toMatch(/\/evidence\.zip$/);
    expect(await p.locator('text=Passed').count()).toBeGreaterThan(0);
    await p.locator('#evidence').screenshot({ path: 'reports/ui/e2e-evidence.png' });
    expect(errors).toEqual([]);
    // the evidence zip is downloadable with the logged-in session
    const zip = await p.evaluate(async () => { const href = document.querySelector('a[href$="evidence.zip"]').getAttribute('href'); const r = await fetch(href); const b = await r.arrayBuffer(); return { status: r.status, type: r.headers.get('content-type'), size: b.byteLength }; });
    expect(zip.status).toBe(200); expect(zip.type).toBe('application/zip'); expect(zip.size).toBeGreaterThan(20000);
  }, 600000);
});
