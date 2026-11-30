# Load Testing Admin (real browser login tests)

Standalone admin dashboard that drives **real Playwright Chromium sessions** against an approved staging site.
It does not modify the target site and contains no e-commerce app.

| Concept | What it is here |
|---|---|
| **Real browser sessions** | One isolated Chromium context + tab per user (headed = visible window, headless = no window). This is what is counted and measured. |
| Simulated virtual users | None. |
| HTTP/API requests | Not used by this tool. The existing `../loadtest` k6 scripts remain available for optional high-volume HTTP login load (separate). |

## Architecture
```
Admin UI (React) --> Admin API (Express, auth, allow-list, orchestrator, SQLite history, reports)
                         |  HTTP + token (x-worker-token)
         +---------------+----------------+
   Local worker (auto-spawned)     Remote workers: `npm run worker` on each machine
   worker/agent.js -> Playwright   (distributed mode, WORKER_URLS)
```
Each worker reports its safe capacity (memory/CPU based, conservative estimates) and live CPU/memory. The API **refuses** a run that exceeds total worker capacity - it will not launch 1,000 tabs on one machine. 1,000 sessions needs enough worker machines (roughly 100-200 headless sessions per 8 GB / 8 CPU worker; verify with gradual runs).

## Setup
```
npm install
npx playwright install chromium        # on the server and on every worker machine
cp .env.example .env   # set JWT_SECRET, ADMIN_*, ALLOWED_TARGET_HOSTS (export them in your shell or use `node --env-file=.env`)
npm run build && node --env-file=.env server/index.js     # http://localhost:3001
# Dev UI: npm run dev:web (proxies /api to :3001)
# Remote worker machine:  WORKER_TOKEN=... WORKER_HOST=0.0.0.0 WORKER_PORT=4001 npm run worker   (use a private network / TLS proxy)
```

## Using it
1. Sign in; enter the staging URL; choose users (3, 10, 50, 100, 500, 1000), mode, ramp-up, duration, timeout.
2. Upload/paste CSV `username,password` - **one unique authorized test account per user**.
3. Optional selectors: set a **success selector** (e.g. the logout link) for reliable authentication verification. Login is only counted successful when the success element is visible and the password field is gone (and the optional authenticated page loads).
4. Start Testing -> pre-flight (workers, capacity, target reachable) -> confirmation (authorization checkbox; typed `START n` above 100 users).
5. Live dashboard (SSE), Stop Testing, then reports (HTML/JSON) from the history table.

Recommended ramp: 3 -> 10 -> 50 -> 100 -> 250 -> 500 -> 750 -> 1000, checking worker CPU/memory and failures at each step. `node scripts/scale-check.mjs 3 10 50` validates the tool against a local harness site.

## Pass criteria (server/config.js)
Login success >= 99%, login P95 < 2 s, P99 < 4 s, page load P95 < 5 s, 0 crashes, 0 timeouts, 0 unresponsive tabs. A run is **INCONCLUSIVE** (never PASS) if stopped, a worker is lost, sessions are unaccounted for, or validation data is missing. Target-server CPU/memory are not collected (shown as Unavailable); load-generator CPU/memory come from the workers.

## Security
Admin-only (bcrypt + httpOnly SameSite=Strict JWT cookie + CSRF header), strict host allow-list (fail closed, production hosts blocked), input validation (zod, strict), no shell execution, single run at a time, credentials held in memory only (never in DB, reports, logs or API responses), worker token auth, rate limiting.

## Tests
`npm test` - unit tests plus integration tests that drive real Chromium via the real worker against a local **test-harness** site (plumbing validation only, not load-test results).

## Shopping journey (guest checkout, no login required)
Select **User Journey: Shopping**. Each customer is an independent real browser session that opens the homepage, browses a category, opens products (varying product / variant / quantity per customer), adds them to the cart, verifies cart contents and (when a price selector is set) the cart total, goes to checkout, fills unique test shipping data, verifies the order summary and - only if enabled - places a **sandbox** order and verifies the confirmation. Login is optional (`Checkout requires login` reuses the login selectors and uploaded accounts).

**Configure from your site's real selectors**: run `node scripts/probe-shop.mjs https://<staging> [--headed]` (read-only; it never adds to cart or submits forms) to find candidates, then verify them in DevTools and enter them in the dashboard. Required per depth: browse = product links; cart = add-to-cart, cart path/link, cart item; checkout = checkout button; order = place-order + confirmation.

**Depth** (`browse`, `cart`, `checkout`, `order`) controls how far each journey goes. Journeys repeat during the test duration, but a customer places **at most one order** (first journey only, never retried); later journeys stop at the order summary.

**Order safety (all required to place any order)**: depth `order`, the "sandbox payment environment" confirmation in the UI, and the host listed in `ORDER_ALLOWED_HOSTS` (empty by default = orders disabled). Test customers get unique emails `loadtest+<run>-<n>@<emailDomain>` (default `example.test`). Sandbox payment values (e.g. a test card) are sent to workers only and never stored or shown in reports.

