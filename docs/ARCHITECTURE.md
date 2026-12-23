# Architecture

EverDriver is a Vite + Vue 3 + TypeScript + Pinia app that sets up magnetic (Hall) keyboards over WebHID: the Everglide AE64 family (AE64 Max, board 0030000d, and AE64 Pro, board 0030000a) and other keyboards on the same platform (`support: 'generic'`). `src/protocol/model.ts` is the one place that tells the two AE64 boards apart; switch catalogs are per board (`src/data/switches-<board>.json`, `switchCatalogFor(board)`).
Everything runs locally. The app itself makes no network calls besides its own origin, except the one-time data move from the old address, the firmware download, the keyboard info report the user sends with a button (on the web that one stays on its own origin), and (in the desktop app only) update checks and downloads from GitHub Releases (all below). One third-party script does run on the hosted site: Cloudflare Web Analytics, which Cloudflare injects into the page at its edge (not part of this repo). Its beacon loads from `https://static.cloudflareinsights.com` (`/beacon.min.js/v<hash>`) and reports page-view and timing statistics to `/cdn-cgi/rum` on this origin (see the Content-Security-Policy notes below). The desktop build and a local `vite preview` have no beacon. Whether to keep it is the owner's decision; it is turned off in the Cloudflare dashboard, not in this repo.

## Folder map

```
src/
  protocol/            Device protocol — contract: specs contracts/protocol.ts (types.ts is a verbatim copy)
    constants.ts       report size, filters, ALLOWED_BOARDS, families, SAVE_GROUP, LED/macro sizes
    codec.ts           pure encoders/decoders (µm ↔ mm, LE16, BE board id, BGR+flag, advanced, macro paging)
    client.ts          BaseTransport: the whole Ae64Transport API over one `exchange(frame)` primitive.
                       Serialised queue (one request in flight), stats, packet log, write guard
                       (writes refused until 01 02 reports an allowed board), family 08 refused.
    hid.ts             HidTransport (WebHID, 1.5 s timeout, reply matched on bytes 0–1, disconnect event),
                       connectHid(), reconnectGrantedHid()
    mock.ts            MockTransport: byte-level AE64 emulator with a Max seed and a Pro seed (`seed: 'max' | 'pro'`), both from device-snapshot.md
                       (4 profiles, writes persist, simulatePress(keyId, mm) for axis data, ~2 ms latency)
    layout.ts          PHYSICAL_KEYS (64 keys, sparse SENSOR_COLUMNS), 03 05 discovery merge
    keycodes.ts        KEYCODE_GROUPS (picker), keycodeLabel(), modifier combos (mask in high byte)
  stores/              Pinia stores — contract: specs contracts/stores.md
    device.ts          connection, info, profiles, keys, layer-0 legends, withTransport(), onProfileChanged()
    selection.ts       selected key ids, focus, select/selectMany/all/invert/wasd/clear
    sync.ts            write queue: coalesce by key → debounce 350 ms → write → commit per group → verify
    history.ts         undo/redo (Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z), gesture coalescing
    performance.ts     per-key page store for Hành trình (the reference pattern below)
  components/
    ui/                Button, IconButton, Slider, NumberField, Switch, Segmented, Card, Tooltip, Dialog,
                       Toast (+ toast.ts useToast), Tabs, ColorPicker, KeyPicker, AnimatedNumber
    keyboard/          KeyboardView, Keycap, SelectionBar
    shell/             Rail, Sidebar, DeviceCard, ProfileSelect, TopBar, ConnectScreen, PageLayout, EmptyState
    performance/       TravelEditor (switch illustration + vertical travel slider)
  swl/                 a keyboard's own switch list from the maker's page: bookmark, address, parser, storage, send (section below)
  kbi/                 "Get keyboard info": read USB facts, build the report, save it, send it (section below)
  pages/               one file per route (XxxPage.vue); lazy-loaded by router.ts
  i18n/                vi.ts (every UI string, t('key', { params })), en.ts, zh.ts, one file per page area in en/ and zh/;
                       load.ts + boot.ts load the Chinese texts, locale.ts switches the language
  styles/              tokens.css (design tokens), base.css (resets, utilities, page transition)
server/keyboard-info/  the small service that receives those reports (Node 22, no packages; not part of any app build)
tests/                 vitest: codec vectors, stores (sync/history/selection/performance), UI kit
```

