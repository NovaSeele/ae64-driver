# EverDriver Switch Runner (`server/switch-runner`)

Small Node 22 unix-socket service (single dependency: `playwright-core` `1.65.1`) that opens a keyboard maker's web page in headless Chromium with a stand-in WebHID keyboard and returns the switch list the page loads.

## Socket protocol

- Default socket: `/run/switch-runner/runner.sock` (`SWR_SOCKET`), mode `0660`, owned by `switch-runner:switch-runner`.
- One connection = one job. Send one `\n`-terminated JSON line (at most 4 KB) with exact keys `{ "board": "<8 hex>", "vidPid": "<8 hex>", "axisList": null | number[] }` and keep the sending side open until the reply line arrives.
- Reply is one `\n`-terminated JSON line: `{ "ok": true, "kind", "from", "rows" }` or `{ "ok": false, "reason" }` (`bad_request`, `busy`, `maker_refused`, `maker_has_none`, `wrong_board`, `timeout`, `failed`), after which the runner closes the connection.
- Closing the connection or half-closing the sending side (e.g. `shutdown(SHUT_WR)` / `socket.end()`) counts as the caller going away, cancelling the job and killing its processes; callers must keep their sending side open until they receive the reply line.
- No line within 5 s closes the connection.

## Files

- `server.mjs` — unix socket entry point and clean `SIGTERM` shutdown.
- `job.mjs` — per-job child process (the only file that loads `playwright-core`).
- `config.mjs` — frozen production constants (URLs, allowed origins, timeouts, memory floor).
- `lib/protocol.mjs` — `parseRequest` and `cleanResult`.
- `lib/runner.mjs` — single-slot runner, `/proc/meminfo` `MemAvailable` gate (1000 MB), 0700 temp folder, 60 s deadline, socket server.
- `lib/kill.mjs` — kills all job processes (Linux systemd cgroup or `/proc/*/stat` tree; Windows `taskkill` in tests).
- `lib/visit.mjs` — Chromium sandboxed visit, host/path blocking, WebSocket/SW blocking, baseline check, reader evaluation.
- `lib/standin.src.js`, `lib/standin-table.json` — plain WebHID stand-in and static read replies generated from `MockTransport({ seed: 'pro' })`.
- `make-table.mjs` — dev-only generator for `lib/standin-table.json` (not deployed).
- `pack.mjs` — packs the deployable files into an empty folder, copying `src/swl/bookmark.src.js` as `lib/reader.src.js`.
- `switch-runner.service`, `apparmor/everdriver-switch-runner` — hardened systemd unit and Ubuntu 24.04 AppArmor profile.

## Install steps (Ubuntu 24.04 x86_64)

### 1. Check upstream DNS before starting

`switch-runner.service` blocks `localhost` and private networks (`IPAddressDeny`) and bind-mounts `/run/systemd/resolve/resolv.conf` over `/etc/resolv.conf` so Chromium bypasses Ubuntu's `127.0.0.53` stub. Verify the nameservers there are public IP addresses (not `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, or `fc00::/7`):

```sh
cat /run/systemd/resolve/resolv.conf
```

If your host only has a private upstream resolver, either configure public DNS servers in `systemd-resolved` or add explicit `IPAddressAllow=<dns-ip>/32` lines before enabling the unit.

### 2. Pack and copy the service files

From the repository checkout:

```sh
rm -rf /tmp/switch-runner-pkg
node server/switch-runner/pack.mjs /tmp/switch-runner-pkg
```

On the server:

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin switch-runner
sudo usermod -aG switch-runner keyboard-info
sudo mkdir -p /opt/everdriver/switch-runner
sudo cp -r /tmp/switch-runner-pkg/. /opt/everdriver/switch-runner/
```

### 3. Install `playwright-core`, Chromium headless shell, and Ubuntu 24.04 shared libraries

The exact Ubuntu 24.04 shared libraries required by `playwright-core 1.65.1` (`chromium-headless-shell`, revision `1255`) are:

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
  libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 \
  libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
  libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  libfontconfig1 libfreetype6 fonts-liberation
```

Install the pinned `playwright-core` package and ONLY `chromium-headless-shell` into `/opt/everdriver/switch-runner/browsers`:

```sh
cd /opt/everdriver/switch-runner
sudo npm ci --omit=dev --ignore-scripts
sudo PLAYWRIGHT_BROWSERS_PATH=/opt/everdriver/switch-runner/browsers \
  ./node_modules/.bin/playwright-core install chromium-headless-shell
```

Verify the binary path and total size (must stay under 500 MB):

```sh
ls -l /opt/everdriver/switch-runner/browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell
du -sh /opt/everdriver/switch-runner/browsers
```

Lock down ownership and permissions:

```sh
sudo chown -R root:switch-runner /opt/everdriver/switch-runner
sudo chmod -R o-rwx /opt/everdriver/switch-runner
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

```sh
sudo cp /opt/everdriver/switch-runner/switch-runner.service /etc/systemd/system/switch-runner.service
sudo systemctl daemon-reload
sudo systemctl enable --now switch-runner.service
sudo systemctl status switch-runner.service
```

### 6. Checks

1. Socket permissions and group access:
   ```sh
   ls -la /run/switch-runner/
   ```
   Expect `/run/switch-runner` `0750 switch-runner:switch-runner` and `runner.sock` `0660 switch-runner:switch-runner`.
2. Protocol sanity check (no browser started, expects `{"ok":false,"reason":"bad_request"}`; the `sleep 1` keeps the sending side open because some `nc` builds half-close at EOF, which the runner treats as the caller going away):
   ```sh
   (printf '{}\n'; sleep 1) | sudo -u keyboard-info nc -U /run/switch-runner/runner.sock
   ```
3. Confirm AppArmor profile attachment during a visit (while a job runs):
   ```sh
   ps -efZ | grep chrome-headless-shell
   ```
   Expect the `everdriver-switch-runner` label on the `chrome-headless-shell` process, and zero surviving `chrome-headless-shell` processes after the job finishes.
4. Check memory and restart count:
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

```sh
sudo systemctl disable --now switch-runner.service
sudo rm -f /etc/systemd/system/switch-runner.service
sudo systemctl daemon-reload
sudo apparmor_parser -R /etc/apparmor.d/everdriver-switch-runner
sudo rm -f /etc/apparmor.d/everdriver-switch-runner
```

`kernel.apparmor_restrict_unprivileged_userns` remains `1`.
