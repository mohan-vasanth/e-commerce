import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const list = (v) => (v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function loadConfig(env = process.env) {
  return {
    root,
    port: Number(env.PORT || 3001),
    dbFile: env.DB_FILE || path.join(root, 'data', 'loadtest.db'),
    jwtSecret: env.JWT_SECRET || '',
    adminUser: env.ADMIN_USER || '',
    adminPassword: env.ADMIN_PASSWORD || '',
    // Fail closed: nothing is testable until hosts are explicitly approved (exact host or *.suffix)
    allowedHosts: list(env.ALLOWED_TARGET_HOSTS),
    productionHosts: list(env.PRODUCTION_HOSTS),
    allowProduction: env.ALLOW_PRODUCTION === 'true',
    // Hosts where SANDBOX test orders may be placed. Empty = order placement disabled everywhere (fail closed).
    orderHosts: list(env.ORDER_ALLOWED_HOSTS),
    recordingsDir: path.resolve(env.RECORDINGS_DIR || path.join(root, 'data', 'recordings')),
    testResultsDir: path.resolve(env.TEST_RESULTS_DIR || path.join(root, 'test-results')),
    maxCodUsers: Number(env.MAX_COD_USERS || 5),
    evidenceDir: path.resolve(env.EVIDENCE_DIR || path.join(root, 'data', 'evidence')),
    maxEvidenceMb: Number(env.MAX_EVIDENCE_MB || 400),
    maxRecordingMb: Number(env.MAX_RECORDING_MB || 500),
    maxUsers: Number(env.MAX_USERS || 1000),
    // Remote workers for distributed execution: WORKER_URLS=http://10.0.0.5:4001,http://10.0.0.6:4001
    workerUrls: (env.WORKER_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    workerToken: env.WORKER_TOKEN || '',
    // Optional one token per worker, in the same order as WORKER_URLS (a worker without its own entry uses WORKER_TOKEN)
    workerTokens: (env.WORKER_TOKENS || '').split(',').map((s) => s.trim()),
    workerMaxSessions: env.WORKER_MAX_SESSIONS || '',
    // How long a legitimate Cloudflare verification is waited for (self-completing checks), and how long an authorized tester gets to complete one by hand in Visible windows mode
    cloudflareWaitSeconds: Number(env.CLOUDFLARE_WAIT_SECONDS || 45), cloudflareManualMinutes: Number(env.CLOUDFLARE_MANUAL_MINUTES || 5),
    // Saved sign-in sessions made by scripts/save-session.mjs (never committed; contents are never shown or logged)
    sessionsDir: path.resolve(env.SESSIONS_DIR || path.join(root, 'sessions')),
    localWorker: env.LOCAL_WORKER !== 'false',
    secureCookies: env.COOKIE_SECURE === 'true',
    // Threshold test: stop adding users when any limit is crossed
    thresholdLimits: { failurePct: 5, p95Ms: 5000, crashes: 1, minResults: 10, stepSize: 10, window: 40 },
    defaults: { users: 3, rampUpMinutes: 1, durationMinutes: 2, timeoutSeconds: 30 },
    thresholds: { loginSuccessPct: 99, loginP95Ms: 2000, loginP99Ms: 4000, pageLoadP95Ms: 5000, maxCrashes: 0, maxTimeouts: 0, httpErrorPct: 5,
      shopping: { journeySuccessPct: 95, stepSuccessPct: 95, pageLoadP95Ms: 5000, addToCartP95Ms: 3000, checkoutP95Ms: 5000, orderP95Ms: 8000, journeyP95Ms: 60000 } },
  };
}
