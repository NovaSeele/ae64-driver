# EverDriver Keyboard Info Service (`server/keyboard-info`)

Small Node 22 HTTP service (no npm packages, `node:sqlite`) on `127.0.0.1:8791` that serves:

- `POST /api/keyboard-info` — `kbi/1`, `everdriver.switch-list/1`, and `everdriver.switch-shape/1` reports.
- `GET /api/switch-lists/<board>-<vid><pid>` and `POST /api/switch-lists` — on-demand per-keyboard switch lists fetched via `server/switch-runner` over a unix socket.

## Schemas

All schemas share `POST /api/keyboard-info`, the 32 KB body cap, CORS allowlist, and per-address daily rate limit, told apart by the body's `schema` field:

- `kbi/1` — USB/HID keyboard info reports, stored in `keyboards` and `user_texts` (`200 {"ok":true,"verdict":...,"known":...}`).
- `everdriver.switch-list/1` — switch lists exported from the maker's page (`board`, `vidPid`, `kind`, `from`, `rows` of `[id, rangeUm, coefficient, name, group?, colour?]`), stored in `switch_reports` (`200 {"ok":true,"known":...}`). Deduplicated by `board + kind + rows` without colours and groups; the fullest version is kept.
- `everdriver.switch-shape/1` — Pinia store/field name outlines (`board`, `vidPid`, `kind`, `from`, `names`) when a maker page layout is not yet recognized, stored in `switch_reports` (`200 {"ok":true,"known":...}`).

`switch_reports` has its own daily new-entry cap (default 500/day, independent of `keyboards`) and shares the SQLite DB size cap (100 MB). Unknown or missing schemas are refused with `400 {"ok":false,"error":"invalid_report"}`.

## Files

- `server.mjs` — entry point (`127.0.0.1:8791`; env: `KBI_PORT`, `KBI_DB`, `SWL_FETCH`, `SWL_RUNNER_SOCKET`; clean `SIGTERM` shutdown).
- `lib/` — validation (`validate.mjs`), text cleaning (`sanitize.mjs`), verdict (`verdict.mjs`), per-address daily HMAC rate limit (`limits.mjs`), SQLite store (`store.mjs`), on-demand switch-list store and scheduler (`switch-lists.mjs`), switch-runner unix socket client (`runner-client.mjs`), HTTP app factory (`app.mjs`).
- `list.mjs` — read-only CLI inspector: default table, `--json <VID:PID>`, `--switches`, `--switches --json <board>`, `--lists`, `--lists --json <key>`, and `--lists-wanted` (sanitizes all output against control characters).
- `keyboard-info.service` — hardened systemd unit (`MemoryMax=160M`, `--max-old-space-size=48`, loopback + `AF_UNIX`, `SupplementaryGroups=switch-runner`, `Environment=SWL_FETCH=on`, no capabilities, `ProtectSystem=strict`, `StateDirectory=keyboard-info`).
- `nginx/kbi-http.conf`, `nginx/kbi-location.conf`, `nginx/swl-http.conf`, `nginx/swl-location.conf`, `nginx/NOTES.md` — nginx rate limiting, real-IP resolution, CORS-safe error pages, and location configs.

## Deploy order (DESIGN §10)

Keep this exact order. The service worker caches page response headers at fetch time, so `Permissions-Policy: usb=(self)` must be live on nginx **before** publishing the new web build.

### 1. Install and start the systemd service

1. Create the dedicated system user and install directory (example paths; adjust if needed):
   ```sh
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin keyboard-info
   sudo mkdir -p /opt/everdriver/keyboard-info
   sudo cp -r server/keyboard-info/server.mjs server/keyboard-info/list.mjs server/keyboard-info/lib /opt/everdriver/keyboard-info/
   sudo chown -R root:keyboard-info /opt/everdriver/keyboard-info
   sudo chmod -R o-rwx /opt/everdriver/keyboard-info
   ```
2. Install and enable the unit:
   ```sh
   sudo cp server/keyboard-info/keyboard-info.service /etc/systemd/system/keyboard-info.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now keyboard-info.service
   sudo systemctl status keyboard-info.service
   ```
3. Verify the local service responds (no Origin needed for curl health checks; does not write to the DB):
   ```sh
   curl -i -X OPTIONS http://127.0.0.1:8791/api/keyboard-info
   curl -i http://127.0.0.1:8791/api/keyboard-info
   ```
   Expect `204 No Content` for `OPTIONS` and `405 Method Not Allowed` with `{"ok":false,"error":"method_not_allowed"}` and `Cache-Control: no-store` for `GET`.
