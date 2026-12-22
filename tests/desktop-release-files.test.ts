import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32 as zlibCrc32, deflateRawSync } from 'node:zlib';
import { packPortableZip } from '../scripts/desktop/portable-zip.mjs';
import {
  BUNDLE_MARKER_NSIS,
  BUNDLE_MARKER_PORTABLE,
  EXPECTED_ENDPOINT,
  PLACEHOLDER_PUBKEY,
  assertEmbeddedConfig,
  assertExeFresh,
  assertExeVersion,
  assertPortableBundleMarker,
  buildLatestJson,
  formatSha256Sums,
  parseArgs,
  parseMinisignPubkey,
  parseSha256Sums,
  prepareReleaseFiles,
  readPeVersionInfo,
  readSingleFileZip,
  resolveTargetDir,
  sha256Hex,
  validateTauriConfig,
  verifyMinisignSignature,
  verifyReleaseDir,
} from '../scripts/desktop/release-files.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface TestKeyPair {
  keyId: Buffer;
  pubkeyBase64: string;
  sign: (data: Uint8Array, opts?: { mode?: 'ED' | 'Ed'; trustedComment?: string; keyIdOverride?: Buffer }) => string;
}

function makeMinisignKeyPair(keyId: Buffer = randomBytes(8)): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const pubBin = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawPub]);
  const pubText = `untrusted comment: minisign public key: ${keyId.toString('hex').toUpperCase()}\n${pubBin.toString('base64')}\n`;
  const pubkeyBase64 = Buffer.from(pubText, 'utf8').toString('base64');

  return {
    keyId,
    pubkeyBase64,
    sign(
      data,
      {
        mode = 'ED',
        trustedComment = 'timestamp:1700000000\tfile:EverDriver_0.4.0_x64-setup.exe\tversion:0.4.0',
        keyIdOverride,
      } = {},
    ) {
      const payload = mode === 'ED' ? createHash('blake2b512').update(data).digest() : Buffer.from(data);
      const sigBytes = cryptoSign(null, payload, privateKey);
      const globalBytes = cryptoSign(
        null,
        Buffer.concat([sigBytes, Buffer.from(trustedComment, 'utf8')]),
        privateKey,
      );
      const sigBin = Buffer.concat([Buffer.from(mode, 'ascii'), keyIdOverride ?? keyId, sigBytes]);
      const sigText = [
        'untrusted comment: signature from test key',
        sigBin.toString('base64'),
        `trusted comment: ${trustedComment}`,
        globalBytes.toString('base64'),
        '',
      ].join('\n');
      return Buffer.from(sigText, 'utf8').toString('base64');
    },
  };
}

function utf16leNull(str: string): Buffer {
  const out = Buffer.alloc((str.length + 1) * 2);
  for (let i = 0; i < str.length; i++) {
    out.writeUInt16LE(str.charCodeAt(i), i * 2);
  }
  return out;
}

function makePeVersionStringEntry(key: string, value: string): Buffer {
  const keyBuf = utf16leNull(key);
  const valBuf = utf16leNull(value);
  const padLen = (4 - ((6 + keyBuf.length) % 4)) % 4;
  const pad = Buffer.alloc(padLen);
  const totalLen = 6 + keyBuf.length + padLen + valBuf.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(totalLen, 0);
  header.writeUInt16LE(value.length + 1, 2);
  header.writeUInt16LE(1, 4);
  return Buffer.concat([header, keyBuf, pad, valBuf]);
}

