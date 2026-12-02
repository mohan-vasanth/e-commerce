# Distributed browser testing on separate Windows machines

One **dashboard** (this app, on one machine) controls any number of **workers** (other Windows PCs). Each worker launches its own real Chromium browsers and reports what really happened. More machines = more real browsers you can run safely at the same time.

```
                       +--------------------+
   you (browser) ----> |  DASHBOARD  :3001  |   decides, schedules, shows everything
                       +----+----------+----+
        HTTP + token        |          |        HTTP + token   (private network / VPN only)
                  +---------v--+   +---v----------+
                  | WORKER 1   |   | WORKER 2     |  ...   each runs its own Chromium browsers
                  |   :4001    |   |   :4001      |
                  +-----+------+   +------+-------+
                        |  HTTPS to the website under test (staging only)
```

Nothing is verified until you run it on your own machines: the automated tests start several real worker processes on one PC, never on separate physical machines.

---

## 1. Requirements

### Every worker machine
| Item | Requirement |
|---|---|
| Windows | 10 / 11 or Server 2019+, 64-bit |
| Node.js | 20 or newer (this project was built on Node 26) |
| Memory | about **300 MB per shopping browser** (200 MB for plain login tests) plus 1 GB kept free for Windows. 16 GB free for browsers is roughly 45 shopping browsers. The worker measures its own free memory and refuses to promise more than it can host |
| CPU | up to 12 browsers per CPU core, but memory is normally the limit |
| Disk | about 1.5 GB (Node packages + Chromium + video encoder) |
| Network | a **fixed address** (DHCP reservation or static IP), TCP port **4001** reachable **from the dashboard machine only**, and outbound HTTPS to the staging website |
| Power | set Windows to never sleep while plugged in (`powercfg /change standby-timeout-ac 0`) |
| Same code | every machine runs the same version of this project (same git commit or same zip) |

### The dashboard machine
Everything the dashboard already needs, plus network access to each worker's `IP:4001`. It also runs a browser for you to view it.

### Information to collect first
| Worker | IP address | Free RAM (GB) | Token file |
|---|---|---|---|
| worker-1 | 192.168.1.21 | | `C:\loadtest\worker.token` |
| worker-2 | 192.168.1.22 | | `C:\loadtest\worker.token` |

Also note the **dashboard machine's IP** (`ipconfig`), used for the firewall rule below.

---

## 2. Step by step: set up one worker (repeat on every worker machine)

Open **PowerShell as Administrator** unless a step says otherwise.

**1. Install Node.js**
```powershell
winget install OpenJS.NodeJS.LTS
# close and reopen PowerShell, then check:
node --version
```

**2. Put the project on the machine.** Use `git clone <your repository>` or copy the project folder. The worker needs only the `worker\` and `lib\` folders, `package.json` and `package-lock.json`, but copying everything is fine. **Do not copy a `.env` file, session files or `data\` from the dashboard machine.**
```powershell
cd C:\loadtest-admin          # wherever you put it
npm install --omit=dev
```

**3. Install Chromium** (and the video encoder used for live view). Using a fixed folder means a scheduled task or another Windows user finds the same browsers:
```powershell
setx /M PLAYWRIGHT_BROWSERS_PATH C:\loadtest\browsers
$env:PLAYWRIGHT_BROWSERS_PATH = 'C:\loadtest\browsers'
npx playwright install chromium
```

**4. Create this worker's access token** (a long random secret, different for every worker):
```powershell
New-Item -ItemType Directory C:\loadtest -Force | Out-Null
[Convert]::ToBase64String((1..32 | % { [byte](Get-Random -Max 256) })) | Set-Content C:\loadtest\worker.token -NoNewline
icacls C:\loadtest\worker.token /inheritance:r /grant:r "${env:USERNAME}:(R)" "SYSTEM:(R)" "Administrators:(R)"
```
Now carry the token to the dashboard machine **without** email, chat, screenshots or git: type it by hand, or copy it with a USB stick or an encrypted password manager. Show it only when you need to copy it: `Get-Content C:\loadtest\worker.token`.

**5. Open the firewall for the dashboard machine only** (replace `192.168.1.10` with the dashboard's IP):
```powershell
New-NetFirewallRule -DisplayName "LoadTest worker" -Direction Inbound -Protocol TCP -LocalPort 4001 `
  -RemoteAddress 192.168.1.10 -Action Allow -Profile Private,Domain
```
If Windows classifies your network as *Public*, change it to Private first (Settings > Network) or add `Public` to `-Profile`.

