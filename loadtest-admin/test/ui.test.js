// End-to-end test of the simplified UI, driven in a real browser (real CSP, real Chromium sessions, real live video, real reports).
// The target is a local TEST-HARNESS shop: this validates the tool, not any real website.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { browserInstalled } from '../worker/capacity.js';
import { findFfmpeg } from '../worker/live.js';
import { startFixtureShop } from './fixture-shop.js';
import { modeError, urlError } from '../web/src/Quick.jsx';

describe('input validation helpers', () => {
  it('validates each mode user count', () => {
    expect(modeError('smoke', 3)).toBeNull(); for (const n of [1, 4, 10]) expect(modeError('smoke', n)).toMatch(/exactly 3/);
    expect(modeError('low', 10)).toBeNull(); expect(modeError('low', 100)).toBeNull(); for (const n of [9, 101, 3]) expect(modeError('low', n)).toMatch(/10 to 100/);
    expect(modeError('threshold', 10)).toBeNull(); expect(modeError('threshold', 1000)).toBeNull(); for (const n of [9, 1001]) expect(modeError('threshold', n)).toMatch(/10 to 1,000/);
    expect(modeError('smoke', NaN)).toMatch(/whole number/); expect(modeError('penetration', 3)).toMatch(/Choose/);
  });
  it('validates website addresses', () => {
    expect(urlError('https://staging.example.com')).toBeNull(); expect(urlError('http://localhost:3000')).toBeNull();
    for (const bad of ['', 'staging.example.com', 'ftp://x.com', 'javascript:alert(1)', 'https://nodot']) expect(urlError(bad), bad).toBeTruthy();
  });
});