function makeZip(entries: Array<{ name: string; data: Buffer; method?: 0 | 8 }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = zlibCrc32(entry.data) >>> 0;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;

    const lf = Buffer.alloc(30);
    lf.writeUInt32LE(0x04034b50, 0);
    lf.writeUInt16LE(20, 4);
    lf.writeUInt16LE(0, 6);
    lf.writeUInt16LE(method, 8);
    lf.writeUInt32LE(crc, 14);
    lf.writeUInt32LE(compressed.length, 18);
    lf.writeUInt32LE(entry.data.length, 22);
    lf.writeUInt16LE(nameBuf.length, 26);
    lf.writeUInt16LE(0, 28);
    localParts.push(lf, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lf.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeExeBytes({
  version = '0.4.0',
  productVersion = version,
  fileVersion = version,
  endpoint = EXPECTED_ENDPOINT,
  pubkey,
  marker = BUNDLE_MARKER_PORTABLE,
  includeMatchArmNss = true,
}: {
  version?: string;
  productVersion?: string | null;
  fileVersion?: string | null;
  endpoint?: string;
  pubkey: string;
  marker?: string;
  includeMatchArmNss?: boolean;
}): Buffer {
  const parts: Buffer[] = [Buffer.from(['MZ-fake-ae64-control', marker].join('\0'), 'utf8')];
  if (includeMatchArmNss) parts.push(Buffer.from(`\0${BUNDLE_MARKER_NSIS}`, 'utf8'));
  if (endpoint) parts.push(Buffer.from(`\0${endpoint}`, 'utf8'));
  if (pubkey) parts.push(Buffer.from(`\0${pubkey}`, 'utf8'));
  if (productVersion !== null) parts.push(Buffer.alloc(4), makePeVersionStringEntry('ProductVersion', productVersion));
  if (fileVersion !== null) parts.push(Buffer.alloc(4), makePeVersionStringEntry('FileVersion', fileVersion));
  return Buffer.concat(parts);
}

function makeValidConf(
  pubkey: string,
  overrides: {
    build?: Record<string, unknown>;
    bundle?: Record<string, unknown>;
    updater?: Record<string, unknown>;
  } = {},
) {
  return {
    build: {
      frontendDist: '../dist-desktop',
      ...(overrides.build ?? {}),
    },
    bundle: {
      createUpdaterArtifacts: false,
      windows: {
        nsis: {
          installerHooks: './windows/installer-hooks.nsh',
        },
      },
      ...(overrides.bundle ?? {}),
    },
    plugins: {
      updater: {
        endpoints: [EXPECTED_ENDPOINT],
        pubkey,
        requireSignedVersion: true,
        windows: { installMode: 'passive' },
        ...(overrides.updater ?? {}),
      },
    },
  };
}

function makeFakeRepo({
  version = '0.4.0',
  pubkey,
  conf,
  frontendRel = '../dist-desktop',
  setupBytes = makeExeBytes({ version, pubkey }),
  exeBytes,
  zipExeBytes,
  zipBytes,
}: {
  version?: string;
  pubkey: string;
  conf?: unknown;
  frontendRel?: string;
  setupBytes?: Buffer;
  exeBytes?: Buffer;
  zipExeBytes?: Buffer;
  zipBytes?: Buffer;
}) {
  const root = makeTempDir('ae64-release-repo-');
  const tauriDir = path.join(root, 'src-tauri');
  fs.mkdirSync(path.join(tauriDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tauriDir, 'capabilities'), { recursive: true });
  fs.mkdirSync(path.join(tauriDir, 'windows'), { recursive: true });

  const pkgPath = path.join(root, 'package.json');
  const confPath = path.join(tauriDir, 'tauri.conf.json');
  const mainRsPath = path.join(tauriDir, 'src', 'main.rs');
  const hooksPath = path.join(tauriDir, 'windows', 'installer-hooks.nsh');

  fs.writeFileSync(pkgPath, JSON.stringify({ version }), 'utf8');
  fs.writeFileSync(
    confPath,
    JSON.stringify(conf ?? makeValidConf(pubkey, { build: { frontendDist: frontendRel } })),
    'utf8',
  );
  fs.writeFileSync(mainRsPath, 'fn main() {}', 'utf8');
  fs.writeFileSync(hooksPath, '; hooks', 'utf8');

  const frontendDir = path.resolve(tauriDir, frontendRel);
  fs.mkdirSync(path.join(frontendDir, 'assets'), { recursive: true });
  const frontendFile = path.join(frontendDir, 'index.html');
  const frontendAsset = path.join(frontendDir, 'assets', 'index.js');
  fs.writeFileSync(frontendFile, '<!doctype html>', 'utf8');
  fs.writeFileSync(frontendAsset, 'console.log("hi");', 'utf8');

  const actualExe = exeBytes ?? makeExeBytes({ version, pubkey });
  const actualZip = zipBytes ?? makeZip([{ name: 'ae64-control.exe', data: zipExeBytes ?? actualExe, method: 8 }]);

  const targetDir = makeTempDir('ae64-release-target-');
  const releaseDir = path.join(targetDir, 'release');
  const nsisDir = path.join(releaseDir, 'bundle', 'nsis');
  fs.mkdirSync(nsisDir, { recursive: true });

  const exePath = path.join(releaseDir, 'ae64-control.exe');
  const setupPath = path.join(nsisDir, `EverDriver_${version}_x64-setup.exe`);
  const zipPath = path.join(nsisDir, `EverDriver_${version}_x64-portable.zip`);
  fs.writeFileSync(exePath, actualExe);
  fs.writeFileSync(setupPath, setupBytes);
  fs.writeFileSync(zipPath, actualZip);

  const inputTime = new Date('2026-12-21T00:59:00Z');
  const exeTime = new Date('2026-12-21T01:00:00Z');
  const bundleTime = new Date('2026-12-21T01:01:00Z');
  for (const p of [pkgPath, confPath, mainRsPath, hooksPath, frontendFile, frontendAsset]) {
    fs.utimesSync(p, inputTime, inputTime);
  }
  fs.utimesSync(exePath, exeTime, exeTime);
  // As in a real build: the bundler writes the exe back after it has made the setup.
  const setupTime = new Date(exeTime.getTime() - 55);
  fs.utimesSync(setupPath, setupTime, setupTime);
  fs.utimesSync(zipPath, bundleTime, bundleTime);

  const keyPath = path.join(makeTempDir('ae64-release-key-'), 'dummy.key');
  fs.writeFileSync(keyPath, 'dummy-key-file', 'utf8');

  return {
    root,
    targetDir,
    exePath,
    setupPath,
    zipPath,
    keyPath,
    confPath,
    mainRsPath,
    hooksPath,
    frontendDir,
    frontendFile,
    frontendAsset,
    actualExe,
    actualZip,
  };
}

describe('target folder resolution & precedence (DUP-R2)', () => {
  it('prefers --target, then absolute CARGO_TARGET_DIR, then src-tauri/target default', () => {
    const root = makeTempDir('ae64-target-root-');
    const cliTarget = path.join(os.tmpdir(), 'ae64-cli-target');
    const envTarget = path.join(os.tmpdir(), 'ae64-env-target');

    expect(resolveTargetDir({ root, targetArg: cliTarget, env: { CARGO_TARGET_DIR: envTarget } })).toBe(
      path.resolve(cliTarget),
    );
    expect(resolveTargetDir({ root, targetArg: null, env: { CARGO_TARGET_DIR: envTarget } })).toBe(
      path.resolve(envTarget),
    );
    expect(resolveTargetDir({ root, targetArg: null, env: {} })).toBe(path.join(root, 'src-tauri', 'target'));
    expect(resolveTargetDir({ root, targetArg: null, env: { CARGO_TARGET_DIR: '   ' } })).toBe(
      path.join(root, 'src-tauri', 'target'),
    );
  });

  it('refuses a relative CARGO_TARGET_DIR with a clear message', () => {
    const root = makeTempDir('ae64-target-rel-');
    for (const bad of ['target-alt', './target-alt', '../target-alt', '\\target-alt']) {
      expect(() => resolveTargetDir({ root, targetArg: null, env: { CARGO_TARGET_DIR: bad } }), bad).toThrow(
        /CARGO_TARGET_DIR must be an absolute path/i,
      );
    }
  });

  it('packPortableZip and prepareReleaseFiles both honor --target > CARGO_TARGET_DIR > default', () => {
    const kp = makeMinisignKeyPair();
    const repo = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });

    // 1. CARGO_TARGET_DIR picks up targetDir when --target is omitted
    const zipped: Array<{ exe: string; zip: string }> = [];
    const pack1 = packPortableZip({
      root: repo.root,
      env: { CARGO_TARGET_DIR: repo.targetDir },
      runZip: (args) => {
        zipped.push(args);
        fs.writeFileSync(args.zip, repo.actualZip);
      },
    });
    expect(pack1.targetDir).toBe(path.resolve(repo.targetDir));
    expect(zipped).toHaveLength(1);

    // 2. --target overrides a bad/different CARGO_TARGET_DIR
    const pack2 = packPortableZip({
      root: repo.root,
      targetArg: repo.targetDir,
      env: { CARGO_TARGET_DIR: 'relative-should-be-ignored' },
      runZip: (args) => {
        fs.writeFileSync(args.zip, repo.actualZip);
      },
    });
    expect(pack2.targetDir).toBe(path.resolve(repo.targetDir));

    // 3. prepareReleaseFiles reads CARGO_TARGET_DIR when targetDir is omitted
    const outDir = makeTempDir('ae64-env-out-');
    const res = prepareReleaseFiles({
      root: repo.root,
      keyPath: repo.keyPath,
      outDir,
      env: { CARGO_TARGET_DIR: repo.targetDir },
      signFile: ({ filePath, version }) =>
        kp.sign(fs.readFileSync(filePath), {
          trustedComment: `timestamp:1700000000\tfile:${path.basename(filePath)}\tversion:${version}`,
        }),
    });
    expect(res.files).toHaveLength(4);
  });
});