4. Measure the memory **before** nginx opens the path. Post a few thousand reports straight to the service (the address header is
   needed; `report.json` is any saved report), then read the peak:
   ```sh
   seq 3000 | xargs -P 32 -I{} sh -c 'curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:8791/api/keyboard-info \
     -H "Content-Type: application/json" -H "X-KBI-Addr: 198.18.$(({} / 250)).$(({} % 250))" --data-binary @report.json' | sort | uniq -c
   grep VmHWM /proc/$(systemctl show -p MainPID --value keyboard-info)/status
   systemctl show -p MemoryCurrent -p NRestarts keyboard-info
   ```
   All answers must be `200` (each post has its own address, because one address is refused after 30 a day, before its
   body is read). The peak must stay well below 160 MB
   and `NRestarts` must be 0. Then remove the test rows: stop the service, delete `/var/lib/keyboard-info/reports.sqlite*`
   (only on this first install, while there is no real report), start it again.

### 2. Update nginx and verify

Always start from a fresh copy of the live `/etc/nginx/sites-available/everdriver` file on the server.

1. Include `nginx/kbi-http.conf` in the nginx `http` context.
2. In `/etc/nginx/sites-available/everdriver`:
   - Change **every** `Permissions-Policy` header (server block and every `location` that repeats headers) from `usb=()` to `usb=(self)`.
   - Include `nginx/kbi-location.conf` inside the `server` block (it proxies directly to `http://127.0.0.1:8791` without keepalive), copying the site's server-level security headers into the marked blocks of `kbi-location.conf` and `@kbi_err_*`.
3. Test and reload nginx:
   ```sh
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. Required checks before moving to step 3:
   - Check `Permissions-Policy` contains `usb=(self)` on **both** `/` and `/index.html`:
     ```sh
     curl -sI https://everdriver.novaseele.com/ | grep -i permissions-policy
     curl -sI https://everdriver.novaseele.com/index.html | grep -i permissions-policy
     ```
   - Check `/api/keyboard-info` end-to-end health (returns `400 invalid_report` JSON without writing to SQLite, `Cache-Control: no-store`, and a single `Access-Control-Allow-Origin` for allowed origins):
     ```sh
     curl -i -X POST https://everdriver.novaseele.com/api/keyboard-info \
       -H 'Origin: https://everdriver.novaseele.com' \
       -H 'Content-Type: application/json' \
       -d '{}'
     ```
   - Check rate limiting with two separate client addresses: trigger `429` (`{"ok":false,"error":"rate_limited"}` + single CORS header + `Retry-After`) from address A (>6 rapid requests) and confirm address B is not affected.

### 3. Deploy the web build

Build and switch `/home/ae64max/current` to the new release folder (after confirming `usb=(self)` is live on both `/` and `/index.html`).

### 4. Build and publish the desktop release

Build and sign the desktop release from the same commit (signing password typed interactively by the maintainer only).

## Inspecting stored reports (read-only)

```sh
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --json 1CA6:300D
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --switches
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --switches --json 0030000d
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --lists
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --lists --json 00300009-1ca63009
sudo -u keyboard-info node /opt/everdriver/keyboard-info/list.mjs --db /var/lib/keyboard-info/reports.sqlite --lists-wanted
```

In `--switches`, `COUNT` is how often the same content came in, not how many people sent it.

## Deploy, rollback, and kill switch (`/api/switch-lists`)

### Deploy order

The `switch-runner` group **must exist before** installing or starting the updated `keyboard-info.service`; otherwise systemd fails to start it with `216/GROUP` because of `SupplementaryGroups=switch-runner`.

Keep this exact order:

1. **Runner (`server/switch-runner`)**: create the `switch-runner` system user/group, add `keyboard-info` to `switch-runner`, install AppArmor profile and `switch-runner.service`, and verify `/run/switch-runner/runner.sock` (`0660 switch-runner:switch-runner`).
2. **This service (`server/keyboard-info`)**: back up `/var/lib/keyboard-info/reports.sqlite`, copy `server.mjs`, `list.mjs`, and `lib/` into `/opt/everdriver/keyboard-info/`, install the updated `keyboard-info.service` (`RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `SupplementaryGroups=switch-runner`, `Environment=SWL_FETCH=on`), then `sudo systemctl daemon-reload && sudo systemctl restart keyboard-info.service`.
3. **nginx**: include `nginx/swl-http.conf` in `http { ... }` **after** `nginx/kbi-http.conf`, include `nginx/swl-location.conf` in the `server { ... }` block (copying server-level security headers without adding `Cache-Control` or `Access-Control-Allow-Origin`), then `sudo nginx -t && sudo systemctl reload nginx`.
4. **Web / desktop**: deploy the web build and desktop release.

