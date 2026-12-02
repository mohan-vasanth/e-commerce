// Save a signed-in browser session for the COD test. YOU sign in by hand: your e-mail, Cloudflare's security check, the code e-mailed to you.
// Nothing is automated or bypassed: this tool only WATCHES the page, never clicks, refreshes or retries, and never touches challenge tokens, cookies or the browser's fingerprint.
//   node scripts/save-session.mjs https://pp.asuremart.com session-1.json            (opens a Playwright browser window)
//   node scripts/save-session.mjs https://pp.asuremart.com session-1.json --attach   (opens a NORMAL Chrome/Edge window that you control; the tool only reads the session afterwards)
// The session is saved only after the REAL orders page confirms you are signed in. A bare file name is saved in the project's `sessions` folder (SESSIONS_DIR overrides); the exact path is printed.
// Keep the browser open and retry by hand as often as the site allows. Press Enter when you finish signing in (it also notices by itself), or type q + Enter to quit.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { waitForManualSignIn, confirmAndSave, GUIDE, CHALLENGE_PERSISTS } from './lib/signin-flow.mjs';

const args = process.argv.slice(2), force = args.includes('--force'), attach = args.includes('--attach');
const pos = args.filter((a) => !a.startsWith('--')), [url, outArg = 'session-1.json'] = pos;
const minutes = Number((args.find((a) => a.startsWith('--timeout=')) || '--timeout=15').split('=')[1]) || 15;
if (!/^https?:\/\//.test(url || '')) { console.error('Usage: node scripts/save-session.mjs <site-url> [session-1.json] [--attach] [--force] [--timeout=minutes]'); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(process.env.SESSIONS_DIR || path.join(root, 'sessions'));
const out = path.isAbsolute(outArg) || /[\\/]/.test(outArg) ? path.resolve(outArg) : path.join(dir, outArg);

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const findChrome = () => [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));

let browser, context, page, chromeProc = null, profile = null;
async function open() {
  if (!attach) { browser = await chromium.launch({ headless: false }); context = await browser.newContext({ viewport: null }); page = await context.newPage(); await page.goto(url); return; }
  const exe = findChrome(); if (!exe) { console.error('Chrome or Edge was not found. Install one, or set CHROME_PATH to its chrome.exe / msedge.exe.'); process.exit(2); }
  const port = await freePort(); profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-signin-profile-'));   // a fresh, empty profile: none of your personal browsing data is involved
  chromeProc = spawn(exe, [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url], { stdio: 'ignore' });
  let up = false; for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  if (!up) { console.error('The browser did not start with its local debugging port.'); process.exit(2); }
  console.log(`Normal browser started (debugging port ${port}, reachable from this computer only).`);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); context = browser.contexts()[0]; page = context.pages()[0] || await context.newPage();
}
async function close() {
  try { if (browser) await browser.close(); } catch { /* gone */ }
  if (chromeProc) { try { spawnSync('taskkill', ['/pid', String(chromeProc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { chromeProc.kill(); } }
  if (profile) { await new Promise((r) => setTimeout(r, 800)); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still locked: temp folder, harmless */ } }
}

await open();
console.log(`
A ${attach ? 'normal Chrome/Edge' : 'Playwright browser'} window is open on ${url}.
Do these steps YOURSELF in that window:
  1. Use the existing-account sign-in and type your e-mail.
  2. Complete Cloudflare's security check if it appears.
  3. Ask for the code, open your e-mail, and type the 6-digit code.
The tool only watches. It never clicks, refreshes or retries anything, and never reads your e-mail.
Press Enter when you are signed in (it also notices by itself). Type q + Enter to quit.
The session will be saved to: ${out}
${attach ? '(Attach mode: the browser uses a fresh temporary profile and a debugging port on 127.0.0.1 that exists only until this command ends.)\n' : ''}`);

let manual = false, quit = false, autoConfirm = true;
const rl = readline.createInterface({ input: process.stdin }); rl.on('line', (l) => { if (/^q/i.test(l.trim())) quit = true; else manual = true; });
const diagDir = path.join(root, 'data', 'diagnostics');
const onEvent = (e) => {
  if (e.type === 'cloudflare-state') {   // exact Cloudflare state + safe diagnostics saved for troubleshooting (no cookies, tokens or credentials)
    fs.mkdirSync(diagDir, { recursive: true }); const stamp = new Date().toISOString().replace(/[:.]/g, '-'), base = path.join(diagDir, `cloudflare-${e.state}-${stamp}`);
    const d = { ...e.diagnostics }; const shot = d.screenshot; delete d.screenshot;
    fs.writeFileSync(`${base}.json`, JSON.stringify({ state: e.state, label: e.label, reason: e.reason, ...d }, null, 2)); if (shot) fs.writeFileSync(`${base}.jpg`, Buffer.from(shot.split(',')[1], 'base64'));
    console.log(`\n[${new Date().toLocaleTimeString()}] CLOUDFLARE: ${e.label}. ${e.reason}\n${e.message}\nDiagnostics (no cookies/tokens): ${base}.json${shot ? ' and .jpg' : ''}\nThe browser stays open. Nothing is refreshed or retried by this tool.\n`);
    return;
  }
  if (e.type === 'state' && GUIDE[e.state]) console.log(`[${new Date().toLocaleTimeString()}] ${GUIDE[e.state]}`); if (e.type === 'challenge-persisting') console.log(`[${new Date().toLocaleTimeString()}] ${CHALLENGE_PERSISTS}`); };
const deadline = Date.now() + minutes * 60000; let result = null;
while (!quit && Date.now() < deadline && !(result && result.saved)) {
  const w = await waitForManualSignIn({ page, timeoutMs: deadline - Date.now(), onEvent, shouldStop: () => manual || quit, autoConfirm });
  if (quit || w.reason === 'timeout') break;
  manual = false; console.log('Checking the real orders page (one page load)...');
  result = await confirmAndSave({ context, url, out, force });
  if (result.saved) break;
  autoConfirm = false;                                      // do not loop: after a failed check, wait for you to press Enter again
  console.log(`\nNOT saved. Status: ${result.status}\n${result.reason}\nThe browser stays open: finish signing in by hand, then press Enter to check again (q + Enter to quit).\n`);
  if (result.status === 'CLOUDFLARE_BLOCKED') console.log('If Cloudflare keeps blocking this browser, stop here: AsureMart must give this test machine authorized staging access (docs/AUTHORIZED-STAGING-ACCESS.md).');
}
rl.close(); await close();
if (result && result.saved) {
  console.log(`\nSaved: ${result.path}\nStatus: ${result.status}${result.evidence.length ? ' (' + result.evidence.join('; ') + ')' : ''}. ${result.cookies} cookie(s) for ${new URL(url).hostname}${result.expiresAt ? `, first expiry ${result.expiresAt}` : ''}.\nNext: node scripts/check-session.mjs ${url} ${path.basename(result.path)}\nKeep the file private and delete it when the test is done. It is git-ignored.`);
  process.exit(0);
}
console.error(quit ? '\nStopped. Nothing was saved.' : '\nNothing was saved (time ran out or sign-in was not confirmed).'); process.exit(1);