**6. Start the worker.** This reads the token from the protected file, so it never appears on the command line or in shell history:
```powershell
cd C:\loadtest-admin
powershell -ExecutionPolicy Bypass -File scripts\start-worker.ps1 -AllowedHosts pp.asuremart.com
```
- `-AllowedHosts` is the list of websites this worker will ever open. Set it to your staging host.
- `-MaxSessions 20` (optional) lowers the browser limit below what the machine reports.
- `-BindAddress 192.168.1.21` (optional) listens only on that network card.
- The worker refuses to start on the network with a token shorter than 24 characters.

You should see `Starting LoadTest worker on 0.0.0.0:4001`. Leave the window open for a first test.

**7. (Optional) Start it automatically at logon**
```powershell
$a = New-ScheduledTaskAction -Execute powershell.exe -WorkingDirectory C:\loadtest-admin `
  -Argument '-NoProfile -ExecutionPolicy Bypass -File scripts\start-worker.ps1 -AllowedHosts pp.asuremart.com'
$t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName "LoadTest worker" -Action $a -Trigger $t -User $env:USERNAME -RunLevel Limited
```
Visible-window mode ("headed") needs someone logged in; invisible browsers (the default) do not.

---

## 3. Set up the dashboard machine

**1. Create a private `.env` file** in the project folder (it is git-ignored, never commit it). Start from `.env.example`:
```
JWT_SECRET=<long random string>
ADMIN_USER=admin
ADMIN_PASSWORD=<strong password>
ALLOWED_TARGET_HOSTS=pp.asuremart.com
WORKER_URLS=http://192.168.1.21:4001,http://192.168.1.22:4001
WORKER_TOKENS=<token of worker-1>,<token of worker-2>
```
`WORKER_TOKENS` lists one token per worker in the same order as `WORKER_URLS` (recommended: if one machine is compromised only its token is exposed). Alternatively use one `WORKER_TOKEN=` for all workers.

Restrict the file to your own Windows account:
```powershell
icacls .env /inheritance:r /grant:r "${env:USERNAME}:(R,W)"
```

**2. Start the dashboard reading that file** (`npm start` does not read `.env`, this command does):
```powershell
npm run build
node --env-file=.env server/index.js
```

---

## 4. Verify connectivity and Chromium

On the dashboard machine, with the workers running:
```powershell
node --env-file=.env scripts/check-workers.mjs
```
For each worker it checks, and prints PASS / WARN / FAIL for: network reachability and latency, token accepted, a **wrong token is refused**, Chromium installed, live-video encoder, machine name, CPUs, free memory, current CPU/RAM, and how many browsers it can safely start now. It never prints a token. Example of a healthy worker:
```
== worker-1  http://192.168.1.21:4001
   PASS  network reachable in 3 ms
   PASS  token accepted
   PASS  wrong token is refused (401)
   PASS  Chromium installed
   PASS  live video (ffmpeg) available
   INFO  host LAB-PC-01 (win32 x64), 8 CPUs, 11200 MB free of 16000 MB, CPU 6%, RAM 31%
   PASS  safe capacity: 33 browsers can be started now