describe('exe version & freshness guards (DUP-R2)', () => {
  it('reads ProductVersion and FileVersion from PE VS_VERSION_INFO and refuses mismatches', () => {
    const kp = makeMinisignKeyPair();
    const okExe = makeExeBytes({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    expect(readPeVersionInfo(okExe)).toEqual({ productVersion: '0.4.0', fileVersion: '0.4.0' });
    expect(() => assertExeVersion(okExe, '0.4.0', 'exe')).not.toThrow();

    expect(() => assertExeVersion(okExe, '0.5.0', 'exe')).toThrow(/ProductVersion \(0\.4\.0\).*0\.5\.0/i);

    const badFileVer = makeExeBytes({ productVersion: '0.4.0', fileVersion: '0.3.1', pubkey: kp.pubkeyBase64 });
    expect(() => assertExeVersion(badFileVer, '0.4.0', 'exe')).toThrow(/FileVersion \(0\.3\.1\).*0\.4\.0/i);

    const noVer = makeExeBytes({ productVersion: null, fileVersion: null, pubkey: kp.pubkeyBase64 });
    expect(() => assertExeVersion(noVer, '0.4.0', 'exe')).toThrow(/missing Windows version info/i);
  });

  it('packPortableZip refuses wrong-version exe, stale exe older than frontendDist or shell inputs, and allows valid incremental build', () => {
    const kp = makeMinisignKeyPair();
    const runZip = vi.fn();

    // Wrong version in exe (e.g. old 0.3.1 exe while package.json is 0.4.0)
    const wrongVer = makeFakeRepo({
      version: '0.4.0',
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ version: '0.3.1', pubkey: kp.pubkeyBase64 }),
    });
    expect(() => packPortableZip({ root: wrongVer.root, targetArg: wrongVer.targetDir, runZip })).toThrow(
      /ProductVersion \(0\.3\.1\)/i,
    );

    // Exe older than nested frontendDist asset (using a custom frontendDist path)
    const staleFrontend = makeFakeRepo({
      version: '0.4.0',
      pubkey: kp.pubkeyBase64,
      frontendRel: '../custom-dist',
    });
    const newer = new Date('2026-12-21T02:00:00Z');
    fs.utimesSync(staleFrontend.frontendAsset, newer, newer);
    expect(() => packPortableZip({ root: staleFrontend.root, targetArg: staleFrontend.targetDir, runZip })).toThrow(
      /older than frontend asset/i,
    );

    // Exe older than src-tauri/tauri.conf.json
    const staleConf = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleConf.confPath, newer, newer);
    expect(() => packPortableZip({ root: staleConf.root, targetArg: staleConf.targetDir, runZip })).toThrow(
      /older than.*tauri\.conf\.json/i,
    );

    // Exe older than src-tauri/src/main.rs
    const staleSrc = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleSrc.mainRsPath, newer, newer);
    expect(() => packPortableZip({ root: staleSrc.root, targetArg: staleSrc.targetDir, runZip })).toThrow(
      /older than.*main\.rs/i,
    );

    // Empty / missing frontendDist
    const missingFrontend = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    fs.rmSync(missingFrontend.frontendDir, { recursive: true, force: true });
    expect(() => packPortableZip({ root: missingFrontend.root, targetArg: missingFrontend.targetDir, runZip })).toThrow(
      /Frontend build directory not found/i,
    );

    expect(runZip).not.toHaveBeenCalled();

    // Valid incremental build: installer-hooks.nsh edited (NSIS input, not exe input) -> portable-zip still passes!
    const incremental = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    fs.utimesSync(incremental.hooksPath, newer, newer);
    expect(() => packPortableZip({ root: incremental.root, targetArg: incremental.targetDir, runZip })).not.toThrow();
    expect(runZip).toHaveBeenCalledTimes(1);
  });

  it('assertExeFresh rejects missing or empty frontendDist', () => {
    const kp = makeMinisignKeyPair();
    const repo = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    fs.unlinkSync(repo.frontendFile);
    fs.unlinkSync(repo.frontendAsset);
    const tauriConf = JSON.parse(fs.readFileSync(repo.confPath, 'utf8'));
    expect(() => assertExeFresh({ root: repo.root, exePath: repo.exePath, tauriConf })).toThrow(
      /Frontend build directory is empty/i,
    );
  });
});