## Rules every page follows

- Talk to the keyboard only through `useDeviceStore().withTransport(t => …)`. Pass `{ exclusive: true }`
  for multi-request jobs that must not interleave with pollers (the sync store already does).
- Never write directly from a component. Edits go through the page store → `history.push` → `sync.enqueue`.
- Distances are millimetres everywhere above the codec.
- All strings come from `src/i18n/vi.ts` via `t()`; Vietnamese with English technical terms. The app has three languages:
  **a new text needs vi, en and zh**. `en` and `zh` are typed by the keys of `vi`, so a missing or extra key fails the type check.
- The Chinese texts are a chunk of their own (`loadZh()`), loaded only when the language is `zh`; a start in Chinese waits for it
  before the first mount (at most 10 s, then that session is in English). `t()` falls back zh → en → vi. Never import `zh.ts` from `src`.
- Use the UI kit and tokens; no new colours outside `tokens.css`.

## The per-key page pattern (see `stores/performance.ts` + `pages/PerformancePage.vue`)

1. **Load.** The page calls `store.load()` on mount and `store.load(true)` from `device.onProfileChanged`.
   `load()` reads every key sequentially inside one `withTransport` call, keeps a progress counter for the
   skeleton UI, and stores two copies: `values` (what the UI shows and edits) and `fresh` (the last record
   read from the board). Data is cached per profile.
2. **Display.** The page renders `<PageLayout keyboard>` with its own `<KeyboardView>` in the `keyboard`
   slot, passing `legend` (`device.legend`, live layer-0 keymap), `sublabel` (the chosen metric) and
   optionally `fill`/`color`/`state`. Metric chips and actions go into `keyboard-aside`.
   Editors summarise the current selection (`useSelectionStore().ids`): a single value when all keys agree,
   otherwise `null` (mixed) plus a `[min, max]` range for the slider band.
3. **Edit.** Every control calls `store.apply(ids, patch, label, coalesce?)`:
   - computes before/after per key (clamped and rounded), skips no-ops,
   - updates `values` immediately (the UI never waits for the device),
   - enqueues one sync job per key (`key: '<page>:<profile>:<keyId>'`, so rapid edits coalesce, last wins),
   - pushes one history entry whose `undo`/`redo` re-run the same commit path. Continuous gestures
     (slider drags) pass a `coalesce` id so a whole drag becomes one undo step.
4. **Write & verify.** The sync job's `write` merges the edited fields over the `fresh` record, so firmware-
   owned fields (axis, calibrate, axisV2Id, axisRangeMax, axisCoefficient) are always preserved. The sync
   store commits once per save group, then runs each job's `verify`, which reads the record back, refreshes
   `fresh` and compares the edited fields. A mismatch puts the top-bar pill into "Lỗi — thử lại".
5. **Profile safety.** `device.switchProfile()` flushes the sync queue first and clears history; `commit`
   ignores history entries from another profile.

## Adding a page (phase 2)

1. Replace the placeholder `src/pages/XxxPage.vue` (the route already exists in `router.ts`).
2. If the page edits device state, add `src/stores/xxx.ts` following `performance.ts`: `load()`, `apply()`,
   sync jobs with the right `SAVE_GROUP`, `verify` by read-back, history entries.
3. Wrap the page in `<PageLayout :title="t('page.xxx')" :keyboard="perKey">`; put page controls in cards
   (`Card`) in the default slot.
