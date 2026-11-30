# E-commerce Login Load Test (k6)

Goal: verify the site is stable with 1,000 concurrent users logging in.

## Setup
1. Install k6: `winget install k6`. Optional monitoring: `cd monitoring; docker compose up -d`.
2. Put **>= 1,000** unique test accounts in `data/users.csv` (`username,password`). Use dedicated staging accounts only.
3. On staging, whitelist the load generator from rate limiting / WAF / CAPTCHA / MFA. **Do not run against production without approval.**
4. Inspect the real login request in browser DevTools and set env vars (see `scripts/config.js`):
   `LOGIN_PATH`, `USER_FIELD`, `PASS_FIELD`, `LOGIN_AS_JSON`, `CSRF_REGEX`, `SUCCESS_MARKER`, `AUTH_CHECK_PATH`.

## Run
```powershell
# 1) validate script + credentials
.\run.ps1 -BaseUrl https://staging.example.com -Phases smoke
# 2) full sequence: smoke -> ramped load to 1,000 -> spike -> stress -> soak
.\run.ps1 -BaseUrl https://staging.example.com -Influx
# single profile directly
k6 run -e BASE_URL=https://staging.example.com -e PROFILE=load scripts/login.js
```
Profiles: `smoke` (3 VUs) · `load` (100→1000 ramp, 10 min hold) · `spike` (0→1000 in 20 s) · `stress` (to 2000) · `soak` (400 VUs, 45 min).

## Pass criteria (`scripts/config.js`)
Login success >= 99%, http failures < 1%, login p95 < 2 s / p99 < 4 s / max < 10 s, zero timeouts. Also verify server CPU < 80%, memory flat, no restarts, and recovery after ramp-down.

## Results
- `reports/<profile>-summary.json` per run (CLI); the admin tool in `../loadtest-admin` builds HTML/JSON reports.
- Failure counters: `login_fail_auth`, `login_fail_http`, `login_fail_connection`, `login_fail_functional`, `login_timeouts`; sampled failures printed as `LOGIN_FAIL ...`.
- Server CPU/memory: Grafana/Prometheus (`monitoring/`) or your APM; capture a screenshot/snapshot per stage for the final report.
- Watch the load generator's own CPU (>80% invalidates results; use multiple generators).
