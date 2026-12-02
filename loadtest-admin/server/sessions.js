// Saved sign-in sessions (made by `node scripts/save-session.mjs`). They live in SESSIONS_DIR (default: <project>/sessions, git-ignored).
// This module can say whether a session file EXISTS and whether it LOOKS usable (right site, not expired) - it never returns or logs cookie/storage contents.
import fs from 'node:fs';
import path from 'node:path';

const CHECKS_FILE = '.checks.json';                           // last check per session file: status, reason, time. Never any cookie/storage contents.
const NAME = /^[A-Za-z0-9][\w.-]{0,80}\.json$/;           // a bare file name only: no folders, no path tricks
const MAX_BYTES = 2 * 1024 * 1024;
const maskLabel = (s) => String(s || '').replace(/^([^@\s]{1,2})[^@\s]*@/, '$1***@').slice(0, 60);
const domainMatches = (domain, host) => { const d = String(domain || '').replace(/^\./, '').toLowerCase(); return !!d && (host === d || host.endsWith('.' + d)); };

/** Static look at a Playwright storage state for one site. Never returns cookie names or values. */
export function analyzeStorageState(st, host, now = Date.now()) {
  if (!st || typeof st !== 'object' || !Array.isArray(st.cookies)) return { state: 'invalid', reason: 'This is not a saved Playwright session (it has no "cookies" list).', cookies: 0, hostCookies: 0 };
  const cookies = st.cookies;
  if (!cookies.length) return { state: 'empty', reason: 'The file has no cookies at all. It was probably saved before signing in. Sign in in the opened browser, then press Enter.', cookies: 0, hostCookies: 0 };
  const h = String(host || '').toLowerCase(), mine = cookies.filter((c) => domainMatches(c.domain, h));
  if (!mine.length) { const others = [...new Set(cookies.map((c) => String(c.domain || '').replace(/^\./, '')))].slice(0, 4).join(', '); return { state: 'wrong-site', reason: `The session has no cookies for ${h} (it holds cookies for: ${others || 'unknown'}).`, cookies: cookies.length, hostCookies: 0 }; }
  const persistent = mine.filter((c) => c.expires > 0), sessionOnly = mine.filter((c) => !(c.expires > 0)), expired = persistent.filter((c) => c.expires * 1000 < now);
  const live = persistent.filter((c) => c.expires * 1000 >= now);
  const out = { cookies: cookies.length, hostCookies: mine.length, persistent: persistent.length, sessionCookies: sessionOnly.length, expiredCookies: expired.length, expiresAt: live.length ? new Date(Math.min(...live.map((c) => c.expires)) * 1000).toISOString() : null };
  if (persistent.length && expired.length === persistent.length && !sessionOnly.length) return { ...out, state: 'expired', reason: 'Every cookie in this session has already expired. Sign in again and save a new session.' };
  return { ...out, state: 'ok', reason: '' };
}

/** Remembered results of the last sign-in check per file. */
export function readChecks(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, CHECKS_FILE), 'utf8')) || {}; } catch { return {}; } }
export function recordCheck(dir, file, r) {
  if (!NAME.test(String(file || ''))) return;
  try { fs.mkdirSync(dir, { recursive: true }); const all = readChecks(dir); all[file] = { status: r.status, state: r.state, reason: String(r.reason || '').slice(0, 400), checkedAt: new Date().toISOString() }; fs.writeFileSync(path.join(dir, CHECKS_FILE), JSON.stringify(all, null, 1)); } catch { /* remembering a check is best effort */ }
}

/** Files in the sessions folder with what can safely be said about each (no contents). */
export function listSessions(dir, host) {
  if (!fs.existsSync(dir)) return { dir, exists: false, files: [] };
  const files = [], checks = readChecks(dir);
  for (const name of fs.readdirSync(dir).filter((n) => NAME.test(n)).slice(0, 50)) {
    const p = path.join(dir, name); let st; try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.size > MAX_BYTES) { files.push({ file: name, bytes: st.size, modifiedAt: st.mtime.toISOString(), state: 'invalid', reason: 'File is too large to be a saved session.', cookies: 0, hostCookies: 0 }); continue; }
    try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); files.push({ file: name, bytes: st.size, modifiedAt: st.mtime.toISOString(), label: maskLabel(j.username), lastCheck: checks[name] || null, ...analyzeStorageState(j.storageState || j, host) }); }
    catch { files.push({ file: name, bytes: st.size, modifiedAt: st.mtime.toISOString(), state: 'invalid', reason: 'The file is not valid JSON.', cookies: 0, hostCookies: 0 }); }
  }
  return { dir, exists: true, files: files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)) };
}

/** Reads one session by bare file name. Throws an error with .status (400 / 404) and a clear message. */
export function loadSession(dir, file) {
  if (!NAME.test(String(file || ''))) { const e = new Error('Session file names may contain only letters, numbers, dots, dashes and underscores, and must end in .json'); e.status = 400; throw e; }
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) { const e = new Error(`Session file "${file}" was not found in ${dir}. Create it with: node scripts/save-session.mjs <site-url> ${file}`); e.status = 404; throw e; }
  const st = fs.statSync(p); if (st.size > MAX_BYTES) { const e = new Error(`Session file "${file}" is too large to be a saved session`); e.status = 400; throw e; }
  let j; try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { const e = new Error(`Session file "${file}" is not valid JSON`); e.status = 400; throw e; }
  const storageState = j.storageState || j;
  if (!storageState || !Array.isArray(storageState.cookies)) { const e = new Error(`Session file "${file}" is not a saved Playwright session`); e.status = 400; throw e; }
  return { label: String(j.username || file.replace(/\.json$/, '')).slice(0, 80), storageState };
}
