// Opens the login page (no credentials entered, nothing submitted) and reports which default selectors match.
// Usage: node scripts/probe-login.mjs https://staging.example.com [/login]
import { chromium } from 'playwright';
const [base, loginPath] = process.argv.slice(2);
if (!base) { console.error('Usage: node scripts/probe-login.mjs <baseUrl> [loginPath]'); process.exit(2); }
const sel = {
  username: 'input[type="email"], input[name*="email" i], input[name*="user" i], input[id*="email" i], input[id*="user" i], input[type="text"]',
  password: 'input[type="password"]',
  submit: 'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Login"), button:has-text("Sign in")',
  failure: '[role="alert"], .alert-danger, .error, .error-message, .invalid-feedback',
};
const b = await chromium.launch({ headless: true }); const p = await b.newPage();
const r = await p.goto(new URL(loginPath || '/', base).toString(), { waitUntil: 'load', timeout: 30000 });
console.log(`HTTP ${r.status()} ${p.url()}`);
if (!loginPath) { const l = p.getByRole('link', { name: /log\s?in|sign\s?in|my account|account/i }); console.log(`login link candidates: ${await l.count()}`); if (await l.count()) { await l.first().click(); await p.waitForLoadState('load'); console.log(`after click: ${p.url()}`); } }
for (const [k, s] of Object.entries(sel)) {
  const loc = p.locator(s); const n = await loc.count();
  const first = n ? await loc.first().evaluate((e) => `<${e.tagName.toLowerCase()} ${[...e.attributes].map((a) => `${a.name}="${a.value.slice(0, 40)}"`).join(' ')}>`) : '-';
  console.log(`${k.padEnd(9)} matches=${n}  first=${first}`);
}
await b.close();