**Metrics/report**: per-step P95/P99 (homepage, category/listing, product, add-to-cart, cart, checkout, order), funnel counts (selections, add-to-cart, checkouts, test orders), journey success, crashes, timeouts, worker CPU/memory. PASS/FAIL/INCONCLUSIVE uses only the steps that apply to the chosen depth; a missing measurement is INCONCLUSIVE, never PASS. Thresholds: `server/config.js` (`thresholds.shopping`).

Validate the tool locally with `node scripts/scale-check-shop.mjs 3 6` (local harness shop, not your site).

## Website Discovery (automatic inspection, read-only)
Dashboard -> **Website Discovery** (or `node scripts/discover-site.mjs <url> [--cart] [--checkout] [--mutations] [--headed]`). A real Playwright browser on the local worker inspects the site and produces a structured report: sections, categories (with product counts, empty/pagination flags), products (name, price, URL, variants, quantity, add-to-cart, stock), authentication findings, cart (items, subtotal/discount/delivery/total, quantity/remove controls), checkout (all fields with labels, required flags, dropdown options, delivery methods, payment options, gateway frames, validation messages, order summary), and **suggested selectors** ranked by stability (data-testid > name > stable id > aria-label > placeholder > text > href pattern > tag > CSS class). Every suggestion is verified live (match count); fragile (low) ones are unchecked by default.

**Safety**: read-only by default (no cart actions). Cart inspection must be enabled by the admin and adds **one** product to a dedicated test session; quantity update/remove only act on that item (and it is removed afterwards); checkout fields are read, never submitted; the place-order button is located but **never clicked**, so no order or payment is ever created. Discovery stops (and reports why) on Cloudflare challenges, 429/403, page budget exhaustion, or an authentication wall - it never bypasses them - and anything not reached is listed as `not-inspected`/`blocked`/`failed`, never as inspected. The order-confirmation selector cannot be discovered without placing an order, so it is always reported as not inspected.

**Authentication**: guest cart detected automatically. If sign-in is required, discovery stops at the sign-in screen and reports method (e-mail OTP / password), Turnstile presence and the sign-in field selectors. To go further, supply an approved staging test session: a configured test account with a fixed test code, or a saved Playwright `storageState` (cookies for the target host only).

**Approval**: review/edit the suggested selectors, tick the ones to keep and click *Approve*. Approved selectors fill the Shopping journey form; a load test started with a `discoveryId` is rejected unless that discovery was approved for the same host. One discovery at a time, never while a load test runs.

API: `POST /api/discovery`, `GET /api/discovery[/:id]`, `POST /api/discovery/:id/stop`, `POST /api/discovery/:id/approve`.

## Quick test (the default screen)
Enter the website address, pick a mode, enter the number of users, tick the permission box and press **Start Load Testing**. The tool then analyzes the site by itself (read-only), shows which journeys your site supports and why others are not available, asks you to approve, runs safety checks, runs the test and shows live monitoring and final results. Selectors never need to be typed. The earlier step-by-step wizard is still available under **Advanced setup**, and **Reports** lists all past tests.

| Mode | Users | What it does |
|---|---|---|
| Smoke | exactly 3 | quick check that everything works |
| Low | 10-100 | users join evenly, then stay for the chosen minutes |
| Threshold | max 10-1000 | adds users 10 at a time and **stops by itself** when failures exceed 5% (default), recent P95 page load exceeds 5 s, or a browser crashes, then reports the last stable level. Each user's first page load is ignored for this decision (browser cold start). |
| Security test | - | not enabled ("coming soon") |

Journeys are derived from discovery: *browse* always (when products were found); *cart/checkout* only when guest cart works or a test session exists; orders are **never** placed from the Quick screen.

## Metrics: what is measured and what is not
- **Browser page navigations**: full page loads from the browser's Navigation Timing (one user makes many).
- **Backend HTTP requests**: every request the real browsers made (pages, scripts, images, XHR/fetch) via Playwright request events: counts, status classes, error rate, avg/P50/P95/P99 (histogram, percentiles within ~15%), requests/s, per website section. These are browser-observed requests, **not server logs**. Third-party hosts are counted separately; requests the browser cancelled itself (user moved on) are not errors.
- **Journeys** (a user finishing the whole flow) and **users** (browsers: active/completed/failed) are separate counters.
- The verdict includes the HTTP error rate (default limit 5%).
- Worker CPU/memory are for the machines running the browsers; your site's own server resources are not measured.

## Live video and recordings
Each user is one real browser. **Live view**: click *Watch* on a running user (up to 4 at once, `MAX_LIVE_VIEWERS` per worker). Chromium's screencast feeds ffmpeg (Playwright's bundled build, VP9 real-time) which produces a genuine continuous WebM stream, played in the dashboard through Media Source Extensions. It is encoded **only for users being watched**, using the same page the test is already driving (no extra browsers). Measured: first video in under a second, about 3-6 KB/s for a still page and ~20 KB/s with motion at 640x360. **Recording** (Advanced settings): off / first N users / all, saved as WebM (Playwright recordVideo), downloaded from workers when the test ends (`RECORDINGS_DIR`, `MAX_RECORDING_MB`), playable and downloadable from the results. Recording is refused for sandbox-order runs (typed payment test values would be visible). Env: `FFMPEG_PATH` overrides the ffmpeg location.