4. Add strings to `src/i18n/vi.ts`, `en.ts` and `zh.ts` (or the file of the page area in each).
5. Add codec/store tests in `tests/` for any new byte handling; the mock transport (`MockTransport`) answers
   every family-01…07 packet and keeps writes, so stores can be tested end-to-end.
6. Pollers (live travel, LED preview) must stop on unmount and pause while `device.exclusiveActive` is true.

## Updates & offline caching

Updates run strictly on demand when requested by the user:

- `public/sw.js` is byte-static across builds. Browsers check service worker scripts byte-by-byte and find no differences, preventing silent auto-reloads.
- Builds emit `dist/release.json` via `build/release.ts`: `{ version, builtAt, files }`, where `version` matches `__APP_VERSION__` (`package.json` version + UTC timestamp).
- The page registers `sw.js` only after `load`, when idle, so the first visit's precache does not compete with the page's own chunks and font.
- On initial install, `sw.js` fetches `release.json` (no-store), populates cache `ae64-app-<version>`, and records the version in `ae64-meta`. Unhashed files (`/`, `index.html`, manifest, `theme-boot.js`) are fetched `no-cache`; hashed `/assets/` files may come from the HTTP cache (install and apply alike).
- Fetch interceptor: navigations return cached `index.html`; app assets return cache-first; `release.json` always fetches network `no-store`.
- Update flow: the user clicks "Check for updates" in Rail help; page posts `{ type: 'check' }` to SW via MessageChannel. If a new version exists, the user can click "Update", triggering `{ type: 'apply' }`, which atomically caches all new files, swaps `ae64-meta`, deletes the old cache, and triggers `location.reload()`.
- An `apply` without a `version` (pages built before da1f195) takes the latest release, still only when it is newer.
- The favicon lives in `src/assets/` so Vite hashes it (`/assets/favicon-[hash].svg`), which means a changed icon is never held by a CDN or browser cache. `index.html` links it through Vite, and the `ae64-manifest-icon` plugin in `vite.config.ts` points the copied `manifest.webmanifest` at the hashed file. If no hashed favicon is found, the build fails.
- Data move: browser data belongs to one host, so the first page opened on `everdriver.novaseele.com` (no `ae64.moved` in localStorage) fetches it from `https://ae64.novaseele.com` before the app mounts (`src/move/dataMove.ts`, started in `src/main.ts`). It loads `/firmware/move.html` of the old host in a hidden iframe (`legacy/move.html` and `legacy/move.js`, put on the server by hand and in no build) and asks with `postMessage`; the old page only reads and answers only the new origin. Both hosts are one site, so the iframe sees the same storage and Web Locks as the old app. Only absent keys are written, the wallpaper first and `ae64.moved` last, under the Web Lock `ae64-move`; a failed write takes everything back. A keyboard still open in an old tab stops the move until that tab is closed. `ae64.moved` is `done` or `skipped` and survives a reset. When `move.js` changes, raise `?v=` in `move.html`.
- Production hosting (nginx on the VPS, not in this repo): `https://everdriver.novaseele.com` is `/etc/nginx/sites-available/everdriver`, serving `/home/ae64max/current` (the release folders kept their old path). The old hosts `ae64.novaseele.com` (`sites-available/ae64`) and `ae64max.novaseele.com` (`sites-available/ae64max`) answer every path with a 301 to the same path on the new host, except the two move files on ae64 (above), `/sw.js`, a self-destructing worker (`/home/ae64max/legacy/sw.js`: it deletes every cache and unregisters itself, and never navigates an open page; a redirected SW script would fail the update check), and `/release.json`, read only by that old worker. On the new host: `/assets/` immutable, but only on a 200/206/304 (a `map $status` in that file; any error is `no-store`, so a 404 asked for during a rollback is never pinned at the edge or in browsers for a year); every other path (`index.html`, `sw.js`, `release.json`, the manifest, and unhashed root files such as `theme-boot.js`) is sent `Cache-Control: no-cache`, so Cloudflare revalidates them with the origin (`cf-cache-status: REVALIDATED`) and an `apply` never pins a stale copy into the new version's cache. A root path with a file extension that does not exist returns a real 404 (`try_files $uri =404`); only extension-less paths fall back to `index.html` (the app uses a hash router). Each `location` that uses `add_header` repeats the server-level security headers, because nginx drops them otherwise. The Cloudflare zone's Browser Cache TTL still rewrites the browser-facing header of cacheable extensions (`.js`, `.svg`) to `max-age=14400`; setting it to "Respect existing headers" removes that.
- Content-Security-Policy (set in the server block and repeated, word for word, in every `location` that adds its own headers, since an `add_header` inside a location drops the server-level ones: five copies at r134; change them all together):
  `default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://hub.xsyd.top/storage/firmware/; worker-src 'self'; manifest-src 'self'; frame-src https://ae64.novaseele.com; frame-ancestors 'none'; base-uri 'self'; form-action 'none'`.
  `frame-src` is there for the data move above and for nothing else.
  `https://static.cloudflareinsights.com` is there on purpose: Cloudflare Web Analytics auto-injects its beacon (visitor statistics), served from `/beacon.min.js/v<hash>`, so the source is the whole host, not a path. The beacon reports to `/cdn-cgi/rum` on this origin, so it needs nothing in `connect-src`. Do not remove it, and do not widen the policy beyond it (no inline scripts, no `unsafe-*` for scripts).
  `connect-src` has one exception to `'self'`, `https://hub.xsyd.top/storage/firmware/` (path-scoped), for the firmware download below, added at r134 with the owner's OK of 2026-11-17. Besides the data move above it is the app's one call outside its own origin. Do not widen `connect-src` further.
