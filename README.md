# EverDriver

**English** · [Tiếng Việt](README.vi.md)

Local-first driver for magnetic (Hall) keyboards from Everglide and others on the same platform: tune travel
(Actuation, Rapid Trigger, dead zones), keymap, lighting, macros and more, directly over WebHID.

Supported keyboards: **AE64 Max** (board `0030000D`, USB PID `0x300D`) and **AE64 Pro** (board `0030000A`, USB PID `0x300A`).
Other keyboards on the same platform can connect too, and can be changed once the app has checked them. Writing to those
keyboards has only been tested with simulated keyboards.

**Download for Windows:** [latest release](https://github.com/NovaSeele/everdriver/releases/latest):
`EverDriver_<version>_x64-setup.exe` (installer) or `EverDriver_<version>_x64-portable.zip` (just the exe).
Versions up to 0.3.1 are named `AE64-Control_…`.
See [Desktop app](#desktop-app-windows) for SmartScreen, WebView2 and where the app keeps its data.

## Use it online

Open **<https://everdriver.novaseele.com>** in Chrome or Edge, plug in the keyboard and click **Connect keyboard**.
Nothing to install.

- **Google Chrome or Microsoft Edge, desktop version** (WebHID is only available in these browsers).
  Firefox and Safari are not supported.
- An Everglide AE64 Max or AE64 Pro, or another keyboard on the same platform, connected with a USB cable.
- The app has moved from ae64.novaseele.com (before that ae64max.novaseele.com). The first visit to the new address brings
  your settings and automatic backups along. WebHID permission is per site, so pick your keyboard once more in the browser
  chooser; if you had installed the web app, install it again from the new address.

The app speaks English, Vietnamese and Simplified Chinese (切换语言：侧边栏底部的「中」). Thanks to [@ltcdz5](https://github.com/ltcdz5)
for the Chinese translation.

## Run it locally (optional)

Only needed if you want to run your own copy instead of the link above. Requires **Node.js 22** (tested with
22.23) on Windows, macOS or Linux.

Double-click **`start.cmd`** in the root folder. The first run installs dependencies and builds; after that it
only starts the preview server at <http://127.0.0.1:4173> and opens the browser. Close the console window to stop it.

### Development

```bash
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # type check + build into dist/
npm run preview    # http://127.0.0.1:4173
npm test           # vitest
npm run typecheck
```

## Usage

1. Click **Connect keyboard** and pick your keyboard in the browser dialog. Next time the app reconnects to the
   keyboard you already granted access to.
2. No keyboard? Click **Demo mode** to try it with a simulated keyboard.
3. Select keys on the keyboard picture (Ctrl/Shift to add more, drag to box-select, Esc to clear), then adjust
   them in the tabs below. Changes are **written to the keyboard automatically** after ~0.35 s; the status shows
   at the top ("Saved to keyboard" / "Writing…" / "Error — retry").
4. **Ctrl+Z / Ctrl+Y** to undo / redo within the session.

### Your keyboard is not supported?

Click **Get keyboard info** on the connect screen. It works for any keyboard plugged in with a USB cable, including plain
mechanical ones. The app reads the USB IDs, maker, name and communication channels, saves them to a file on your computer
and sends the same data to EverDriver, which helps decide which keyboards to support next. No command is sent to the
keyboard and no setting is changed. The report has no serial number and no key presses, and nothing is sent until you
press the send button. On the web this needs desktop Chrome or Edge.

### Change the switch on other keyboards

The **Switch** tab also works on other keyboards of the platform that accept a free choice of switch. Pick keys, pick the
switch you fitted, and the app writes its travel and coefficient. It changes one key first and reads it back before it goes
on with the rest. The first values of every key are kept, so you can return to the original switch. This has only been
tested with simulated keyboards.

For a keyboard on the same platform that accepts a free choice of switch and has no built-in list (not AE64 Max or Pro, and
not demo keyboards), EverDriver checks its server for that keyboard's switch list when you connect (unless you already brought
a list by hand) and when you click **Get the switch list for this keyboard** (the server then opens the maker's site to fetch
it). What is sent: only the keyboard's model code (board ID and USB VID/PID). Nothing else — no serial number, name, settings
or key presses.

As the manual way (**Manual way**), you can still bring over your keyboard's own switch list from the maker's page with a
bookmark (or paste a saved file). **If the app cannot use that list yet, it sends it to EverDriver by itself**, to help add
support. What is sent: the switch list, or only the names of the page's data fields when no list was found; the board id; the
USB id of the connected keyboard; the host name of the maker's page; the app version, and whether it is the web or the desktop
app; and the time. No account, no serial number and no key presses. A list the app can use is sent only when you press the
send button, with the same details.

## Desktop app (Windows)

A small [Tauri 2](https://tauri.app) shell around the same page, using the system WebView2. The page talks to the
keyboard itself (WebHID); the shell adds no device code.

- Build: `npm run desktop:build` (needs Rust and the WebView2 runtime). It builds the frontend with
  `vite build --mode desktop`, then runs `tauri build`. Building needs no signing key; only the release script does. Develop with `npm run desktop:dev`.
- Output, in `src-tauri/target/release/bundle/nsis/`: `EverDriver_<version>_x64-setup.exe` and
  `EverDriver_<version>_x64-portable.zip` (just the exe). On GitHub Releases they come with `latest.json` and `SHA256SUMS.txt`.
- The installer is per-user: no administrator rights. WebView2 is downloaded and installed automatically if it is
  missing (Windows 10/11 normally have it).
- The app is unsigned, so SmartScreen may say "Windows protected your PC": click "More info", then "Run anyway".
- The desktop app has no service worker and never installs an update on its own. It checks GitHub Releases
  (`https://github.com/NovaSeele/everdriver/releases/latest/download/latest.json`) 10 s after start and then once
  an hour while the window is visible, or when you click **Update** in the sidebar footer.
- Installed app: clicking **Update** downloads the signed `setup.exe` from GitHub, verifies its minisign signature,
  closes the app to install it, and opens it again. Settings and backups stay.
- Portable app: the portable zip is just the exe (it still needs WebView2). It checks for updates the same way, but
  never runs an installer: clicking **Open download page** opens GitHub Releases so you can download the new zip and
  replace the exe.
- Version 0.3.1 and older (named AE64 Control) have no built-in updater and must be updated by hand once with the
  newer `setup.exe`. The installer removes AE64 Control first (its own uninstaller, silent;
  `src-tauri/windows/installer-hooks.nsh`) and keeps its data.
- Installed and portable apps both keep their data (settings, WebHID permission) in
  `%LOCALAPPDATA%\com.novaseele.ae64`. Uninstalling keeps that folder unless you tick "Delete the application data" in the uninstaller; otherwise delete it by hand for a full clean.
- Release rule: every web release is also a desktop release, from the same commit, with a new `version` in
  `package.json` (`setup.exe`, `latest.json` and Apps & features show it).
- Release steps:
  1. Bump `version` in `package.json`, then run `npm run desktop:build`. For a custom Cargo target folder, set `CARGO_TARGET_DIR` to an absolute path first (PowerShell: `$env:CARGO_TARGET_DIR = 'D:\path\to\target'`); both `tauri build` and the scripts read it.
  2. Run `node scripts/desktop/release-files.mjs --key <path> [--out <dir>]` (or `--target <dir>` to override `CARGO_TARGET_DIR`; password from `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` or empty). It signs `setup.exe`, checks the signature and built binaries against `tauri.conf.json`, and writes the setup, portable zip, `latest.json` and `SHA256SUMS.txt`.
  3. Create a **draft** GitHub Release `v<version>` with all four files, download them again, and run `node scripts/desktop/release-files.mjs --verify <downloaded-dir> [--out <out-dir>]`.
  4. Publish the draft release in one step.
- Withdrawing a bad release: mark the previous release as latest, then ship a fix with a higher version (the updater never downgrades).
- The desktop frontend is built into `dist-desktop/`, so it never mixes with the web build in `dist/`.
- Zero-download alternative: install the web app from Chrome or Edge ("Install app").

## App updates

Unlike the manufacturer's driver, which downloads new versions in the background, EverDriver **never
updates itself**. The app keeps running the version it has until the user checks for and applies an update.

- The service worker (`sw.js`) is a static file that does not change between builds, so the browser never picks
  up a new version on its own.
- The build produces `release.json` (version, build time and the release's file list).
- When the user opens the Help dialog and clicks **Check for updates**, the app compares its version with
  `release.json`.
- On **Update**, the service worker downloads every file of the new release into a new cache (all-or-nothing),
  switches versions and reloads the page.
- The web server (nginx) serves `/assets/` as immutable, and `index.html`, `sw.js` and `release.json` as
  `no-cache` / `no-store`.

## Safety

- Firmware update commands (family `08`) are sent only from the Firmware page, which stays hidden until its
  experimental switch in Settings is on. The one exception: a keyboard that is already in update mode when you
  connect it opens the page in rescue mode, which writes only after you choose a file and press **Write firmware**.
  Every other path refuses family `08` in the transport
  (`src/protocol/client.ts`). The app **never** sends a factory reset; the "Factory reset" keycode is not in the
  key picker either.
- AE64 Max and Pro are written as before.
- Other keyboards on the same platform are checked when they connect. The app saves a backup of the active profile in local storage on this computer (the browser's, or the desktop app's; a profile switched to later is backed up before its first write), then turns writes on by itself. Nothing is uploaded.
- Each write is journaled and read back, and the save command is sent only when the read-back matches. A mismatch stops writes. The stored backup, or a downloaded backup file, can be restored.
- A failed check keeps the keyboard in view mode.
- A keyboard without a readable serial keeps its backup only until it is unplugged.
- An AE64 with a board not on the verified list only reads.
- Every travel write keeps the switch/calibrate values read from the keyboard, unless you change the switch, then reads back to compare.
- The last line of defence lives in the transport (`src/protocol/safety.ts`): every packet must be in the list of
  allowed commands and pass argument range checks (profile, layer, row/column, save group…). A packet that does
  not match is blocked before it reaches the keyboard, whichever page built it.
- A travel write is refused if that key was not read first, if it changes the sensor fields (`axis`,
  `calibrate`), or if it sets a distance beyond the switch's travel.
- The switch fields (`axisV2Id`, `axisRangeMax`, `axisCoefficient`) have their own rule:
  - AE64 Max and Pro: the three together must be values the key reported, a whole entry from the board's switch list, or a
    custom switch. A custom switch uses the key's own id or an id from that list, and its travel and coefficient stay
    within the smallest and largest values of the list.
  - Other keyboards (`src/protocol/genericWrite.ts`): the id never changes. Travel and coefficient change only for the one
    key a switch change is writing at that moment, only on a keyboard that reports a free choice of switch and has a key
    with a switch the app knows, and only within the range of the shared switch list. Returning to the original switch or
    restoring after a stopped write uses the values the app saved from that key. Any other write that would change them is refused.
- Travel modes: `0` Standard, `1` Continuous Rapid Trigger, `2` Interval Rapid Trigger (IntervalRT in the
  original driver). The app reads the raw value from the key and keeps it on write; mode `2` is written only
  when the keyboard reports protocol ≥ 1.3.0.0 (the original driver's condition) or the key is already in mode `2`.
- Dangerous keycodes (Factory reset F200, wireless mode switches, clear pairing) are never written, including
  from a backup file or when restoring a default layer.
- Global settings (OS, lights off, debounce) are written directly like the original driver, without a commit.
  A polling rate change is always the last command of a session (the keyboard restarts its USB port), after
  which the app reconnects; the polling rate is not restored from backup files.
- If a calibration is interrupted, the app still sends the stop-calibration command (without saving).
- If the original driver (hub.xsyd.top) is open in another tab, close it before connecting.

## Docs

- `docs/ARCHITECTURE.md` — folder layout, the per-key page model, how to add a new page.
