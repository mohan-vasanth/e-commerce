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

## Shopping journey evidence (add to cart / remove from cart, with screenshots)
In **Quick test**, tick *Capture screenshot evidence of add to cart and remove from cart*. Each virtual user (one real browser) runs: homepage -> the **Electrical** menu (name configurable) -> the parent category -> the **first child category** (on sites that render children as sidebar filters, the first filter is clicked and the list re-checked) -> the **first in-stock product** (sold-out ones are skipped and recorded) -> product page -> **Add to cart** -> verify -> **Remove** -> verify. No orders are placed.

**Pass/fail never comes from a screenshot.** Every step ends **PASS / FAILED / UNVERIFIED / SKIPPED**:
- *Add to cart* is PASS only if the backend request succeeded (HTTP 2xx, status/endpoint/time recorded), the product id matches, **and the product is really in that user's cart with quantity 1** (read from the cart page and any cart JSON). Backend OK but product missing from the cart = **FAILED**. Cart cannot be read = **UNVERIFIED**.
- *Remove* is PASS only if the backend request succeeded and, after a fresh reload, the product is gone from the cart (and from the cart JSON). A 200 while the product remains = **FAILED**. Unreadable cart = **UNVERIFIED**.
- If Add fails, an error-state screenshot and the API failure are saved and removal is **not attempted** (SKIPPED). If Remove fails, the current cart is captured, cleanup is marked **FAILED** and the report says the test product may remain in the test cart.
- UNVERIFIED is never counted as success or failure; a run with unverified steps is **INCONCLUSIVE**, never PASS.

**Evidence**: viewport JPEGs (quality 60, never full-page; at more than 50 users only the 3 mandatory shots plus failure shots are kept) saved per run and per user in `EVIDENCE_DIR/<run>/<user>/` (default `data/evidence`, cap `MAX_EVIDENCE_MB`). Mandatory: *product details*, *cart after add*, *cart after remove* (plus a final-cart shot). It is separate from live video/recording. Nearly blank pictures are flagged. Results show a **Shopping Journey Evidence** section (preview, click for full size, API endpoint/HTTP status/time, verification checks, timestamps); the HTML report embeds the images; `GET /api/loadtests/:id/evidence.zip` downloads both reports, the manifest and every screenshot organised as `<run>/evidence/<user>/`.

**Sign-in**: if your site rejects guests (HTTP 401 on add to cart), upload one staging test account per user (CSV `email,password-or-test-code`). The journey signs in with each user's own account (isolated carts). Without accounts, Add to cart is reported FAILED with the 401 and the error screenshot. Cloudflare and OTP are never bypassed.

## Cloudflare verification (never bypassed)
Every runner (discovery, shopping, evidence, COD, login) looks at the page after it opens and, if the website shows a Cloudflare verification, **waits for it to complete legitimately** and reports one of these states separately: **Verification successful**, **Verification failed**, **Challenge expired**, **Verification widget not loaded**, **Verification still pending** (or *No verification required*). It only watches: it never clicks, refreshes, retries, solves, spoofs a browser, hides automation (Playwright browsers announce `navigator.webdriver = true` and that is left as it is) or touches tokens and cookies.
- **Success:** the journey continues by itself. The dashboard shows "Verification successful (waited N s)".
- **Anything else:** the journey **stops** for that user (no retry loop, no cart or order action) and the dashboard shows a red *Cloudflare verification* panel with the exact state, the reason, safe diagnostics and a screenshot; the run is reported **BLOCKED**, never PASS and never a generic failure. The message asks for **authorized staging access or an approved test environment** (see [docs/AUTHORIZED-STAGING-ACCESS.md](docs/AUTHORIZED-STAGING-ACCESS.md)).
- **Manual verification:** in **Visible windows** mode an authorized tester can complete the check by hand; the test waits (`CLOUDFLARE_MANUAL_MINUTES`, default 5) and never touches it. Invisible browsers cannot be completed by hand, so they wait `CLOUDFLARE_WAIT_SECONDS` (default 45) for a self-completing check and then stop.
- **Diagnostics** (dashboard, JSON and HTML report): page path, HTTP status, Cloudflare ray id, widget booleans (box / challenge frame / token present yes-no / script loaded), visible challenge text, frames, failed requests to Cloudflare's challenge service, challenge-related console errors, whether `cf_clearance` exists (yes/no, never its value), the browser's user agent and automation flag, and a screenshot. Cookie values, tokens, credentials and session contents are never included. `save-session` writes the same diagnostics to `data/diagnostics/` when the sign-in page's widget fails, expires or never loads.
- **Reviewed for interference:** the workers add no request routes, headers, user agent or init scripts; the only injected script is discovery's read-only selector helper (`window.__lt`), which changes nothing on the page.

