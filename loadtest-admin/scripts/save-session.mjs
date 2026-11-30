// Save a signed-in browser session for the COD test. YOU sign in by hand (emailed code, Cloudflare, etc.) in the window that opens;
// nothing is automated or bypassed here. The saved file holds cookies for the target site only: treat it like a password and delete it afterwards.
//   node scripts/save-session.mjs https://staging.example.com session-1.json
// Then upload session-1.json in Quick test -> COD Order & Cancellation Testing (one file per user).
import fs from 'node:fs';
import readline from 'node:readline';
import { chromium } from 'playwright';

const [url, out = 'session.json'] = process.argv.slice(2);
if (!/^https?:\/\//.test(url || '')) { console.error('Usage: node scripts/save-session.mjs <site-url> [out.json]'); process.exit(2); }
const host = new URL(url).hostname;
const browser = await chromium.launch({ headless: false });
const context = await browser.newContext({ viewport: null });
const page = await context.newPage(); await page.goto(url);
console.log(`A browser opened on ${url}. Sign in with the APPROVED TEST ACCOUNT, then come back here and press Enter.`);
await new Promise((r) => { const rl = readline.createInterface({ input: process.stdin }); rl.once('line', () => { rl.close(); r(); }); });
const state = await context.storageState();
state.cookies = state.cookies.filter((c) => { const d = c.domain.replace(/^\./, '').toLowerCase(); return host === d || host.endsWith('.' + d); });
state.origins = state.origins.filter((o) => { try { return new URL(o.origin).hostname === host; } catch { return false; } });
fs.writeFileSync(out, JSON.stringify({ username: process.env.SESSION_LABEL || 'saved-session', storageState: state }, null, 2), { mode: 0o600 });
console.log(`Saved ${state.cookies.length} cookie(s) for ${host} to ${out}. Keep it private and delete it when the test is done.`);
await browser.close();
