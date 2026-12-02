# Real AsureMart staging verification: one-user Low-mode COD test

Scope: COD order placement + cancellation is available in **Low** and **Threshold** modes only. **Penetration** stays disabled. Nothing here changes that.
Status when written: no session saved, `ORDER_ALLOWED_HOSTS` not set, **no real staging order has been placed or verified**.

## 1. Save your authorized login session (you sign in by hand)

From `loadtest-admin`:

```powershell
node scripts/save-session.mjs https://pp.asuremart.com session-1.json --attach
```

- `--attach` opens a normal Chrome/Edge window. You enter your approved test account's e-mail, complete any Cloudflare check and enter the e-mailed code yourself. The tool only watches; it never clicks, retries, or touches challenge tokens.
- The file is saved to `sessions/session-1.json` **only after the real orders page confirms you are signed in**. The folder is git-ignored; the file holds live cookies, so never share or commit it.
- Check it afterwards: `node scripts/check-session.mjs https://pp.asuremart.com session-1.json`
- Use a **dedicated test account**, not a real customer. One session file per concurrent user later (never share one session across users).

## 2. Configure ORDER_ALLOWED_HOSTS safely

`ORDER_ALLOWED_HOSTS` is the fail-closed allow-list for where orders may be placed (empty = no orders anywhere). Set it to the **exact staging host only**, no wildcards:

```powershell
$env:ORDER_ALLOWED_HOSTS = "pp.asuremart.com"
```

- Set it in the shell that runs the test script. Do not paste it into the dashboard's existing environment, `.env.example` or any committed file, and do not print or overwrite your existing `JWT_SECRET`, `ADMIN_*` or `ALLOWED_TARGET_HOSTS`.
- `staging-cod-check.mjs` builds its own in-process server with throwaway credentials and your host as the target. It does not read or change the dashboard on port 3001.
- Never add a production host. `PRODUCTION_HOSTS` entries stay blocked.

## 3. Pre-flight (nothing is ordered)

The server refuses to start an order run unless ALL hold; the script prints each refusal:
- `ORDER_ALLOWED_HOSTS` contains the host;
- `--approve` is passed (your confirmation: approved staging, approved test account, test products, orders will be created and cancelled);
- the saved session is valid (live sign-in check against the real orders page; expired or signed-out sessions are BLOCKED before any cart action);
- only products priced below ₹10,000 are used; COD is the only payment method; if COD is absent or disabled the journey stops and reports why.

Optional read-only readiness check (product discovery, price eligibility, product-page screenshot; no sign-in, cart or order):

```powershell
node scripts/staging-cod-check.mjs https://pp.asuremart.com
```

## 4. The controlled one-user run (places ONE COD order, then cancels it)

Only after steps 1-3 and your explicit go-ahead:

```powershell
$env:ORDER_ALLOWED_HOSTS = "pp.asuremart.com"
node scripts/staging-cod-check.mjs https://pp.asuremart.com session-1.json --approve --users=1
```

It signs in with the saved session, orders one in-stock product with COD, verifies the order in My Orders, cancels that same order only, and verifies the status reads Cancelled. The result is **PASS only if the real order status was verified**; unreadable pages or missing order ids are reported INCONCLUSIVE (never success).

Evidence: `test-results/run-<id>/user-<id>/` (product details, add to cart, checkout, COD selection, order confirmation, My Orders, cancellation, final Cancelled status). The same screenshots appear in the dashboard under the run's evidence view. Multi-user runs stay locked until a single-user run passes.

## 5. Known intermittent test: `test/live.test.js`

- Test: "streams genuine live video of several concurrent sessions...".
- Observed once (2026-12-01) in the full suite (147 tests, 1348 s): the u0001 live video frame counter stalled (`[0,4,4,4,...]`), assertion `a.advancing` false. The u0002/u0003 streams in the same test advanced.
- The same file passed 2/2 when run alone immediately afterwards (76 s).
- Cause assessed as CPU/browser contention when many real-browser test files run in parallel. **Not a reproducible code defect**, so `worker/live.js` was not changed.
- If it recurs: run `npx vitest run test/live.test.js` alone. Only if it fails in isolation, reproducibly, investigate `worker/live.js`.