describe('minisign verification', () => {
  it('verifies prehashed (ED) and legacy (Ed) signatures from an in-memory key pair', () => {
    const kp = makeMinisignKeyPair();
    const data = Buffer.from('EverDriver binary payload');

    const sigED = kp.sign(data, { mode: 'ED' });
    expect(verifyMinisignSignature(data, sigED, kp.pubkeyBase64, { expectedVersion: '0.4.0' }).alg).toBe('ED');

    const sigEd = kp.sign(data, { mode: 'Ed' });
    expect(verifyMinisignSignature(data, sigEd, kp.pubkeyBase64, { expectedVersion: '0.4.0' }).alg).toBe('Ed');
  });

  it('verifies known tauri-plugin-updater / minisign-verify test vectors (ED and Ed)', () => {
    const tauriPub = Buffer.from(
      'untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe',
      'utf8',
    ).toString('base64');
    const tauriSig = Buffer.from(
      'untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==',
      'utf8',
    ).toString('base64');
    expect(verifyMinisignSignature(Buffer.from('test'), tauriSig, tauriPub, { expectedVersion: '2.0.0' }).alg).toBe('ED');

    const legacyPub = Buffer.from(
      'untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3',
      'utf8',
    ).toString('base64');
    const legacySig = Buffer.from(
      'untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\ntrusted comment: timestamp:1555779966\tfile:test\nQtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==',
      'utf8',
    ).toString('base64');
    expect(verifyMinisignSignature(Buffer.from('test'), legacySig, legacyPub).alg).toBe('Ed');
  });

  it('rejects tampered data, wrong key/keyId, tampered trusted comment/global sig, missing signed version, and version mismatch', () => {
    const kp1 = makeMinisignKeyPair();
    const kp2 = makeMinisignKeyPair();
    const kpSameId = makeMinisignKeyPair(kp1.keyId);
    const data = Buffer.from('original setup bytes');
    const sig = kp1.sign(data);

    expect(() => verifyMinisignSignature(Buffer.from('tampered setup bytes'), sig, kp1.pubkeyBase64)).toThrow(
      /file signature/i,
    );
    expect(() => verifyMinisignSignature(data, sig, kp2.pubkeyBase64)).toThrow(/key ID mismatch/i);
    expect(() => verifyMinisignSignature(data, sig, kpSameId.pubkeyBase64)).toThrow(/file signature/i);

    const badIdSig = kp1.sign(data, { keyIdOverride: randomBytes(8) });
    expect(() => verifyMinisignSignature(data, badIdSig, kp1.pubkeyBase64)).toThrow(/key ID mismatch/i);

    const rawSigText = Buffer.from(sig, 'base64').toString('utf8');
    const tamperedComment = Buffer.from(rawSigText.replace('version:0.4.0', 'version:9.9.9'), 'utf8').toString('base64');
    expect(() => verifyMinisignSignature(data, tamperedComment, kp1.pubkeyBase64)).toThrow(/global signature/i);

    const lines = rawSigText.split('\n');
    const badGlobal = Buffer.from(lines[3], 'base64');
    badGlobal[0] ^= 0xff;
    lines[3] = badGlobal.toString('base64');
    const tamperedGlobal = Buffer.from(lines.join('\n'), 'utf8').toString('base64');
    expect(() => verifyMinisignSignature(data, tamperedGlobal, kp1.pubkeyBase64)).toThrow(/global signature/i);

    const unversionedSig = kp1.sign(data, { trustedComment: 'timestamp:1700000000\tfile:EverDriver_0.4.0_x64-setup.exe' });
    expect(() => verifyMinisignSignature(data, unversionedSig, kp1.pubkeyBase64, { expectedVersion: '0.4.0' })).toThrow(
      /missing signed version/i,
    );

    expect(() => verifyMinisignSignature(data, sig, kp1.pubkeyBase64, { expectedVersion: '0.5.0' })).toThrow(
      /version mismatch/i,
    );
  });

  it('rejects the placeholder public key and malformed inputs', () => {
    expect(() => parseMinisignPubkey(PLACEHOLDER_PUBKEY)).toThrow(/placeholder/i);
    expect(() => parseMinisignPubkey('')).toThrow(/placeholder/i);
    expect(() => parseMinisignPubkey('not valid base64!')).toThrow(/base64/i);
  });
});

describe('validateTauriConfig (DUP-5 & requireSignedVersion)', () => {
  it('accepts valid production config (with allowDowngrades absent or false)', () => {
    const kp = makeMinisignKeyPair();
    expect(validateTauriConfig(makeValidConf(kp.pubkeyBase64))).toEqual({
      endpoint: EXPECTED_ENDPOINT,
      pubkey: kp.pubkeyBase64,
    });
    expect(validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { allowDowngrades: false } }))).toEqual({
      endpoint: EXPECTED_ENDPOINT,
      pubkey: kp.pubkeyBase64,
    });
  });

  it('refuses every unsafe or test config combination', () => {
    const kp = makeMinisignKeyPair();
    expect(() => validateTauriConfig(makeValidConf(PLACEHOLDER_PUBKEY))).toThrow(/placeholder/i);
    expect(() => validateTauriConfig(makeValidConf(kp.pubkeyBase64, { bundle: { createUpdaterArtifacts: true } }))).toThrow(
      /createUpdaterArtifacts/i,
    );
    expect(() => validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { endpoints: [] } }))).toThrow(/endpoints/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { endpoints: ['http://127.0.0.1:8000/latest.json'] } })),
    ).toThrow(/endpoints/i);
    expect(() =>
      validateTauriConfig(
        makeValidConf(kp.pubkeyBase64, { updater: { endpoints: [EXPECTED_ENDPOINT, 'https://example.com/latest.json'] } }),
      ),
    ).toThrow(/endpoints/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { dangerousInsecureTransportProtocol: true } })),
    ).toThrow(/dangerousInsecureTransportProtocol/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { 'dangerous-insecure-transport-protocol': true } })),
    ).toThrow(/dangerousInsecureTransportProtocol/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { requireSignedVersion: false } })),
    ).toThrow(/requireSignedVersion/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { requireSignedVersion: undefined } })),
    ).toThrow(/requireSignedVersion/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { allowDowngrades: true } })),
    ).toThrow(/allowDowngrades/i);
    expect(() =>
      validateTauriConfig(makeValidConf(kp.pubkeyBase64, { updater: { 'allow-downgrades': true } })),
    ).toThrow(/allowDowngrades/i);
  });
});