```

| Message | Cause and fix |
|---|---|
| `cannot reach the worker (ECONNREFUSED / ETIMEDOUT)` | Worker not running, wrong IP/port, firewall rule missing or for the wrong IP, different network. Test: `Test-NetConnection 192.168.1.21 -Port 4001` |
| `token rejected` | The token in `.env` (for that position in `WORKER_TOKENS`) differs from the worker's `worker.token` |
| `a WRONG token was not refused` | You are not talking to a LoadTest worker, or an old version of it. Update the worker |
| `Chromium installed` FAIL | Run step 3 on that worker. If you use a scheduled task, make sure `PLAYWRIGHT_BROWSERS_PATH` is set machine-wide |
| `live video (ffmpeg)` WARN | Live view uses screenshots instead. Re-run `npx playwright install chromium` |
| `NOT usable - overloaded / busy / no safe capacity` | The machine is at 95% CPU or RAM, is running another test, or has too little free memory. Close other programs |

---

## 5. Use it in the dashboard

1. Sign in. The **Browser workers** panel on the Quick test page shows every machine live (refreshing every 5 seconds): health, CPU, RAM, **free browser slots**, active users, Chromium, live video and latency, plus the reason when a worker cannot be used.
2. Open **Advanced options** (Quick test) or **Advanced setup > Test setup** and pick **Several machines**. The option appears only when `WORKER_URLS` is set.
3. Start the test. Before anything launches, the dashboard checks every worker again:
   - Only **healthy** workers receive browsers; users are spread in proportion to each worker's free slots.
   - The run starts only if the healthy workers can together host **every** requested browser. Otherwise you get the exact reason and **no browser is started**.
   - A down worker is skipped, with a warning, if the others have enough room.
4. While it runs, the **Browser workers** table shows per machine: status, users (now / limit), browsers, open pages, CPU, RAM, HTTP requests, journeys ok/failed and time since its last report. Live video, screenshots, journey steps and the API monitor work for sessions on every worker. The big totals are the sum of the machines.
5. Reports, recordings and evidence from all workers are collected into the one report.

### How many users can I run?
Look at **Free browser slots** in the panel: that is the number the workers will really accept. For example, 10 users need at least 10 free slots across healthy workers, and 100 users need at least 100. Do not start those tests until the panel shows enough slots; the dashboard refuses them anyway. Rough planning: slots = (free MB - 1024) / 300 per machine. Start small (3 users), then 10, then larger, and read each result before going up.

---

## 6. Secrets: what to protect and what never to commit

| Secret | Where it lives | Rules |
|---|---|---|
| Worker token (one per worker) | `C:\loadtest\worker.token` on the worker (read-only for you, SYSTEM, Administrators); in `.env` on the dashboard | Never on a command line, in chat, in email, in a screenshot, or in git. The dashboard never shows or logs it |
| Admin password, `JWT_SECRET` | `.env` on the dashboard | Strong, unique, never committed |
| Saved sign-in sessions (`session*.json`), account CSVs | Only on the machine you start the test from | Treat like passwords; delete after the test |

`.gitignore` in this project already excludes `.env`, `*.token`, `session*.json`, `accounts*.csv`, `data/`, logs and `node_modules/`. **A `.gitignore` does not remove files that were already committed.** In the original repository `node_modules/` and `data/loadtest.db` are already tracked. Before pushing to GitHub:
```powershell
git status                                   # nothing secret should be listed
git rm -r --cached loadtest-admin/node_modules loadtest-admin/data   # stop tracking them (files stay on disk)
git commit -m "Stop tracking dependencies and local data"
git log --all -S"WORKER_TOKEN" --oneline     # make sure no token was ever committed
```
If a token was ever committed, pasted or screenshotted: generate a new one, update the worker's `worker.token` and the dashboard's `.env`, restart both. Deleting the commit is not enough.

Network safety:
- Traffic between dashboard and workers is plain HTTP carrying the token in a header. On a private, trusted LAN with the firewall rule above that is acceptable. Across any untrusted network (Wi-Fi shared with others, the internet, a cloud), put them on a **VPN** (for example WireGuard or Tailscale) or behind a TLS reverse proxy, and use the VPN addresses in `WORKER_URLS`. `check-workers` warns about plain `http://` to non-private addresses.
- The firewall rule should allow only the dashboard's IP. Never expose port 4001 to the internet.
- `-AllowedHosts` on every worker means a stolen token still cannot make the worker open arbitrary websites.

---

## 7. What happens when a worker disconnects

The dashboard asks every worker for news once per second.

| Situation | What you see | What happens |
|---|---|---|
| Network blips for a few seconds | Worker status **degraded**, "missed polls" counter | Nothing is lost or double-counted: the next successful read continues from where it stopped |
| Worker unreachable for 5 polls in a row (about 5 seconds if connections are refused; up to about 45 seconds if the network silently drops packets) | Worker status **lost**; the run ends as **failed** with "a worker was lost" | Results from the other workers and from before the loss are kept and reported. The lost worker's own browsers carry on until their scheduled end and then close by themselves |
| Worker comes back | The panel shows **healthy** again once its own run has ended | It can be used in the next test. A lost run cannot be re-attached; start a new one |
| Worker program restarted during a run | Treated as lost | The restarted worker is idle and healthy again afterwards |
| Stop testing | Browsers on every reachable worker are stopped | Partial results are saved, the run lock is released |

---

## 8. Troubleshooting checklist

1. `Test-NetConnection <worker-ip> -Port 4001` from the dashboard machine shows `TcpTestSucceeded : True`?
2. `node --env-file=.env scripts/check-workers.mjs` is all PASS?
3. The Browser workers panel shows every worker **healthy** with free slots?
4. Is the website host in `ALLOWED_TARGET_HOSTS` (dashboard) **and** `-AllowedHosts` (worker)?
5. Only one test can run at a time, and a worker running another test is *busy*.

## 9. What has and has not been verified
Verified by the automated suite, using several real worker processes and real Chromium on one PC: capacity refusal, skipping a down worker, per-worker tokens, wrong-token refusal, per-worker CPU/RAM/browsers/requests/journeys, combined totals without duplicates or gaps, live video, screenshots, recordings, reports and the API monitor for sessions on remote workers, and short and long disconnections with reconnection.

**Not yet verified:** operation across physically separate Windows machines on your network (firewall, latency, antivirus), and any run with 10, 100 or more users. Those results exist only after you run them with enough workers.
