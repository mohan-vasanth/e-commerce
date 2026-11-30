import { chromium } from 'playwright';
const b = await chromium.launch({ headless: false }); const p = await (await b.newContext({ viewport: { width: 390, height: 800 } })).newPage();
await p.goto('http://localhost:3001'); await p.fill('input[autocomplete=username]', 'admin'); await p.fill('input[type=password]', 'LoadTest#2026'); await p.click('button:has-text("Sign in")'); await p.waitForSelector('text=Test your website');
await p.fill('input[type=url]', 'https://pp.asuremart.com'); await p.check('label:has-text("COD Order") input'); await p.waitForTimeout(500);
console.log(JSON.stringify(await p.evaluate(() => ({ over: document.documentElement.scrollWidth - document.documentElement.clientWidth }))));
await p.screenshot({ path: 'reports/ui/mobile-after-fix.png' }); await b.close();