### Switch off fetching without downtime (`SWL_FETCH=off`)

To stop all visits to the maker immediately while keeping `GET /api/switch-lists/<key>` serving already-stored lists:

```sh
sudo systemctl edit keyboard-info.service
```

Add:

```ini
[Service]
Environment=SWL_FETCH=off
```

Then restart:

```sh
sudo systemctl restart keyboard-info.service
```

While `SWL_FETCH=off` is active (or if `SWL_FETCH` is set to any unknown value other than `on`, which logs one warning line and defaults to `off` without stopping the service), `POST /api/switch-lists` answers `503 {"error":"off"}`, any previously queued or running jobs are marked `failed` (`off`), nothing is sent to `switch-runner`, and `GET /api/switch-lists/<key>` keeps serving stored lists. Remove the drop-in and restart to re-enable.

### Refresh and failure rules (`/api/switch-lists`)

- **30-day refresh:** A stored list older than 30 days is still served with `200` on `GET`; both `GET` (for keys that already have a stored list, never counted for the client address, at most once per 24 h per key regardless of outcome) and `POST` queue a background refresh subject to all service limits (`SWL_FETCH`, refusal stop, waiting times, 20 visits/day, 10 queued). Any failure to queue a `GET` refresh never changes the `200` `GET` answer.
- **`busy` / `unreachable` vs `no_answer`:** `unreachable` (connection never made, request line not sent) and `busy` did not visit the maker: they wait 5 min and do not count toward the 20 visits/day cap, the 30 s gap, or the 3 tries/day key limit. Any bad or missing reply after the request line was sent is recorded as `no_answer`, which counts as a visit, holds the 30 s gap, and waits 1 h (max 3/day). Runner replies using our own words (`unreachable`, `no_answer`, `invalid`) are rejected as `invalid` and counted.

### Rollback order (reverse of deploy)

1. **Web**: point `/home/ae64max/current` back to the previous release folder.
2. **nginx**: remove `swl-location.conf` and `swl-http.conf` includes, then `sudo nginx -t && sudo systemctl reload nginx`.
3. **This service**: restore the previous `server/keyboard-info` files and previous `keyboard-info.service` (without `SupplementaryGroups=switch-runner`), then `sudo systemctl daemon-reload && sudo systemctl restart keyboard-info.service`. The previous service ignores `switch_fetches`, `switch_visits`, and `switch_wanted` in the SQLite file.
4. **Runner**: disable and remove `switch-runner.service` and its AppArmor profile.

## Upgrade and rollback (switch schemas)

- **Order:** Upgrade this service **before** the web and desktop releases that send the switch schemas. The previous service answers them with `400 {"ok":false,"error":"invalid_report"}`, and the app then tells the user that the list was not sent.
- **Upgrade:** Back up `/var/lib/keyboard-info/reports.sqlite`, copy the updated `server.mjs`, `list.mjs`, and `lib/` files into `/opt/everdriver/keyboard-info/`, and restart `keyboard-info.service`. No nginx changes are needed. On startup, the service creates `switch_reports` (`CREATE TABLE IF NOT EXISTS`) without altering `keyboards` or `user_texts`.
- **Service rollback to previous release:** Copy the previous release's files back and restart `keyboard-info.service` against the same database. The previous code ignores `switch_reports`, continues serving and listing `kbi/1` reports normally, and refuses switch schemas with `400 {"ok":false,"error":"invalid_report"}`.

## Rollback

- **Web rollback:** Point `/home/ae64max/current` back to the previous release folder (e.g. `r152`). The `keyboard-info` service and nginx `usb=(self)` / `/api/keyboard-info` configuration may stay running safely.
- **Service rollback (if ever needed):** `sudo systemctl disable --now keyboard-info.service` (nginx returns JSON `502` on `/api/keyboard-info` while the rest of the site stays unaffected) or revert `/etc/nginx/sites-available/everdriver` and reload nginx (`sudo nginx -t && sudo systemctl reload nginx`).
