# Cloudflare, Turnstile and authorized staging access

AsureMart's staging sign-in sits behind Cloudflare. This tool **never bypasses** it: no solving, no token or cookie changes, no browser disguises, no proxies, no stealth plugins, no automatic retries.
A person signs in; the tool only reads the result.

## What was observed (real site, read-only, nothing clicked or submitted)
| Observation | Result |
|---|---|
| Sign-in page load, Playwright Chromium (visible), headless Chromium and installed Chrome launched by Playwright | Same page in all three: "Send code" button, no visible challenge. Cloudflare's Turnstile script loads and its background check requests succeed |
| `navigator.webdriver` | **`true` in every browser Playwright launches** (Playwright starts browsers with an automation flag) |
| The same Chrome started normally (no automation flag, fresh temporary profile) and only attached to for reading | `navigator.webdriver = false`, normal user agent |
| "Complete the security check, then try again." | Appears after the e-mail form is submitted, when the site's invisible Turnstile has not produced a token. That step needs a person, so it was not exercised |

Conclusion: the sign-in page itself loads for the automation browser; the security check that follows the "Send code" button is the part Cloudflare is judging, and an automation-flagged browser is the most likely reason it is not accepted. This is why you may see the challenge again and again in the Playwright window while your normal browser signs in without trouble.

## What to do (in this order)
1. **Sign in yourself in the test browser.** Being signed in in your everyday Chrome/Edge does not carry over: the test browser is separate and starts empty.
   ```
   node scripts/save-session.mjs https://pp.asuremart.com session-1.json
   ```
   A visible Playwright window opens. You enter your e-mail, complete the security check if it appears, and type the code from your own e-mail. The tool only watches (it never clicks, refreshes or retries) and saves the session **only after the real orders page confirms you are signed in**. The exact path is printed (`sessions\session-1.json`).
2. **Check it:** `node scripts/check-session.mjs https://pp.asuremart.com session-1.json` -> one of `SIGNED_IN`, `SIGN_IN_REQUIRED`, `SESSION_INVALID`, `CLOUDFLARE_BLOCKED`, `SESSION_EXPIRED`, `NOT_VERIFIED`. A file that merely exists is never reported as valid.
3. **If Cloudflare keeps blocking the Playwright browser, stop.** Do not keep retrying and do not try to get around it. Ask AsureMart for authorized staging access (below).
4. *Optional, your choice:* `--attach` opens a separate normal Chrome window with a brand-new empty profile instead of a Playwright window; you sign in there and the tool reads the session afterwards. It is not a Cloudflare bypass and it may still be challenged, and a Cloudflare clearance is tied to the browser and network it was issued to, so a saved session can still be challenged when the automated test replays it. If that happens, stop and use authorized access.

## Ask AsureMart support / admin for authorized staging access
Send them (no secrets needed):
- The **public IP address** of the test machine(s) (visit any "what is my IP" page from that machine).
- That the traffic is **authorized load/functional testing of pp.asuremart.com staging** using an approved test account, 1 user to start, no payments (Cash on Delivery test orders only, cancelled afterwards).
- A request for a Cloudflare **WAF custom rule or IP Access rule that skips the security check for those IPs on staging**, or any equivalent staging-only allowance they prefer (for example a staging test account exempt from Turnstile).
- The time window of the tests.

When they confirm, run the check again. Do not work around the challenge in the meantime.

## Safety notes
- **Your normal browser is never touched.** Neither sign-in mode reads, copies or extracts cookies, passwords or sessions from your everyday Chrome/Edge. The default mode signs in inside a Playwright window; `--attach` opens a separate Chrome with a brand-new empty profile. Being signed in in your normal browser does not sign in either of them.
- Attach mode opens a debugging port on `127.0.0.1` only, for the few minutes the command runs, with a throw-away profile (none of your personal browsing data). It is closed and deleted when the command ends.
- Session files are treated like passwords: git-ignored, never printed, never shown in the dashboard or reports. Delete them after the test.
- Never share a session file, cookie, token or e-mailed code with anyone, including in chat.