- Firmware page, online source (OFU): the list is `/firmware/manifest.json` from the app's own origin (`public/firmware/`, fetched with no query string; `sw.js` sends `/firmware/*` to the network with `no-store`, and `release.json` never lists it, so it is never cached). A firmware file is downloaded only on a button press, only from `https://hub.xsyd.top/storage/firmware/` (the list's allow-list, the same path as the CSP exception above and as the desktop app's `connect-src` in `src-tauri/tauri.conf.json`), and only in a build with `FW_DIRECT` on (`src/protocol/fwDownload.ts`; on in both builds from r134). With it off, the page offers the maker's link and "pick the saved file" instead, and requests no file. On the web, this download and the data move are the app's only calls outside its own origin.

## Desktop app (Windows / Tauri 2)

`src-tauri/` wraps the same frontend (`vite build --mode desktop` -> `dist-desktop/`) in a Tauri 2 shell using the system WebView2. The page talks to the keyboard directly over WebHID. The shell has no code that sends anything to a device; its one piece of device code is `kbi.rs`, which reads USB facts for the keyboard info report (section below).

- **Capabilities (`src-tauri/capabilities/default.json`):** `opener:allow-open-url` is scoped to `https://hub.xsyd.top/storage/firmware/*` (Firmware page maker link) `https://github.com/NovaSeele/ae64-driver/releases/latest` (portable app download page) and `https://everdriver.novaseele.com/#/switch-list` (the bookmark needs a real browser), with automatic JS link handling disabled in `src-tauri/src/main.rs`. `updater:allow-check`, `updater:allow-download` and `updater:allow-install` are granted (not `download-and-install`, so the page runs its safety checks between download and install).
- **Close hold vs. updater exit:** `HOLD_CLOSE` in `src-tauri/src/main.rs` intercepts window close requests during a firmware session, but does not stop `tauri-plugin-updater` from exiting the process when `install()` runs. The page checks that no write, firmware session, or other EverDriver window is active before calling `install()`.
- **Installed vs. portable (`install_kind`):** the shell command `install_kind` returns `"installed"` when `tauri::utils::platform::bundle_type()` is `Nsis`, else `"portable"`. Installed builds download, verify (minisign), and launch the NSIS setup in `passive` mode; portable builds only open the GitHub Releases page.
- **Network, signing & proxy:** `tauri-plugin-updater` fetches `https://github.com/NovaSeele/ae64-driver/releases/latest/download/latest.json` (10 s after start, hourly while visible, or on click) and the signed `setup.exe` in Rust, so the updater needs nothing in `tauri.conf.json`'s CSP. With `requireSignedVersion: true` (and `--app-version` passed when signing), the signature's trusted comment binds the setup to its version, so a changed `latest.json` cannot offer an old setup under a higher number, and nobody can ship a file we did not sign. The plugin's `system-proxy` feature (`reqwest` -> `hyper-util/client-proxy-system`) checks `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY` env vars first and otherwise reads `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` (`ProxyEnable`, `ProxyServer`, `ProxyOverride`); PAC/WPAD scripts are not supported.
- **Release process:** Every web release is also a desktop release, from the same commit, with a new `version` in `package.json`. `bundle.createUpdaterArtifacts` stays `false` in `tauri.conf.json` so anyone can build without a signing key. `scripts/desktop/portable-zip.mjs` zips the release exe; `scripts/desktop/release-files.mjs` checks `tauri.conf.json`, bundle markers (`__TAURI_BUNDLE_TYPE_VAR_UNK`), and embedded endpoint/pubkey in both exes, signs the NSIS setup with `tauri signer sign --app-version`, verifies the minisign signature, writes the setup, portable zip, `latest.json` and `SHA256SUMS.txt`, and supports `--verify <dir> [--out <dir>]` to check downloaded draft assets before publishing.

