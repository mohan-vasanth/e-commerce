// Is a saved session usable? Shows whether the file exists, whether it looks right for the site (cookies, expiry) and whether the REAL page says "signed in".
//   node scripts/check-session.mjs https://pp.asuremart.com session-1.json
//   node scripts/check-session.mjs https://pp.asuremart.com            (lists the files in the sessions folder)
// Result: SIGNED_IN | SIGN_IN_REQUIRED | SESSION_INVALID | SESSION_EXPIRED | CLOUDFLARE_BLOCKED | NOT_VERIFIED. A file that merely exists is never "valid".
// Read-only: it loads the orders page once. It never types, clicks or submits anything and never prints cookie or token contents.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { checkSignedIn, authStatus } from '../worker/auth-check.js';
import { analyzeStorageState, listSessions, loadSession, recordCheck } from '../server/sessions.js';

const [url, fileArg] = process.argv.slice(2);
if (!/^https?:\/\//.test(url || '')) { console.error('Usage: node scripts/check-session.mjs <site-url> [session-file]'); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(process.env.SESSIONS_DIR || path.join(root, 'sessions')), host = new URL(url).hostname;
console.log(`Sessions folder: ${dir} ${fs.existsSync(dir) ? '(exists)' : '(does not exist yet)'}`);
const found = listSessions(dir, host);
if (!fileArg) {
  if (!found.files.length) { console.log(`No session files found. Create one:\n  node scripts/save-session.mjs ${url} session-1.json`); process.exit(1); }
  for (const f of found.files) console.log(`  ${f.file}  modified ${f.modifiedAt}  ${f.state === 'ok' ? 'file looks usable' : f.state.toUpperCase()}  ${f.hostCookies} cookie(s) for ${host}${f.expiresAt ? `, first expiry ${f.expiresAt}` : ''}${f.lastCheck ? `  last check: ${f.lastCheck.status} at ${f.lastCheck.checkedAt}` : '  (never checked)'}`);
  console.log(`\nCheck one:  node scripts/check-session.mjs ${url} ${found.files[0].file}`); process.exit(0);
}
let sess, name = path.basename(fileArg);
try { const direct = /[\\/]/.test(fileArg) && fs.existsSync(fileArg); sess = direct ? { storageState: (JSON.parse(fs.readFileSync(fileArg, 'utf8')).storageState || JSON.parse(fs.readFileSync(fileArg, 'utf8'))) } : loadSession(dir, name); if (direct) name = null; }
catch (e) { console.log(`FAIL  file: ${e.message}`); console.log('STATUS: NOT_VERIFIED'); process.exit(1); }
console.log(`PASS  file exists: ${fileArg}`);
const st = analyzeStorageState(sess.storageState, host);
console.log(`${st.state === 'ok' ? 'PASS' : 'FAIL'}  file check: ${st.state === 'ok' ? `${st.hostCookies} cookie(s) for ${host}${st.expiresAt ? `, first expiry ${st.expiresAt}` : ', session cookies only'}` : st.reason}`);
let live;
if (st.state === 'ok') {
  const browser = await chromium.launch({ headless: true });
  try { live = await checkSignedIn(await (await browser.newContext({ storageState: sess.storageState })).newPage(), { targetUrl: url }); } finally { await browser.close(); }
} else live = { state: st.state === 'expired' ? 'not-signed-in' : 'unverified', reason: st.reason, evidence: [] };
const status = authStatus(live, { expiredCookies: st.expiredCookies, fileState: st.state });
console.log(`${status === 'SIGNED_IN' ? 'PASS' : 'FAIL'}  sign-in check: ${live.reason}`);
for (const e of live.evidence) console.log(`      - ${e}`);
if (name) recordCheck(dir, name, { status, state: live.state, reason: live.reason });
console.log(`\nSTATUS: ${status}`);
process.exit(status === 'SIGNED_IN' ? 0 : 1);
