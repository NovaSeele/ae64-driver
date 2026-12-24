# EverDriver Switch Runner (`server/switch-runner`)

Small Node 22 unix-socket service (single dependency: `playwright-core` `1.65.1`) that opens a keyboard maker's web page in headless Chromium with a stand-in WebHID keyboard and returns the switch list the page loads.

## Socket protocol

- Default socket: `/run/switch-runner/runner.sock` (`SWR_SOCKET`), mode `0660`, owned by `switch-runner:switch-runner`.
- One connection = one job. Send one `\n`-terminated JSON line (at most 4 KB) with exact keys `{ "board": "<8 hex>", "vidPid": "<8 hex>" }` and keep the sending side open until the reply line arrives. Boards `0030000d` and `0030000a` (AE64 Max and Pro, whose list ships with the app) are answered `bad_request` immediately with no browser or child process started.
- Reply is one `\n`-terminated JSON line: `{ "ok": true, "kind", "from", "rows" }` or `{ "ok": false, "reason" }` (`bad_request`, `busy`, `maker_refused`, `maker_has_none`, `wrong_board`, `timeout`, `failed`), after which the runner closes the connection.
- Closing the connection or half-closing the sending side (e.g. `shutdown(SHUT_WR)` / `socket.end()`) counts as the caller going away, cancelling the job and killing its processes; callers must keep their sending side open until they receive the reply line.
- No line within 5 s closes the connection.
- Journal log lines: `swr: start board=<board> vidPid=<vidPid>`, then an end line:
  - `swr: end board=<board> ok rows=<n> page=<p> clicks=<c> start=<t1>,<t2>,<t3>[ spare=<t1>,<t2>,<t3>] ms=<ms>`
  - `swr: end board=<board> reason=<reason> page=<p> clicks=<c> start=<t1>,<t2>,<t3>[ spare=<t1>,<t2>,<t3>] ms=<ms>`
  - `swr: end board=<board> reason=failed at=<stage>[ page=...] ms=<ms>` where `<stage>` is one of `temp`, `spawn`, `load`, `launch`, `open`, `page`, `result`, `abort`.
  - Progress fields stand after `rows=`/`reason=`/`at=` and before `ms=`: `page` is `start`, `spare`, or `-` (none opened); `clicks` is all clicks tried across both pages; `start=` and `spare=` hold `<first-commit>,<first-click>,<list-answered>` in ms since the visit started (`-` for steps that never happened), and `spare=` appears only if the spare page was opened. Jobs that end before any progress (`temp`, `spawn`, `load`, `launch`) omit these fields; killed timeouts keep the last progress sent over IPC. Neither `at=<stage>` nor the progress fields appear in the socket answer, and no error message, URL, or page text is ever logged.

## Files

- `server.mjs` — unix socket entry point and clean `SIGTERM` shutdown.
- `job.mjs` — per-job child process (the only file that loads `playwright-core`).
- `config.mjs` — frozen production constants: `v2-dev.xsyd.top/connect` first, `hub.xsyd.top/` spare, 150 s job deadline, 148 s visit timeout, 30 s no-click spare switch, 75 s spare switch, 30 s goto timeout, 20 s empty wait, 30 s click cooldown, 2 s click retry, 10 s click timeout, 5 s loop read timeout, 15 s baseline read timeout, 1000 MB memory floor.
- `lib/protocol.mjs` — `parseRequest` (including refused shipped boards), `cleanResult`, and `cleanProgress`.
- `lib/runner.mjs` — single-slot runner, `/proc/meminfo` `MemAvailable` gate (1000 MB), 0700 temp folder, 150 s deadline, socket server.
- `lib/kill.mjs` — kills all job processes (Linux systemd cgroup or `/proc/*/stat` tree; Windows `taskkill` in tests).
- `lib/visit.mjs` — Chromium sandboxed visit, host/path blocking, WebSocket/SW blocking, baseline check, reader evaluation.
- `lib/standin.src.js`, `lib/standin-table.json` — plain WebHID stand-in and static read replies generated from `MockTransport({ seed: 'pro' })`.
- `make-table.mjs` — dev-only generator for `lib/standin-table.json` (not deployed).
- `pack.mjs` — packs the deployable files into an empty folder, copying `src/swl/bookmark.src.js` as `lib/reader.src.js`.
- `switch-runner.service`, `apparmor/everdriver-switch-runner` — hardened systemd unit (`MemoryMax=600M`, `CPUQuota=300%`, `CPUWeight=20`) and Ubuntu 24.04 AppArmor profile.