## Switches for every keyboard (SWL)

The switch picker has two peer tabs on every keyboard, and one search over both: "This keyboard" (the built-in list on Max and Pro, the imported list elsewhere) and "Shared" (`src/data/sharedSwitches.ts`, plus ready-made and custom switches). A key gets a name only when id, travel and coefficient all match.

**The keyboard's own list (`src/swl/`, `stores/switchList.ts`, `components/switch/`).** The app never calls the maker's API and never holds its key. The user drags a bookmark to the bookmarks bar, opens the maker's page in the same tab (`device.leaveForMaker` first flushes queued edits and releases the keyboard) and clicks the bookmark there. It reads the list that page already loaded and comes back with it in the address, after `#swl=`.

- **Address:** `fragment.ts` runs at import time, before the router and the data move, takes the text out of the address at once and keeps it for 10 minutes. The limit is 64 KB after decoding.
- **Token:** the bookmark carries a token kept in this browser. With the right one the list is used at once; without it (a link from elsewhere, or pasted text without a board id) the user is asked first.
- **What is kept:** id, travel, coefficient, name, maker and colour, cleaned and bounded by `parse.ts`, under `ae64:switch-list:<board>` (at most 20 boards). A list the app cannot use never replaces one it can. Max and Pro take no imported list.
- **What is sent:** a list the app cannot use yet goes to `/api/keyboard-info` (`everdriver.switch-list/1`, or `everdriver.switch-shape/1` with only the structure when no list was found) by itself, and the page says so beforehand; a usable one only when the user presses "send". No account, token, serial or key press.
- **`#/switch-list`** is the same block without a connected keyboard. The desktop app opens it in the browser, because it has no bookmarks bar; the list is then copied and pasted.
- `ae64:mkb-switch:<keyboard>` is another thing: the first switch values read from each key, for the way back (`src/lib/switchRecord.ts`).

**Changing the switch on other keyboards (`src/stores/genericSwitch.ts`).** Only on boards that answer `02 07 00` with an empty list, and only when a key holds a switch the app knows. What is written is travel and coefficient; the switch id, the calibrate byte and the axis byte always go back as last read (Lock 2 checks this per frame, and lets a new travel or coefficient through only for the one key that is armed).