## 6. Configuration and restart (PowerShell)

COD test orders need ALL of: the host in `ORDER_ALLOWED_HOSTS`, a Low or Threshold scenario, a saved session that really reads SIGNED_IN, the approval tick, and typing `PLACE TEST ORDERS`. Readiness-only runs and website discovery never place orders.

`loadtest-admin\.env` (git-ignored; never commit it, never put these values in frontend code):

```
ALLOWED_TARGET_HOSTS=pp.asuremart.com
ORDER_ALLOWED_HOSTS=pp.asuremart.com
```

The server reads these once at start-up, so restart after changing them. From the `loadtest-admin` folder:

```powershell
# 1. stop the dashboard that is listening on port 3001
$p = (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue).OwningProcess
if ($p) { Stop-Process -Id $p }

# 2. start it again with the settings from .env
node --env-file=.env server/index.js
```

Open http://localhost:3001 and sign in with the admin login from `.env`. Check the setting is active: start a COD run and open the "Ready to start?" dialog; it must not say "Order placement is not enabled for host".

### Saved session statuses

| Status | Meaning |
|---|---|
| `SIGNED_IN` | The real orders page opened without a sign-in prompt. The only status that allows an order. |
| `SESSION_EXPIRED` | The cookies have expired. Save a new session. |
| `SIGN_IN_REQUIRED` | The site sent the browser to its sign-in page. |
| `SESSION_INVALID` | The file is not a usable session: not a Playwright session, no cookies, or cookies for another website. |
| `CLOUDFLARE_BLOCKED` / `NOT_VERIFIED` | A bot check appeared (never bypassed), or sign-in could not be proven either way. Nothing is ordered. |

### Report outcomes

`PASS` (everything verified, order cancelled with status Cancelled) / `BLOCKED` (stopped by a safety rule; no order) / `FAILED` (a required check failed) / `PARTIAL` (some checks passed, journey did not finish or could not be verified). The report lists discovery, eligibility, session, cart total, order placement and cancellation separately, and never says "No problems" for anything but a verified pass.

### The checkout "Verify you are human" box (seen on pp.asuremart.com on 2026-12-02)

The real checkout shows a Cloudflare "Verify you are human" checkbox above **Place order**; the button stays disabled until a person ticks it. A live run confirmed everything before that point: SIGNED_IN, add to cart, COD offered, COD the only selected method, total ₹1,471 below the limit.

The tool never clicks, solves or bypasses this box. To run the order:
1. In **Advanced settings → How to run the browsers**, choose **Visible windows**.
2. Start the COD test as usual. When the checkout window shows the box, **tick it yourself**. The test waits up to `CLOUDFLARE_MANUAL_MINUTES` (default 5) and then places the order.
3. With invisible browsers the run stops after about 12 seconds with BLOCKED and the exact reason; no order is placed.

### How the checkout wait works now (Visible windows)

1. The tool finds the "Verify you are human" widget from the browser's frame list (it sits in a cross-origin iframe inside a closed shadow root, so ordinary page queries cannot see it) and reads its own status text: waiting / verifying / verified / failed. It never clicks, solves or scripts it.
2. It brings the window to the front and scrolls the check and the Place order button into view, including the checkout panel that scrolls on its own, and repeats this every 15 seconds.
3. It waits up to `CLOUDFLARE_MANUAL_MINUTES` (default 5). The dashboard's maximum runtime includes two such waits in Visible mode; invisible runs keep the short limit. **Stop** works during the wait: nothing is ordered and the cart item the test added is removed.
4. The check counts as done only when the Place order button is really **visible, enabled and clickable** (a trial click, which clicks nothing). The widget disappearing is not enough.
5. If the button stays disabled, the report names why: the check not completed or failed (`BLOCKED – Human verification required`), or the empty/invalid required checkout fields it found, or "reason unknown". The button is never force-enabled.
6. The report shows separate statuses: session, discovery, eligibility, cart total, COD payment selection, Cloudflare verification (`NOT REQUIRED` when no check is shown), Place order button, order placement, cancellation.
