// Opens the dashboard in a VISIBLE browser and checks the main screens load without errors.
import { chromium } from 'playwright';
const b = await chromium.launch({ headless: false, slowMo: 400 });
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await p.goto('http://localhost:3001');
await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', 'LoadTest#2026'); await p.click('button:has-text("Sign in")');
await p.waitForSelector('text=Test your website'); console.log('login OK');
await p.fill('input[type=url]', 'https://pp.asuremart.com');
await p.check('label:has-text("COD Order") input'); await p.waitForSelector('text=saved sign-in session'); console.log('COD panel + saved-session upload OK');
console.log('file input accepts:', await p.locator('input[type=file]').first().getAttribute('accept'));
await p.screenshot({ path: 'reports/ui/check-cod-panel.png' });
for (const t of ['Reports', 'Advanced', 'Quick test']) { const l = p.locator(`button:has-text("${t}"), a:has-text("${t}")`).first(); if (await l.count()) { await l.click(); await p.waitForTimeout(800); console.log('tab OK:', t); } }
console.log('browser errors:', errs.length ? errs : 'none');
await p.waitForTimeout(3000); await b.close();