## Several worker machines (distributed browser testing)
**Windows step-by-step guide (setup, firewall, tokens, verification, disconnects, git hygiene): [docs/DISTRIBUTED-WINDOWS-SETUP.md](docs/DISTRIBUTED-WINDOWS-SETUP.md).** Helpers: `scripts/start-worker.ps1` (starts a worker with the token read from a protected file), `scripts/check-workers.mjs` (verifies every worker: network, token, Chromium, capacity) and per-worker tokens via `WORKER_TOKENS`.

One **dashboard** (this app) controls any number of **workers**. A worker is just `worker/agent.js` on another machine: it launches that machine's own Chromium browsers, reports back what really happened, and never decides anything about the test.

**On every worker machine** (Node 20+; one worker per machine, because each worker sizes itself from that machine's own CPU and free memory):
```
git clone <this repo> && cd loadtest-admin && npm install && npx playwright install chromium
WORKER_TOKEN=<long-random-secret> WORKER_HOST=0.0.0.0 WORKER_PORT=4001 WORKER_ALLOWED_HOSTS=pp.asuremart.com npm run worker
```
- `WORKER_TOKEN` is required and must be identical on the dashboard. `WORKER_ALLOWED_HOSTS` limits which websites this worker will ever open. Optional `WORKER_MAX_SESSIONS=N` lowers the browser limit below what the machine would allow.
- Put workers on a private network or behind a TLS proxy and open port 4001 only to the dashboard machine. The token is sent in a header; it is never shown in the dashboard or reports.

**On the dashboard machine:**
```
WORKER_URLS=http://10.0.0.5:4001,http://10.0.0.6:4001 WORKER_TOKEN=<same secret> npm start
```
Then pick **Several machines** (mode `distributed`) when starting a test. Users are spread over the workers in proportion to each worker's safe capacity, and every worker ramps up in step.

**Safety rules the dashboard enforces before every run** (`GET /api/workers/health` shows the same information):
- A worker is used only if it is reachable, accepts the token, has Chromium installed, is not busy with another test, is below 95% CPU and 95% memory, and reports free capacity. Otherwise it contributes **zero** capacity and the reason is shown (`down`, `unauthorized`, `no-browser`, `busy`, `overloaded`, `no-capacity`).
- The run starts only if the **healthy** workers can together host every requested browser. A down worker is skipped when the others have enough room (a warning says so); otherwise the run is refused with the reason and **no browser is launched**.
- Each worker re-checks its own capacity when the job arrives and refuses a job that no longer fits.

**During the run** the *Browser workers* table shows, per machine and straight from that worker: status (running / degraded after a missed poll / lost after 5 missed polls / finished), users and their limit, browsers, open pages, CPU, RAM, HTTP requests, journeys ok/failed and time since its last report. The headline totals are exactly the sum of these rows: events and the request window are read with a per-worker cursor that only advances after a successful read, so nothing is counted twice or skipped when a poll fails. Each user lives on exactly one worker, so users' events can never mix.

**Not yet verified at scale:** the automated tests run two workers (and a dead one) on one machine with real browsers. Runs with 10, 100 or more users have only been executed up to what the test machine can safely host; their results must come from a run that really used that many users.

## Live control room (while a test runs)
The monitor is fed by the real workers, never simulated: each worker records what its browsers do and the admin server polls it every second.
- **Per user (COD journey):** the 15 real steps (Opening Homepage ... Verifying Cancelled Status) with `WAITING / RUNNING / PASS / FAILED / BLOCKED / UNVERIFIED` and a final `COMPLETED`, a progress bar for every user, current URL and page name, current action, product name and price, order ID, order status and last-activity time. A step flips the moment the Playwright action starts or ends.
- **Live metrics:** users (total/active/completed/failed/waiting), requests per second, total requests, 2xx/4xx/5xx, average/P50/P95/P99 response, average page load, browser crashes, timeouts, test-machine CPU/RAM, browser process count and worker status. Timings are **browser-observed**; your website server's own CPU/RAM is not measured.
- **Live API requests:** `GET /api/loadtests/:id/requests?user=&status=&q=&failed=1`. Method, path (query strings removed), status and time only - never headers, cookies, tokens or bodies; token-looking path segments are masked. Failed requests are highlighted; filter by user, status code (2xx/4xx/5xx/401/403/failed) and endpoint. The last 5,000 requests per run stay available after the run (rolling windows: 3,000 per worker; the metric totals are exact counters, and the table says how many older rows scrolled out).
- **Live browsers:** real video for up to 4 users at once. If video is unavailable, switch a card to **screenshots**: the latest real screenshot of that user's browser, labelled `SCREENSHOT` with its capture time (`GET /api/loadtests/:id/snapshot/:user`, taken on demand, nothing is captured continuously). Evidence screenshots stay separate.
- **Controls:** Stop testing (stops new users, closes browsers, saves partial results and releases the run lock), jump links to users / API requests / errors / reports. Pause/Resume is intentionally not offered: freezing browsers mid-journey would distort timings and leave carts/orders half-done.
- Demo with real browsers: `node scripts/live-demo.mjs` (local test shop, visible browser, screenshots in `reports/ui/live-*.png`).

## COD Order & Cancellation Testing (approved staging only)
Quick test -> tick **COD Order & Cancellation Testing**. Per virtual user (own browser context + own approved test account): homepage -> Electrical -> parent -> child categories -> an in-stock product **priced strictly below ₹10,000** (the DISPLAYED price on the product page is verified; ₹10,000 itself and above are never selected or even opened) -> product details screenshot -> Add to Cart (real API + the user's real cart) -> checkout -> verify **Cash on Delivery** is offered -> select **COD only** (verified: nothing else selected) -> place the order -> verify the real order API response and a real order ID -> **My Orders** shows that order ID -> cancel **that same order** (scoped to its own row/id) -> verify the cancellation API -> reload My Orders and verify the status is **Cancelled**.

**Nothing is hardcoded or assumed**: the My Orders link, payment options, Place order / Cancel controls, API endpoints, order id and statuses are all discovered from the live page and the real network traffic. If something cannot be found or confirmed the step is **UNVERIFIED** or **BLOCKED**, never PASS. A step is **PASS / FAIL / BLOCKED / UNVERIFIED / SKIPPED**; a journey is a success only if BOTH order placement and cancellation are verified. If a cancel fails or cannot be confirmed, the order id is reported as possibly still ACTIVE for manual cancellation.

**Safety gates (enforced server-side AND in the worker)**: approved test accounts (CSV `email,password-or-test-code`, one per user; fewer accounts than users = refused), an explicit "approved staging, test products, orders will be created and cancelled" confirmation (+ typed `PLACE TEST ORDERS` in the UI), the host listed in `ORDER_ALLOWED_HOSTS`, at most `MAX_COD_USERS` (default 5) users, and **multi-user stays locked until a 1-user COD run PASSES for that website**. Without accounts only a **read-only readiness check** runs (discovery, price eligibility, product-details screenshot; no sign-in, cart or order) and the result is **BLOCKED**. Never online/card/UPI payment, never real payment credentials, never another order, never a bypass of sign-in/OTP/CAPTCHA/Cloudflare.

**Saved sessions: where they live and how they are verified.** `node scripts/save-session.mjs https://pp.asuremart.com session-1.json` opens a browser, you sign in yourself (the emailed code is never automated), and it saves the session to **`<project>/sessions/session-1.json`** (override with `SESSIONS_DIR`; the exact path is printed; the folder is git-ignored). Before saving, it looks at the real page and **refuses a session that is not signed in** (`--force` overrides). Then:
- **Your normal browser is not shared.** Being signed in to AsureMart in your everyday Chrome/Edge does not sign in the test browser: it is a separate browser with its own empty cookie jar, and this tool never reads or copies cookies, passwords or sessions from your normal browser profile (neither mode of `save-session` does). You sign in once, yourself, in the browser window the command opens. Without a selected session the COD test is only a read-only readiness check and is reported BLOCKED.
- **Cloudflare / Turnstile:** you do every step yourself (e-mail, security check, e-mailed code); the tool only *watches* (it never clicks, refreshes or retries, and never touches tokens, cookies or the browser fingerprint) and saves only after the real orders page confirms the sign-in. The browser stays open if a check fails, so you can retry by hand. **If Cloudflare keeps blocking the Playwright browser, stop**: it is never bypassed, and AsureMart must grant authorized staging access, see [docs/AUTHORIZED-STAGING-ACCESS.md](docs/AUTHORIZED-STAGING-ACCESS.md). (Optional, your choice: `--attach` signs in inside a separate normal Chrome window with a brand-new empty profile instead of a Playwright window; it is not a bypass and may still be challenged.)
- Results are always one of **SIGNED_IN, SESSION_EXPIRED, SIGN_IN_REQUIRED, SESSION_INVALID, CLOUDFLARE_BLOCKED, NOT_VERIFIED**; the dashboard shows the file, last modified time, last check time, status and reason.
- `node scripts/check-session.mjs https://pp.asuremart.com` lists the files (or says there are none); adding a file name checks that file: it exists, it holds cookies for the site and they are not expired, and **the real orders page opens without a sign-in prompt**. It is read-only and never prints cookie contents.
- In the dashboard (Quick test > COD) the **Saved sign-in sessions** list shows each file's state and has a **Check sign-in** button; the pre-run dialog repeats the check and the time it was made. Tick the files to use; their contents are read on the server and never sent through the browser.
- The journey checks again before it touches the cart. Result states: **signed in** (continues), **not signed in / expired / bot-protection** (the test is **BLOCKED** with the reason; nothing is added to a cart or ordered), **not verified** (could not be proven; also stops). Sign-in is never bypassed.
- Statuses in the dashboard and HTML report: PASS, FAIL, BLOCKED, SKIPPED and **NOT VERIFIED** (stored as UNVERIFIED), each with its reason, timestamp, screenshot, and the browser and worker that ran it.

**Real AsureMart flow and saved sessions.** AsureMart sign-in sends an emailed code, which automation never handles. Sign in yourself once: `node scripts/save-session.mjs https://pp.asuremart.com session-1.json` (a headed browser opens, you sign in with the approved test account, press Enter; only cookies for that site are saved). Upload one `.json` per user in the COD panel (CSV still works for sites with password sign-in). A session that has expired is reported BLOCKED, never re-entered. The journey follows the real checkout: only the **"Place order · ₹N"** button is ever clicked once COD is selected (the **"Pay ₹N"** button is the online-payment button and is never used); the order id is read from the API response or the `/order/<id>/placed` address; cancellation uses the exact **"Cancel order"** control on `/account/orders/<id>` (never "Cancel this shipment or items"), picks the first reason in "Why are you cancelling?" and presses the dialog's **Cancel** (never "Keep my order"). Checkout orders the **whole cart**, so the journey is BLOCKED if the cart holds anything besides the test product or the total is ₹10,000 or more; an SMS/OTP code prompt or a Place order button that stays disabled (Cloudflare Turnstile pending) is also BLOCKED, never bypassed.

**Evidence** (PNG, viewport, taken by that user's own browser): `test-results/run-{runId}/user-{userId}/` with `product-details.png`, `cart-added.png`, `cod-checkout.png`, `order-placed.png`, `my-orders.png`, `order-cancelled.png` (+ `error-*.png` on failures) and `evidence.json`; every record carries run id, user id, timestamp, product id/name and order id. The dashboard shows live per-user step status and a **COD Order & Cancellation Evidence** section (previews, full size, API endpoint/status/time, verification, order id, payment, status); the HTML/JSON reports and `GET /api/loadtests/:id/evidence.zip` (same folder structure) include everything. CLI: `node scripts/staging-cod-check.mjs <url> [accounts.csv --approve]`.