describe('zip reader, bundle marker (DUP-4), and embedded config checks (DUP-5)', () => {
  it('reads stored (0) and deflated (8) single-file zips and rejects bad CRC, wrong name, or multi-entry zips', () => {
    const payload = Buffer.from('EverDriver portable exe payload '.repeat(20), 'utf8');

    const stored = makeZip([{ name: 'ae64-control.exe', data: payload, method: 0 }]);
    expect(readSingleFileZip(stored).data).toEqual(payload);

    const deflated = makeZip([{ name: 'ae64-control.exe', data: payload, method: 8 }]);
    expect(readSingleFileZip(deflated).data).toEqual(payload);

    const badCrc = Buffer.from(stored);
    const dataOffset = 30 + 'ae64-control.exe'.length;
    badCrc[dataOffset] ^= 0xff;
    expect(() => readSingleFileZip(badCrc)).toThrow(/CRC-32 mismatch/i);

    const wrongName = makeZip([{ name: 'other.exe', data: payload, method: 0 }]);
    expect(() => readSingleFileZip(wrongName)).toThrow(/expected entry ae64-control\.exe/i);

    const multi = makeZip([
      { name: 'ae64-control.exe', data: payload, method: 0 },
      { name: 'extra.txt', data: Buffer.from('hi'), method: 0 },
    ]);
    expect(() => readSingleFileZip(multi)).toThrow(/expected 1 entry, found 2/i);

    expect(() => readSingleFileZip(Buffer.from('not a zip'))).toThrow(/Invalid zip/i);
  });

  it('distinguishes portable marker (UNK + match-arm NSS) from NSIS-patched binary (NSS only) and missing marker', () => {
    const kp = makeMinisignKeyPair();
    const realPortable = makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_PORTABLE, includeMatchArmNss: true });
    expect(() => assertPortableBundleMarker(realPortable, 'exe')).not.toThrow();

    const patchedNsis = makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS, includeMatchArmNss: true });
    expect(() => assertPortableBundleMarker(patchedNsis, 'exe')).toThrow(/marked as NSIS/i);

    const noMarker = makeExeBytes({ pubkey: kp.pubkeyBase64, marker: '', includeMatchArmNss: false });
    expect(() => assertPortableBundleMarker(noMarker, 'exe')).toThrow(/missing portable bundle marker/i);
  });

  it('verifies embedded endpoint and pubkey strings in exe bytes', () => {
    const kp = makeMinisignKeyPair();
    const ok = makeExeBytes({ pubkey: kp.pubkeyBase64 });
    expect(() => assertEmbeddedConfig(ok, { endpoint: EXPECTED_ENDPOINT, pubkey: kp.pubkeyBase64 }, 'exe')).not.toThrow();

    const noEndpoint = makeExeBytes({ endpoint: 'http://127.0.0.1/latest.json', pubkey: kp.pubkeyBase64 });
    expect(() => assertEmbeddedConfig(noEndpoint, { endpoint: EXPECTED_ENDPOINT, pubkey: kp.pubkeyBase64 }, 'exe')).toThrow(
      /endpoint/i,
    );

    const noPubkey = makeExeBytes({ pubkey: 'DIFFERENT_PUBKEY' });
    expect(() => assertEmbeddedConfig(noPubkey, { endpoint: EXPECTED_ENDPOINT, pubkey: kp.pubkeyBase64 }, 'exe')).toThrow(
      /pubkey/i,
    );
  });
});

describe('pure helpers', () => {
  it('buildLatestJson formats RFC 3339 UTC pub_date and GitHub release URL', () => {
    const out = buildLatestJson({
      version: '0.4.0',
      signature: '  ABC123==\n',
      pubDate: new Date('2026-12-21T02:30:45.678Z'),
    });
    expect(out).toEqual({
      version: '0.4.0',
      notes: '',
      pub_date: '2026-12-21T02:30:45Z',
      platforms: {
        'windows-x86_64': {
          signature: 'ABC123==',
          url: 'https://github.com/NovaSeele/ae64-driver/releases/download/v0.4.0/EverDriver_0.4.0_x64-setup.exe',
        },
      },
    });
  });

  it('formatSha256Sums and parseSha256Sums round-trip LF lines and reject CRLF / malformed lines', () => {
    const a = Buffer.from('alpha');
    const b = Buffer.from('beta');
    const txt = formatSha256Sums([
      { name: 'a.exe', data: a },
      { name: 'b.zip', data: b },
    ]);
    expect(txt).toBe(`${sha256Hex(a)}  a.exe\n${sha256Hex(b)}  b.zip\n`);
    expect(txt).not.toContain('\r');

    const parsed = parseSha256Sums(txt);
    expect(parsed.get('a.exe')).toBe(sha256Hex(a));
    expect(parsed.get('b.zip')).toBe(sha256Hex(b));

    expect(() => parseSha256Sums(txt.replace(/\n/g, '\r\n'))).toThrow(/LF/i);
    expect(() => parseSha256Sums('bad line\n')).toThrow(/Invalid SHA256SUMS/i);
  });

  it('parseArgs supports --key mode and --verify mode and rejects invalid combinations', () => {
    expect(parseArgs(['--key', 'k.key', '--out=out', '--target', 'tgt'])).toEqual({
      key: 'k.key',
      verify: null,
      out: 'out',
      target: 'tgt',
    });
    expect(parseArgs(['--verify', 'dl', '--out', 'out'])).toEqual({
      key: null,
      verify: 'dl',
      out: 'out',
      target: null,
    });
    expect(() => parseArgs([])).toThrow(/--key|--verify/);
    expect(() => parseArgs(['--verify', 'dl', '--key', 'k.key'])).toThrow(/Cannot combine/);
    expect(() => parseArgs(['--verify', 'dl', '--target', 'tgt'])).toThrow(/Cannot combine/);
    expect(() => parseArgs(['--key'])).toThrow(/Missing value/);
    expect(() => parseArgs(['--key', 'k.key', '--bogus'])).toThrow(/Unknown argument/);
  });
});