## Install steps (Ubuntu 24.04 x86_64)

### 1. Check upstream DNS before starting

`switch-runner.service` blocks `localhost` and private networks (`IPAddressDeny`) and bind-mounts `/run/systemd/resolve/resolv.conf` over `/etc/resolv.conf` so Chromium bypasses Ubuntu's `127.0.0.53` stub. Verify the nameservers there are public IP addresses (not `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, or `fc00::/7`):

```sh
cat /run/systemd/resolve/resolv.conf
```

If your host only has a private upstream resolver, either configure public DNS servers in `systemd-resolved` or add explicit `IPAddressAllow=<dns-ip>/32` lines before enabling the unit.

### 2. Pack and copy the service files

From the repository checkout, pack into a temporary folder and make a tarball with its SHA-256 checksum:

```sh
rm -rf /tmp/switch-runner-pkg /tmp/switch-runner-pkg.tar.gz
node server/switch-runner/pack.mjs /tmp/switch-runner-pkg
tar -czf /tmp/switch-runner-pkg.tar.gz -C /tmp/switch-runner-pkg .
sha256sum /tmp/switch-runner-pkg.tar.gz
```

Copy `/tmp/switch-runner-pkg.tar.gz` to the server, check `sha256sum` matches, create the `switch-runner` user, and unpack into `/opt/everdriver/switch-runner` (do not touch `keyboard-info` yet; adding `keyboard-info` to the `switch-runner` group comes later with part A when wiring the API):

```sh
sha256sum /tmp/switch-runner-pkg.tar.gz
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin switch-runner
sudo install -d -m 0750 -o root -g switch-runner /opt/everdriver/switch-runner
sudo tar -xzf /tmp/switch-runner-pkg.tar.gz --no-same-owner --no-same-permissions -C /opt/everdriver/switch-runner
rm -f /tmp/switch-runner-pkg.tar.gz
```

### 3. Install `playwright-core`, Chromium headless shell, and Ubuntu 24.04 shared libraries

Only the 11 missing Ubuntu 24.04 packages for `playwright-core 1.65.1` (`chromium-headless-shell`, revision `1255`) are named. The other Chromium shared libraries (`libasound2t64`, `libcups2t64`, `libdbus-1-3`, `libdrm2`, `libglib2.0-0t64`, `libnspr4`, `libnss3`, `libx11-6`, `libxcb1`, `libxext6`, `libxkbcommon0`, `libfontconfig1`, `libfreetype6`) are already installed on Ubuntu 24.04; naming them would upgrade `glib`, which other programs on the server use.

Simulate first and confirm `0 upgraded` before installing:

```sh
sudo apt-get update
sudo apt-get install -s --no-install-recommends \
  libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 \
  libgbm1 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 fonts-liberation
```

Expect `0 upgraded` (and `0 to remove`). Then install the exact same 11 packages:

```sh
sudo apt-get install -y --no-install-recommends \
  libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 \
  libgbm1 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 fonts-liberation
```

Install the pinned `playwright-core` package and ONLY `chromium-headless-shell` into `/opt/everdriver/switch-runner/browsers`:

```sh
cd /opt/everdriver/switch-runner
sudo npm ci --omit=dev --ignore-scripts
sudo PLAYWRIGHT_BROWSERS_PATH=/opt/everdriver/switch-runner/browsers \
  ./node_modules/.bin/playwright-core install chromium-headless-shell
```

Verify the binary path, linked libraries, and total size (must stay under 500 MB):

```sh
ls -l /opt/everdriver/switch-runner/browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell
ldd /opt/everdriver/switch-runner/browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell | grep 'not found' || echo "all shared libraries resolved"
du -sh /opt/everdriver/switch-runner /opt/everdriver/switch-runner/browsers
```

Lock down ownership and permissions:

