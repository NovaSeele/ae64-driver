// @vitest-environment node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RUNNER_TIMEOUT_MS } from '../server/keyboard-info/lib/runner-client.mjs';
import { PRODUCTION_CONFIG } from '../server/switch-runner/config.mjs';
import { POLL_MAX_MS } from '../src/stores/switchFetch';

const RUNNER_ROOT = path.resolve('server/switch-runner');
const RUNNER_ROOT_NORM = RUNNER_ROOT.replace(/\\/g, '/').replace(/\/$/, '') + '/';

function relOf(fullPath: string): string {
  const norm = fullPath.replace(/\\/g, '/');
  return norm.startsWith(RUNNER_ROOT_NORM) ? norm.slice(RUNNER_ROOT_NORM.length) : norm;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const ALL_FILES = walkFiles(RUNNER_ROOT).sort();
const PROD_JS_FILES = ALL_FILES.filter((f) => {
  const rel = relOf(f);
  return !rel.startsWith('test/') && (rel.endsWith('.mjs') || rel.endsWith('.js'));
});

describe('switch-runner static source guards', () => {
  it('never calls forbidden Playwright header/body/cookie/storage/disguise APIs in production sources', () => {
    const forbidden = [
      '.headers(',
      'allHeaders',
      'headerValue',
      'headersArray',
      'postData',
      '.body(',
      '.text(',
      '.json(',
      '.cookies(',
      'storageState',
      'userAgent',
      'disable-blink-features',
      'AutomationControlled',
      '__EVD_STANDIN__',
    ];
    for (const file of PROD_JS_FILES) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = relOf(file);
      for (const token of forbidden) {
        expect(text, `${rel} must not contain ${token}`).not.toContain(token);
      }
    }
  });

  it('never uses --no-sandbox anywhere and launches with chromiumSandbox: true', () => {
    for (const file of ALL_FILES) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = relOf(file);
      expect(text, `${rel} must not contain --no-sandbox`).not.toContain('--no-sandbox');
    }
    const visitSrc = fs.readFileSync(path.join(RUNNER_ROOT, 'lib/visit.mjs'), 'utf8');
    expect(visitSrc).toContain('chromiumSandbox: true');
    expect(visitSrc).toContain('--disable-dev-shm-usage');
    expect(visitSrc).toContain('--host-resolver-rules=');
  });

  it('loads playwright-core only in job.mjs, pins exact 1.65.1 with no postinstall, and contains no local PC paths', () => {
    for (const file of PROD_JS_FILES) {
      const rel = relOf(file);
      const text = fs.readFileSync(file, 'utf8');
      if (rel === 'job.mjs') {
        expect(text).toContain('playwright-core');
      } else {
        expect(text, `${rel} must not load playwright-core`).not.toContain('playwright-core');
      }
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(RUNNER_ROOT, 'package.json'), 'utf8'));
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.dependencies).toEqual({ 'playwright-core': '1.65.1' });
    expect(pkg.scripts?.postinstall).toBeUndefined();

    const lock = JSON.parse(fs.readFileSync(path.join(RUNNER_ROOT, 'package-lock.json'), 'utf8'));
    expect(lock.packages['node_modules/playwright-core'].version).toBe('1.65.1');

    const localMarkers = ['NovaSeele', 'AppData', 'ms-playwright', 'e41f203b7505f1fb'];
    for (const file of ALL_FILES) {
      const text = fs.readFileSync(file, 'utf8');
      const rel = relOf(file);
      for (const m of localMarkers) {
        expect(text, `${rel} must not contain local path token ${m}`).not.toContain(m);
      }
    }
  });

  it('does not duplicate src/swl/bookmark.src.js as lib/reader.src.js in git and standin.src.js never touches document', () => {
    expect(fs.existsSync(path.join(RUNNER_ROOT, 'lib/reader.src.js'))).toBe(false);
    const standin = fs.readFileSync(path.join(RUNNER_ROOT, 'lib/standin.src.js'), 'utf8');
    expect(standin).not.toMatch(/\bdocument\b/);
  });

  it('pins frozen production constants in config.mjs', () => {
    expect(Object.isFrozen(PRODUCTION_CONFIG)).toBe(true);
    expect(Object.isFrozen(PRODUCTION_CONFIG.allowedOrigins)).toBe(true);
    expect(Object.isFrozen(PRODUCTION_CONFIG.viewport)).toBe(true);
    expect(PRODUCTION_CONFIG.startUrl).toBe('https://v2-dev.xsyd.top/connect');
    expect(PRODUCTION_CONFIG.spareUrl).toBe('https://hub.xsyd.top/');
    expect(PRODUCTION_CONFIG.allowedOrigins).toEqual([
      'https://hub.xsyd.top',
      'https://v2-dev.xsyd.top',
      'https://api.sparklinkplayjoy.com',
    ]);
    expect(PRODUCTION_CONFIG.minMemAvailableMb).toBe(1_000);
    expect(PRODUCTION_CONFIG.memPollMs).toBe(5_000);
    expect(PRODUCTION_CONFIG.memWaitMaxMs).toBe(300_000);
    expect(PRODUCTION_CONFIG.jobTimeoutMs).toBe(150_000);
    expect(PRODUCTION_CONFIG.visitTimeoutMs).toBe(148_000);
    expect(PRODUCTION_CONFIG.spareAfterMs).toBe(75_000);
    expect(PRODUCTION_CONFIG.spareNoClickMs).toBe(30_000);
    expect(PRODUCTION_CONFIG.gotoTimeoutMs).toBe(30_000);
    expect(PRODUCTION_CONFIG.emptyWaitMs).toBe(20_000);
    expect(PRODUCTION_CONFIG.pollMs).toBe(250);
    expect(PRODUCTION_CONFIG.settleMs).toBe(500);
    expect(PRODUCTION_CONFIG.clickCooldownMs).toBe(30_000);
    expect(PRODUCTION_CONFIG.clickRetryMs).toBe(2_000);
    expect(PRODUCTION_CONFIG.clickTimeoutMs).toBe(10_000);
    expect(PRODUCTION_CONFIG.readTimeoutMs).toBe(5_000);
    expect(PRODUCTION_CONFIG.baselineTimeoutMs).toBe(15_000);

    // Derived timing relations.
    expect(PRODUCTION_CONFIG.spareNoClickMs).toBeLessThan(PRODUCTION_CONFIG.spareAfterMs);
    expect(PRODUCTION_CONFIG.spareAfterMs).toBeLessThan(PRODUCTION_CONFIG.visitTimeoutMs);
    expect(PRODUCTION_CONFIG.visitTimeoutMs).toBeLessThan(PRODUCTION_CONFIG.jobTimeoutMs);
    expect(PRODUCTION_CONFIG.spareAfterMs).toBeGreaterThan(2 * PRODUCTION_CONFIG.clickCooldownMs);
  });

  it('keeps the limits of app, API and runner in step', () => {
    const {
      memWaitMaxMs,
      jobTimeoutMs,
      killWaitMaxMs,
      visitTimeoutMs,
      spareAfterMs,
      spareNoClickMs,
      gotoTimeoutMs,
      clickTimeoutMs,
      clickCooldownMs,
      emptyWaitMs,
      settleMs,
    } = PRODUCTION_CONFIG;
    // The app waits for a whole job and the 30 s gap between two visits.
    expect(POLL_MAX_MS).toBeGreaterThanOrEqual(jobTimeoutMs + 30_000);
    // The API gives up only after the runner must have answered.
    expect(DEFAULT_RUNNER_TIMEOUT_MS).toBeGreaterThan(memWaitMaxMs + jobTimeoutMs + killWaitMaxMs);
    expect(visitTimeoutMs).toBeLessThan(jobTimeoutMs);
    // The second page gets at least a minute.
    expect(spareAfterMs + 60_000).toBeLessThanOrEqual(visitTimeoutMs);
    // No-click switch waits at least one goto timeout and still leaves the spare page a full round.
    expect(spareNoClickMs).toBeGreaterThanOrEqual(gotoTimeoutMs);
    expect(
      spareNoClickMs + gotoTimeoutMs + clickTimeoutMs + clickCooldownMs + emptyWaitMs + settleMs,
    ).toBeLessThanOrEqual(visitTimeoutMs);
  });

  it('enforces required systemd unit hardening, limits, DNS mount, and AppArmor profile values', () => {
    const unit = fs.readFileSync(path.join(RUNNER_ROOT, 'switch-runner.service'), 'utf8');
    const requiredLines = [
      'User=switch-runner',
      'RuntimeDirectory=switch-runner',
      'RuntimeDirectoryMode=0750',
      'UMask=0007',
      'MemoryMax=600M',
      'MemorySwapMax=0',
      'CPUQuota=300%',
      'CPUWeight=20',
      'TasksMax=256',
      'OOMScoreAdjust=900',
      'OOMPolicy=continue',
      'KillMode=control-group',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'PrivateDevices=yes',
      'ProtectKernelTunables=yes',
      'ProtectKernelModules=yes',
      'ProtectKernelLogs=yes',
      'ProtectControlGroups=yes',
      'ProtectClock=yes',
      'RestrictNamespaces=user pid net',
      'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
      'CapabilityBoundingSet=',
      'IPAddressDeny=localhost link-local multicast 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7',
      'BindReadOnlyPaths=/run/systemd/resolve/resolv.conf:/etc/resolv.conf',
    ];
    for (const line of requiredLines) {
      expect(unit, `unit must include ${line}`).toContain(line);
    }
    expect(unit).not.toMatch(/^\s*MemoryDenyWriteExecute=/m);
    expect(unit).not.toMatch(/^\s*SystemCallFilter=/m);

    const apparmor = fs.readFileSync(path.join(RUNNER_ROOT, 'apparmor/everdriver-switch-runner'), 'utf8');
    expect(apparmor).toContain('abi <abi/4.0>');
    expect(apparmor).toContain('flags=(unconfined)');
    expect(apparmor).toContain('userns,');
    expect(apparmor).toContain(
      '/opt/everdriver/switch-runner/browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
    );
  });

  it('pins server/switch-runner/** to LF in .gitattributes and stores all files with LF', () => {
    const attrs = fs.readFileSync(path.resolve('.gitattributes'), 'utf8');
    expect(attrs).toContain('server/switch-runner/** text eol=lf');
    for (const file of ALL_FILES) {
      const raw = fs.readFileSync(file, 'utf8');
      expect(raw.includes('\r\n'), `${relOf(file)} must use LF`).toBe(false);
    }
  });
});