describe('prepareReleaseFiles', () => {
  it('refuses while tauri.conf.json still has placeholder pubkey or unsafe settings (never invokes signer)', () => {
    const { root, targetDir, keyPath } = makeFakeRepo({ pubkey: PLACEHOLDER_PUBKEY });
    const outDir = makeTempDir('ae64-release-out-');
    const signFile = vi.fn(() => 'should-not-run');

    expect(() => prepareReleaseFiles({ root, keyPath, outDir, targetDir, signFile })).toThrow(/placeholder/i);
    expect(signFile).not.toHaveBeenCalled();
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('refuses missing/stale artifacts, wrong exe version, NSIS-marked exe in target or zip, or missing embedded config in either exe', () => {
    const kp = makeMinisignKeyPair();
    const signFile = vi.fn(({ filePath }: { filePath: string }) => kp.sign(fs.readFileSync(filePath)));

    const missingSetup = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.unlinkSync(missingSetup.setupPath);
    expect(() =>
      prepareReleaseFiles({ root: missingSetup.root, keyPath: missingSetup.keyPath, targetDir: missingSetup.targetDir, signFile }),
    ).toThrow(/NSIS setup not found/i);

    const missingZip = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.unlinkSync(missingZip.zipPath);
    expect(() =>
      prepareReleaseFiles({ root: missingZip.root, keyPath: missingZip.keyPath, targetDir: missingZip.targetDir, signFile }),
    ).toThrow(/Portable zip not found/i);

    const missingExe = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.unlinkSync(missingExe.exePath);
    expect(() =>
      prepareReleaseFiles({ root: missingExe.root, keyPath: missingExe.keyPath, targetDir: missingExe.targetDir, signFile }),
    ).toThrow(/Release exe not found/i);

    const older = new Date('2026-12-21T00:00:00Z');
    const newer = new Date('2026-12-21T02:00:00Z');
    const staleSetup = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleSetup.setupPath, older, older);
    expect(() =>
      prepareReleaseFiles({ root: staleSetup.root, keyPath: staleSetup.keyPath, targetDir: staleSetup.targetDir, signFile }),
    ).toThrow(/NSIS setup .*is older than frontend asset/i);

    // Setup built before the last frontend build, however close to the exe it is
    const setupBeforeFrontend = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    const between = new Date('2026-12-21T00:59:59.980Z'); // setup at .945, exe at 01:00:00
    fs.utimesSync(setupBeforeFrontend.frontendAsset, between, between);
    expect(() =>
      prepareReleaseFiles({ root: setupBeforeFrontend.root, keyPath: setupBeforeFrontend.keyPath, targetDir: setupBeforeFrontend.targetDir, signFile }),
    ).toThrow(/NSIS setup .*is older than frontend asset/i);

    // Setup of another version under this version's file name
    const wrongSetupVer = makeFakeRepo({ pubkey: kp.pubkeyBase64, setupBytes: makeExeBytes({ version: '0.3.9', pubkey: kp.pubkeyBase64 }) });
    expect(() =>
      prepareReleaseFiles({ root: wrongSetupVer.root, keyPath: wrongSetupVer.keyPath, targetDir: wrongSetupVer.targetDir, signFile }),
    ).toThrow(/setup\.exe ProductVersion \(0\.3\.9\) does not match/i);

    // NSIS setup older than installer-hooks.nsh
    const staleHooks = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleHooks.hooksPath, newer, newer);
    expect(() =>
      prepareReleaseFiles({ root: staleHooks.root, keyPath: staleHooks.keyPath, targetDir: staleHooks.targetDir, signFile }),
    ).toThrow(/NSIS setup .*is older.*installer-hooks\.nsh/i);

    const staleZip = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleZip.zipPath, older, older);
    expect(() =>
      prepareReleaseFiles({ root: staleZip.root, keyPath: staleZip.keyPath, targetDir: staleZip.targetDir, signFile }),
    ).toThrow(/zip is older/i);

    // Exe older than frontendDist
    const staleExeFrontend = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleExeFrontend.frontendFile, newer, newer);
    expect(() =>
      prepareReleaseFiles({
        root: staleExeFrontend.root,
        keyPath: staleExeFrontend.keyPath,
        targetDir: staleExeFrontend.targetDir,
        signFile,
      }),
    ).toThrow(/older than frontend asset/i);

    // Wrong ProductVersion in target exe or zip exe
    const wrongExeVer = makeFakeRepo({
      version: '0.4.0',
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ version: '0.3.1', pubkey: kp.pubkeyBase64 }),
    });
    expect(() =>
      prepareReleaseFiles({ root: wrongExeVer.root, keyPath: wrongExeVer.keyPath, targetDir: wrongExeVer.targetDir, signFile }),
    ).toThrow(/ProductVersion \(0\.3\.1\)/i);

    const wrongZipVer = makeFakeRepo({
      version: '0.4.0',
      pubkey: kp.pubkeyBase64,
      zipExeBytes: makeExeBytes({ version: '0.3.1', pubkey: kp.pubkeyBase64 }),
    });
    expect(() =>
      prepareReleaseFiles({ root: wrongZipVer.root, keyPath: wrongZipVer.keyPath, targetDir: wrongZipVer.targetDir, signFile }),
    ).toThrow(/ProductVersion \(0\.3\.1\)/i);

    const nsisZip = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }),
    });
    expect(() =>
      prepareReleaseFiles({ root: nsisZip.root, keyPath: nsisZip.keyPath, targetDir: nsisZip.targetDir, signFile }),
    ).toThrow(/marked as NSIS/i);

    const nsisExe = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }),
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_PORTABLE }),
    });
    expect(() =>
      prepareReleaseFiles({ root: nsisExe.root, keyPath: nsisExe.keyPath, targetDir: nsisExe.targetDir, signFile }),
    ).toThrow(/marked as NSIS/i);

    const overrideExe = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ endpoint: 'http://localhost:9999/latest.json', pubkey: kp.pubkeyBase64 }),
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64 }),
    });
    expect(() =>
      prepareReleaseFiles({ root: overrideExe.root, keyPath: overrideExe.keyPath, targetDir: overrideExe.targetDir, signFile }),
    ).toThrow(/endpoint/i);

    const overrideZip = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      zipExeBytes: makeExeBytes({ pubkey: 'OTHER_PUBKEY' }),
    });
    expect(() =>
      prepareReleaseFiles({ root: overrideZip.root, keyPath: overrideZip.keyPath, targetDir: overrideZip.targetDir, signFile }),
    ).toThrow(/pubkey/i);

    expect(signFile).not.toHaveBeenCalled();
  });

  it('refuses wrong signing key or unversioned signature and leaves --out empty', () => {
    const confKey = makeMinisignKeyPair();
    const wrongKey = makeMinisignKeyPair();
    const { root, targetDir, keyPath } = makeFakeRepo({ pubkey: confKey.pubkeyBase64 });
    const outDir = makeTempDir('ae64-release-out-');

    expect(() =>
      prepareReleaseFiles({
        root,
        keyPath,
        outDir,
        targetDir,
        signFile: ({ filePath }) => wrongKey.sign(fs.readFileSync(filePath)),
      }),
    ).toThrow(/key ID mismatch/i);
    expect(fs.readdirSync(outDir)).toEqual([]);

    expect(() =>
      prepareReleaseFiles({
        root,
        keyPath,
        outDir,
        targetDir,
        signFile: ({ filePath }) =>
          confKey.sign(fs.readFileSync(filePath), { trustedComment: 'timestamp:1700000000\tfile:setup.exe' }),
      }),
    ).toThrow(/missing signed version/i);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('writes setup, zip, latest.json and SHA256SUMS.txt (including latest.json) when all checks pass', () => {
    const kp = makeMinisignKeyPair();
    const setupBytes = makeExeBytes({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    const { root, targetDir, keyPath, actualZip } = makeFakeRepo({
      version: '0.4.0',
      pubkey: kp.pubkeyBase64,
      setupBytes,
    });
    const outDir = makeTempDir('ae64-release-out-');
    const fixedNow = new Date('2026-12-21T02:00:00.000Z');

    const res = prepareReleaseFiles({
      root,
      keyPath,
      outDir,
      targetDir,
      now: () => fixedNow,
      signFile: ({ filePath, version }) => {
        expect(path.basename(filePath)).toBe(`EverDriver_${version}_x64-setup.exe`);
        return kp.sign(fs.readFileSync(filePath), {
          trustedComment: `timestamp:1700000000\tfile:${path.basename(filePath)}\tversion:${version}`,
        });
      },
    });

    expect(fs.readdirSync(outDir).sort()).toEqual([
      'EverDriver_0.4.0_x64-portable.zip',
      'EverDriver_0.4.0_x64-setup.exe',
      'SHA256SUMS.txt',
      'latest.json',
    ]);

    const latestBytes = fs.readFileSync(path.join(outDir, 'latest.json'));
    expect(latestBytes.toString('utf8')).not.toContain('\r');
    const sumsRaw = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8');
    expect(sumsRaw).toBe(
      `${sha256Hex(setupBytes)}  EverDriver_0.4.0_x64-setup.exe\n` +
        `${sha256Hex(actualZip)}  EverDriver_0.4.0_x64-portable.zip\n` +
        `${sha256Hex(latestBytes)}  latest.json\n`,
    );
    expect(res.outDir).toBe(outDir);
  });
});

describe('verifyReleaseDir (DUP-6 --verify)', () => {
  function buildPreparedRelease() {
    const kp = makeMinisignKeyPair();
    const setupBytes = makeExeBytes({ version: '0.4.0', pubkey: kp.pubkeyBase64 });
    const repo = makeFakeRepo({ version: '0.4.0', pubkey: kp.pubkeyBase64, setupBytes });
    const outDir = makeTempDir('ae64-release-out-');
    prepareReleaseFiles({
      root: repo.root,
      keyPath: repo.keyPath,
      outDir,
      targetDir: repo.targetDir,
      now: () => new Date('2026-12-21T02:00:00.000Z'),
      signFile: ({ filePath, version }) =>
        kp.sign(fs.readFileSync(filePath), {
          trustedComment: `timestamp:1700000000\tfile:${path.basename(filePath)}\tversion:${version}`,
        }),
    });
    const downloadDir = makeTempDir('ae64-release-dl-');
    for (const name of fs.readdirSync(outDir)) {
      fs.copyFileSync(path.join(outDir, name), path.join(downloadDir, name));
    }
    return { kp, repo, outDir, downloadDir };
  }

  function rewriteSums(dir: string, version = '0.4.0') {
    const names = [`EverDriver_${version}_x64-setup.exe`, `EverDriver_${version}_x64-portable.zip`, 'latest.json'];
    const sums = formatSha256Sums(names.map((name) => ({ name, data: fs.readFileSync(path.join(dir, name)) })));
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums, 'utf8');
  }

  it('verifies a downloaded draft folder on its own and byte-for-byte against --out', () => {
    const { repo, outDir, downloadDir } = buildPreparedRelease();
    expect(verifyReleaseDir({ root: repo.root, verifyDir: downloadDir }).version).toBe('0.4.0');
    expect(verifyReleaseDir({ root: repo.root, verifyDir: downloadDir, compareDir: outDir }).version).toBe('0.4.0');
  });

  it('refuses missing file, SHA-256 mismatch, missing latest.json in SHA256SUMS.txt, bad latest.json, bad signature, wrong zip exe version, NSIS zip, and --out byte mismatch', () => {
    const c1 = buildPreparedRelease();
    fs.unlinkSync(path.join(c1.downloadDir, 'latest.json'));
    expect(() => verifyReleaseDir({ root: c1.repo.root, verifyDir: c1.downloadDir })).toThrow(/Missing release file/i);

    const c2 = buildPreparedRelease();
    fs.appendFileSync(path.join(c2.downloadDir, 'EverDriver_0.4.0_x64-setup.exe'), 'X');
    expect(() => verifyReleaseDir({ root: c2.repo.root, verifyDir: c2.downloadDir })).toThrow(/SHA-256 mismatch/i);

    const c3 = buildPreparedRelease();
    const lines = fs
      .readFileSync(path.join(c3.downloadDir, 'SHA256SUMS.txt'), 'utf8')
      .split('\n')
      .filter((l) => l && !l.endsWith('latest.json'));
    fs.writeFileSync(path.join(c3.downloadDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
    expect(() => verifyReleaseDir({ root: c3.repo.root, verifyDir: c3.downloadDir })).toThrow(/entry count mismatch/i);

    const c4 = buildPreparedRelease();
    const latest4 = JSON.parse(fs.readFileSync(path.join(c4.downloadDir, 'latest.json'), 'utf8'));
    latest4.platforms['windows-x86_64'].url = 'https://evil.example/setup.exe';
    fs.writeFileSync(path.join(c4.downloadDir, 'latest.json'), `${JSON.stringify(latest4, null, 2)}\n`, 'utf8');
    rewriteSums(c4.downloadDir);
    expect(() => verifyReleaseDir({ root: c4.repo.root, verifyDir: c4.downloadDir })).toThrow(/url mismatch/i);

    const c5 = buildPreparedRelease();
    const latest5 = JSON.parse(fs.readFileSync(path.join(c5.downloadDir, 'latest.json'), 'utf8'));
    latest5.version = '0.9.9';
    fs.writeFileSync(path.join(c5.downloadDir, 'latest.json'), `${JSON.stringify(latest5, null, 2)}\n`, 'utf8');
    rewriteSums(c5.downloadDir);
    expect(() => verifyReleaseDir({ root: c5.repo.root, verifyDir: c5.downloadDir })).toThrow(/version mismatch/i);

    const c6 = buildPreparedRelease();
    fs.appendFileSync(path.join(c6.downloadDir, 'EverDriver_0.4.0_x64-setup.exe'), 'Z');
    rewriteSums(c6.downloadDir);
    expect(() => verifyReleaseDir({ root: c6.repo.root, verifyDir: c6.downloadDir })).toThrow(/file signature/i);

    const c7 = buildPreparedRelease();
    const badZip = makeZip([
      { name: 'ae64-control.exe', data: makeExeBytes({ pubkey: c7.kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }), method: 8 },
    ]);
    fs.writeFileSync(path.join(c7.downloadDir, 'EverDriver_0.4.0_x64-portable.zip'), badZip);
    rewriteSums(c7.downloadDir);
    expect(() => verifyReleaseDir({ root: c7.repo.root, verifyDir: c7.downloadDir })).toThrow(/marked as NSIS/i);

    // Wrong version in portable zip exe
    const c7b = buildPreparedRelease();
    const oldVerZip = makeZip([
      { name: 'ae64-control.exe', data: makeExeBytes({ version: '0.3.1', pubkey: c7b.kp.pubkeyBase64 }), method: 8 },
    ]);
    fs.writeFileSync(path.join(c7b.downloadDir, 'EverDriver_0.4.0_x64-portable.zip'), oldVerZip);
    rewriteSums(c7b.downloadDir);
    expect(() => verifyReleaseDir({ root: c7b.repo.root, verifyDir: c7b.downloadDir })).toThrow(/ProductVersion \(0\.3\.1\)/i);

    const c8 = buildPreparedRelease();
    const latest8 = JSON.parse(fs.readFileSync(path.join(c8.downloadDir, 'latest.json'), 'utf8'));
    latest8.pub_date = '2026-12-21T03:00:00Z';
    fs.writeFileSync(path.join(c8.downloadDir, 'latest.json'), `${JSON.stringify(latest8, null, 2)}\n`, 'utf8');
    rewriteSums(c8.downloadDir);
    expect(verifyReleaseDir({ root: c8.repo.root, verifyDir: c8.downloadDir }).version).toBe('0.4.0');
    expect(() => verifyReleaseDir({ root: c8.repo.root, verifyDir: c8.downloadDir, compareDir: c8.outDir })).toThrow(
      /Byte mismatch/i,
    );
  });
});

// The public half of the EverDriver update key. Installed apps only accept updates signed with it: changing it here
// cuts them off from every later release.
const EVERDRIVER_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDBDRkM0NDVEOTJCQjg5NjQKUldSa2lidVNYVVQ4REpFaWRSNmM4elJialZZcFBiTG56bFNPVzZYVDQvUnVvTHg5TTYyZkFTZksK';

describe('repo tauri.conf.json invariants', () => {
  it('keeps the EverDriver public key, requireSignedVersion true, createUpdaterArtifacts false, and exact endpoint', () => {
    const conf = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      bundle: { createUpdaterArtifacts: boolean };
      plugins: {
        updater: {
          endpoints: string[];
          pubkey: string;
          requireSignedVersion: boolean;
          windows: { installMode: string };
        };
      };
    };
    expect(conf.bundle.createUpdaterArtifacts).toBe(false);
    expect(conf.plugins.updater).toEqual({
      endpoints: [EXPECTED_ENDPOINT],
      pubkey: EVERDRIVER_PUBKEY,
      requireSignedVersion: true,
      windows: { installMode: 'passive' },
    });
    expect(() => validateTauriConfig(conf)).not.toThrow();
  });
});