```sh
sudo chown -R root:switch-runner /opt/everdriver/switch-runner
sudo chmod -R u+rwX,g+rX,g-w,o-rwx /opt/everdriver/switch-runner
```

### 4. Install the AppArmor profile (sandbox stays on)

Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns = 1`. Keep that sysctl at `1`; load the single-binary AppArmor profile so Chromium's own sandbox can create its user namespace:

```sh
sudo cp /opt/everdriver/switch-runner/apparmor/everdriver-switch-runner /etc/apparmor.d/everdriver-switch-runner
sudo apparmor_parser -r /etc/apparmor.d/everdriver-switch-runner
sudo aa-status | grep everdriver-switch-runner
sysctl kernel.apparmor_restrict_unprivileged_userns
```

Expect `everdriver-switch-runner` in `aa-status` and `kernel.apparmor_restrict_unprivileged_userns = 1`.

### 5. Install and start the systemd unit

Start the unit first; enable it only after the checks and trial visit pass:

```sh
sudo cp /opt/everdriver/switch-runner/switch-runner.service /etc/systemd/system/switch-runner.service
sudo systemctl daemon-reload
sudo systemctl start switch-runner.service
sudo systemctl status switch-runner.service
```

After the trial passes, enable at boot with `sudo systemctl enable switch-runner.service`.

### 6. Checks

1. Socket permissions and group access:
   ```sh
   ls -la /run/switch-runner/
   ```
   Expect `/run/switch-runner` `0750 switch-runner:switch-runner` and `runner.sock` `0660 switch-runner:switch-runner`.
2. Protocol sanity check as `switch-runner` (or `keyboard-info` once part A adds it to the `switch-runner` group; starts no browser, expects `{"ok":false,"reason":"bad_request"}`, and keeps the sending side open until the reply arrives):
   ```sh
   sudo runuser -u switch-runner -- /usr/bin/node --input-type=module <<'EOF'
   import { createConnection } from 'node:net';
   const s = createConnection('/run/switch-runner/runner.sock');
   let out = '';
   s.on('data', (c) => { out += c; });
   s.on('end', () => process.stdout.write(out));
   s.on('connect', () => s.write('{}\n'));
   EOF
   ```
3. Unit hardening score:
   ```sh
   systemd-analyze security switch-runner.service --no-pager | tail -n 15
   ```
4. Confirm AppArmor profile attachment during a visit (while a job runs):
   ```sh
   ps -efZ | grep chrome-headless-shell
   ```
   Expect the `everdriver-switch-runner` label on the `chrome-headless-shell` process, and zero surviving `chrome-headless-shell` processes after the job finishes.
5. Check memory and restart count:
   ```sh
   systemctl show -p MemoryCurrent -p NRestarts switch-runner.service
   journalctl -u switch-runner.service -n 30 --no-pager
   ```

## Local tests

Vitest (no browser needed):

```sh
npx vitest run tests/swr- --maxWorkers=4
```

Real browser tests against the local fake maker (`*.localhost`, no outside network):

```sh
SWR_PLAYWRIGHT=/path/to/playwright-core SWR_CHROMIUM=/path/to/chrome-headless-shell \
  node --test server/switch-runner/test/browser.test.mjs
```

## Rollback

Stop and remove the unit, AppArmor profile, folder, and user:

```sh
sudo systemctl disable --now switch-runner.service 2>/dev/null || sudo systemctl stop switch-runner.service 2>/dev/null || true
sudo rm -f /etc/systemd/system/switch-runner.service
sudo systemctl daemon-reload
sudo apparmor_parser -R /etc/apparmor.d/everdriver-switch-runner 2>/dev/null || true
sudo rm -f /etc/apparmor.d/everdriver-switch-runner
sudo rm -rf /opt/everdriver/switch-runner
sudo userdel switch-runner
getent group switch-runner && sudo groupdel switch-runner || true
```

To remove only the apt packages newly installed in step 3, read the exact `Install:` list from `/var/log/apt/history.log`, simulate with `apt-get purge -s` first, and never run `apt-get autoremove` without reviewing every package it would remove. `kernel.apparmor_restrict_unprivileged_userns` remains `1`.