- **Order:** read the profile and every key, compare with the plan the user confirmed, save the first values of every key, write one key, commit, read it again, read the lowest and highest key that is not written, write the rest, commit, read each again, and last read the first key and the two others once more. Any difference stops all writes; the keys that changed get a journal entry, and "Restore" on the write card puts them back after a replug.
- **`04 02` carries the whole key**, so a shorter switch lowers deeper distances in the same write. DKS and MPT depths are not changed; the picker says how many are deeper.
- **Texts** for every result come from `src/lib/switchOpText.ts` (picker, return dialog, undo). When a dialog tells a stop, it removes the toast of that stop.
- **Odd boards:** the quirks `refuseTriple`, `normaliseTriple`, `maxRangeUm`, `idMoves`, `axisMoves`, `calDrops`, `spreads`, `commitReverts`, `forgets`, `sharedTable` and `echoOnly` of the generic mock play them (`?mock=g75&quirk=spreads:next`), and `tests/swl2-audit.test.ts` checks what the app does with each.

## Keyboard info report (KBI)

The button "Get keyboard info" on the connect screen (`components/shell/KeyboardInfoBlock.vue`, `KeyboardInfoDialog.vue`, `src/kbi/`) works for any keyboard on a USB cable, supported or not. It collects the VID/PID, maker and product name, version, USB interfaces and HID collections with their report sizes. On "Send", it saves them as `everdriver-info-<VID>-<PID>-<time>.json` and posts the same bytes to `/api/keyboard-info`. The file is saved first, so a failed send loses nothing.

- **What it never does:** send a command or a report to the keyboard, change a setting, or connect the app to it. Serial numbers, device paths and container ids are never read into the report, and `sanitize.ts` removes control characters and cuts long texts. The user sees the main facts and what will be sent before pressing the button.
- **Web:** WebUSB first (`navigator.usb.requestDevice`, no `open()`), then WebHID for the collections. Reading them is the main step of the dialog, because without it the report cannot say whether the keyboard can be supported; "Skip and send" sends without it (`hid: 'skipped'`). After a read, focus goes to the result, the question or the error, never to a send button, so an Enter meant for the browser's list sends nothing. WebHID answers with an empty list both for "cancelled" and for "this keyboard has nothing the browser may show", so an empty answer counts as "no channel" only after the user confirms having picked the keyboard; otherwise the report says `skipped`. Both permissions are given back (`forget()`) when the dialog closes, except a WebHID permission the user had already granted. The button needs both APIs: Chrome on Android has WebUSB only and gets a line of text instead.
- **Permissions-Policy:** the page needs `usb=(self)` next to `hid=(self)`. `sw.js` caches pages together with their headers, so nginx must send the new header **before** the web build goes live; an installed app picks it up with its next update.
- **Desktop:** the shell commands `kbi_list` and `kbi_read` (`src-tauri/src/kbi.rs`) group HID interfaces by USB device and read attributes, strings and preparsed data through handles opened with desired access 0 (no read, no write). `tests/kbi-rust-source.test.ts` fails if a call outside the allowed list appears. A report from the desktop app has no endpoints and no USB version. Its CSP allows one more address, `https://everdriver.novaseele.com/api/keyboard-info`. `ipc: http://ipc.localhost` in the same line is the page's channel to its own shell, not a network address; without it every shell command first fails once and falls back to a slower channel.
- **Service:** `server/keyboard-info/` listens on 127.0.0.1 behind nginx and keeps one row per VID:PID and content in SQLite. It validates every field, computes the verdict itself and stores no visitor address. `src/kbi/verdict.ts` and its `lib/verdict.mjs` must give the same answers (`tests/fixtures/kbi-verdict.json` checks both). Setup, limits, listing and removal are in its README; the nginx parts are in `nginx/`. nginx sees every visitor as 127.0.0.1 here, so the limits use the PROXY protocol address, or `CF-Connecting-IP` when that address belongs to Cloudflare.
- **Release order:** service, then nginx, then web, then desktop.