describe.skipIf(!browserInstalled() || !findFfmpeg())('simplified UI end to end', () => {
  let shop, server, base, browser, page, orch;
  beforeAll(async () => {
    shop = await startFixtureShop({ delayMs: 1200 });
    const made = createApp(loadConfig({ JWT_SECRET: 'j'.repeat(24), ADMIN_USER: 'admin', ADMIN_PASSWORD: 'pass-1234', ALLOWED_TARGET_HOSTS: '127.0.0.1', DB_FILE: ':memory:', RECORDINGS_DIR: './data/test-recordings' }));
    orch = made.orch; await new Promise((r) => { server = made.app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch(); page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  }, 60000);
  afterAll(async () => { await browser?.close(); await orch?.shutdown(); server?.close(); await shop?.close(); });

  it('sign in, validate inputs in the browser, run the whole flow, watch live video, read results, play a recording', async () => {
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[type=password]', 'pass-1234'); await page.click('button:has-text("Sign in")');
    await page.waitForSelector('text=Test your website');

    // --- form validation ---
    const start = page.locator('button:has-text("Start Load Testing")');
    expect(await start.isDisabled()).toBe(true);
    await page.fill('input[type=url]', 'not a url'); await page.waitForSelector('text=Enter the full address');
    await page.fill('input[type=url]', 'https://evil.example.org'); await page.waitForSelector('text=not on the approved list');
    await page.fill('input[type=url]', shop.url);
    expect(await page.locator('button:has-text("Security test")').isDisabled()).toBe(true);        // penetration: coming soon
    await page.click('button:has-text("Low load test")'); await page.fill('input[type=number] >> nth=0', '5'); await page.waitForSelector('text=Low testing needs 10 to 100 users');
    await page.click('button:has-text("Threshold test")'); await page.fill('input[type=number] >> nth=0', '5'); await page.waitForSelector('text=Threshold testing needs a maximum of 10 to 1,000');
    await page.click('button:has-text("Smoke test")');
    expect(await page.locator('input[type=number] >> nth=0').isDisabled()).toBe(false);            // Smoke: a normal field that can be set to exactly 3 (no longer stuck disabled)
    expect(await page.locator('input[type=number] >> nth=0').inputValue()).toBe('3');
    await page.fill('input[type=number] >> nth=0', '4'); await page.waitForSelector('text=Smoke testing uses exactly 3 users');
    await page.fill('input[type=number] >> nth=0', '3'); expect(await page.locator('text=Smoke testing uses exactly 3 users').count()).toBe(0);   // switching modes never leaves a stale value
    expect(await start.isDisabled()).toBe(true);                                                    // permission box not ticked yet
    await page.check('label:has-text("explicit permission") input'); expect(await start.isDisabled()).toBe(false);

    // --- automatic analysis -> review -> approval ---
    await start.click();
    await page.waitForSelector('text=Looking around your website');
    await page.waitForSelector('text=Here is what was found', { timeout: 120000 });
    expect(await page.locator('text=Browse products').count()).toBeGreaterThan(0);
    expect(await page.locator('text=will be tested').count()).toBe(1);
    expect(await page.locator('text=Not checked yet').count()).toBeGreaterThan(0);                  // cart journey: honest "unknown", not claimed
    await page.click('button:has-text("Approve and run the test")');
    await page.waitForSelector('text=Ready to start?'); await page.waitForSelector('text=All checks passed', { timeout: 30000 });
    await page.click('button:has-text("Start test")');

    // --- live monitoring ---
    await page.waitForSelector('text=Test running'); await page.waitForSelector('text=Individual browsers');
    await page.waitForSelector('button:has-text("Watch")', { timeout: 60000 });
    await page.locator('button:has-text("Watch")').first().click();
    await page.waitForSelector('.vidcard');
    const ev = async () => page.evaluate(() => { const v = document.querySelector('.vid'); return v ? { w: v.videoWidth, f: v.getVideoPlaybackQuality().totalVideoFrames, t: v.currentTime } : null; });
    let a = null; for (let i = 0; i < 30 && !(a && a.w > 0); i++) { await page.waitForTimeout(500); a = await ev(); }
    expect(a && a.w).toBe(640);                                                                      // real video decoded under the real CSP
    // frames must keep arriving: look for an advance between consecutive samples (the player reconnects when the user's page changes, which resets counters)
    let advanced = false, prev = a; for (let i = 0; i < 14 && !advanced; i++) { await page.waitForTimeout(700); const n = await ev(); if (n && prev && n.w > 0 && n.f > prev.f && n.t > prev.t) advanced = true; prev = n; }
    expect(advanced).toBe(true);
    expect(await page.locator('.vidinfo >> text=Section').count()).toBeGreaterThan(0);
    expect(await page.locator('.vidinfo b').first().innerText()).not.toBe('-');                      // section shown beside the video
    expect(await page.locator('text=Active users').count()).toBeGreaterThan(0); expect(await page.locator('text=Completed users').count()).toBeGreaterThan(0); expect(await page.locator('text=Failed users').count()).toBeGreaterThan(0);
    await page.screenshot({ path: 'reports/ui/e2e-monitor.png' });

    // --- final results ---
    await page.waitForSelector('text=Download report (HTML)', { timeout: 240000 });
    expect(await page.locator('text=Browser page navigations').count()).toBe(1); expect(await page.locator('text=Backend HTTP requests').count()).toBe(1);
    expect(await page.locator('text=Results by website section').count()).toBe(1); expect(await page.locator('text=What to do next').count()).toBe(1);
    const reqs = await page.locator('.kv >> nth=1').innerText(); expect(reqs).toMatch(/Total requests\s*\n?\s*[1-9]\d*/);
    expect(await page.locator('a:has-text("Download report (HTML)")').getAttribute('href')).toContain('/report?format=html&download=1');
    await page.screenshot({ path: 'reports/ui/e2e-results.png', fullPage: true });

    // --- recording playback ---
    await page.waitForSelector('text=Browser recordings'); await page.locator('.chip:has-text("User")').first().click();
    await page.waitForSelector('video.rec');
    let r = null; for (let i = 0; i < 20 && !(r && r.w > 0); i++) { await page.waitForTimeout(500); r = await page.evaluate(() => { const v = document.querySelector('video.rec'); return { w: v.videoWidth, f: v.getVideoPlaybackQuality().totalVideoFrames }; }); }
    expect(r.w).toBeGreaterThan(0); expect(r.f).toBeGreaterThan(0);

    // --- past tests tab keeps history and opens the same results ---
    await page.click('.tabs button:has-text("Reports")'); await page.waitForSelector('h2:has-text("Past tests") >> visible=true');
    expect(await page.locator('table >> visible=true >> tbody tr').count()).toBeGreaterThanOrEqual(1); await page.click('button:has-text("View results")'); await page.waitForSelector('h3:has-text("Results by website section") >> visible=true');
    expect(errors).toEqual([]);
  }, 600000);
});
