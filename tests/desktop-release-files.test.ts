import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32 as zlibCrc32, deflateRawSync } from 'node:zlib';
import {
  BUNDLE_MARKER_NSIS,
  BUNDLE_MARKER_PORTABLE,
  EXPECTED_ENDPOINT,
  PLACEHOLDER_PUBKEY,
  assertEmbeddedConfig,
  assertPortableBundleMarker,
  buildLatestJson,
  formatSha256Sums,
  parseArgs,
  parseMinisignPubkey,
  parseSha256Sums,
  prepareReleaseFiles,
  readSingleFileZip,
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
  endpoint = EXPECTED_ENDPOINT,
  pubkey,
  marker = BUNDLE_MARKER_PORTABLE,
  includeMatchArmNss = true,
}: {
  endpoint?: string;
  pubkey: string;
  marker?: string;
  includeMatchArmNss?: boolean;
}): Buffer {
  const parts = ['MZ-fake-ae64-control', marker];
  if (includeMatchArmNss) parts.push(BUNDLE_MARKER_NSIS);
  if (endpoint) parts.push(endpoint);
  if (pubkey) parts.push(pubkey);
  return Buffer.from(parts.join('\0'), 'utf8');
}

function makeValidConf(pubkey: string, overrides: { bundle?: Record<string, unknown>; updater?: Record<string, unknown> } = {}) {
  return {
    bundle: {
      createUpdaterArtifacts: false,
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
  setupBytes = Buffer.from('MZ-fake-setup-installer'),
  exeBytes,
  zipExeBytes,
  zipBytes,
}: {
  version?: string;
  pubkey: string;
  conf?: unknown;
  setupBytes?: Buffer;
  exeBytes?: Buffer;
  zipExeBytes?: Buffer;
  zipBytes?: Buffer;
}) {
  const root = makeTempDir('ae64-release-repo-');
  fs.mkdirSync(path.join(root, 'src-tauri'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }), 'utf8');
  fs.writeFileSync(
    path.join(root, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify(conf ?? makeValidConf(pubkey)),
    'utf8',
  );

  const actualExe = exeBytes ?? makeExeBytes({ pubkey });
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

  const baseTime = new Date('2026-12-21T01:00:00Z');
  const newerTime = new Date('2026-12-21T01:01:00Z');
  fs.utimesSync(exePath, baseTime, baseTime);
  fs.utimesSync(setupPath, newerTime, newerTime);
  fs.utimesSync(zipPath, newerTime, newerTime);

  const keyPath = path.join(makeTempDir('ae64-release-key-'), 'dummy.key');
  fs.writeFileSync(keyPath, 'dummy-key-file', 'utf8');

  return { root, targetDir, exePath, setupPath, zipPath, keyPath, actualExe, actualZip };
}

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

    // Missing version: in trusted comment must fail when expectedVersion is supplied
    const unversionedSig = kp1.sign(data, { trustedComment: 'timestamp:1700000000\tfile:EverDriver_0.4.0_x64-setup.exe' });
    expect(() => verifyMinisignSignature(data, unversionedSig, kp1.pubkeyBase64, { expectedVersion: '0.4.0' })).toThrow(
      /missing signed version/i,
    );

    // Signed version mismatch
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

    // Corrupt CRC-32 in central directory (stored zip: flip a payload byte inside local data so CRC fails)
    const badCrc = Buffer.from(stored);
    const dataOffset = 30 + 'ae64-control.exe'.length;
    badCrc[dataOffset] ^= 0xff;
    expect(() => readSingleFileZip(badCrc)).toThrow(/CRC-32 mismatch/i);

    // Wrong filename
    const wrongName = makeZip([{ name: 'other.exe', data: payload, method: 0 }]);
    expect(() => readSingleFileZip(wrongName)).toThrow(/expected entry ae64-control\.exe/i);

    // Multiple entries
    const multi = makeZip([
      { name: 'ae64-control.exe', data: payload, method: 0 },
      { name: 'extra.txt', data: Buffer.from('hi'), method: 0 },
    ]);
    expect(() => readSingleFileZip(multi)).toThrow(/expected 1 entry, found 2/i);

    // Garbage
    expect(() => readSingleFileZip(Buffer.from('not a zip'))).toThrow(/Invalid zip/i);
  });

  it('distinguishes portable marker (UNK + match-arm NSS) from NSIS-patched binary (NSS only) and missing marker', () => {
    const kp = makeMinisignKeyPair();
    // Unpatched binary compiled with bundle_type() has both UNK (static) and NSS (match arm)
    const realPortable = makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_PORTABLE, includeMatchArmNss: true });
    expect(() => assertPortableBundleMarker(realPortable, 'exe')).not.toThrow();

    // Patched NSIS binary had UNK overwritten with NSS (0 UNK, 2 NSS)
    const patchedNsis = makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS, includeMatchArmNss: true });
    expect(() => assertPortableBundleMarker(patchedNsis, 'exe')).toThrow(/marked as NSIS/i);

    // Missing marker completely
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

  it('refuses missing/stale artifacts, NSIS-marked exe in target or zip, or missing embedded config in either exe', () => {
    const kp = makeMinisignKeyPair();
    const signFile = vi.fn(({ filePath }: { filePath: string }) => kp.sign(fs.readFileSync(filePath)));

    // Missing setup / zip / exe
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

    // Stale setup / zip
    const older = new Date('2026-12-21T00:00:00Z');
    const staleSetup = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleSetup.setupPath, older, older);
    expect(() =>
      prepareReleaseFiles({ root: staleSetup.root, keyPath: staleSetup.keyPath, targetDir: staleSetup.targetDir, signFile }),
    ).toThrow(/setup is older/i);

    const staleZip = makeFakeRepo({ pubkey: kp.pubkeyBase64 });
    fs.utimesSync(staleZip.zipPath, older, older);
    expect(() =>
      prepareReleaseFiles({ root: staleZip.root, keyPath: staleZip.keyPath, targetDir: staleZip.targetDir, signFile }),
    ).toThrow(/zip is older/i);

    // DUP-4: NSIS marker in portable zip exe
    const nsisZip = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }),
    });
    expect(() =>
      prepareReleaseFiles({ root: nsisZip.root, keyPath: nsisZip.keyPath, targetDir: nsisZip.targetDir, signFile }),
    ).toThrow(/marked as NSIS/i);

    // DUP-4: NSIS marker in target/release/ae64-control.exe
    const nsisExe = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }),
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64, marker: BUNDLE_MARKER_PORTABLE }),
    });
    expect(() =>
      prepareReleaseFiles({ root: nsisExe.root, keyPath: nsisExe.keyPath, targetDir: nsisExe.targetDir, signFile }),
    ).toThrow(/marked as NSIS/i);

    // DUP-5: target exe built with a --config override (missing real endpoint or pubkey)
    const overrideExe = makeFakeRepo({
      pubkey: kp.pubkeyBase64,
      exeBytes: makeExeBytes({ endpoint: 'http://localhost:9999/latest.json', pubkey: kp.pubkeyBase64 }),
      zipExeBytes: makeExeBytes({ pubkey: kp.pubkeyBase64 }),
    });
    expect(() =>
      prepareReleaseFiles({ root: overrideExe.root, keyPath: overrideExe.keyPath, targetDir: overrideExe.targetDir, signFile }),
    ).toThrow(/endpoint/i);

    // DUP-5: zip exe missing pubkey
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
    const setupBytes = Buffer.from('MZ-real-setup-0.4.0');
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
    const setupBytes = Buffer.from('MZ-real-setup-0.4.0');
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

  it('refuses missing file, SHA-256 mismatch, missing latest.json in SHA256SUMS.txt, bad latest.json, bad signature, NSIS zip, and --out byte mismatch', () => {
    // Missing file
    const c1 = buildPreparedRelease();
    fs.unlinkSync(path.join(c1.downloadDir, 'latest.json'));
    expect(() => verifyReleaseDir({ root: c1.repo.root, verifyDir: c1.downloadDir })).toThrow(/Missing release file/i);

    // Tampered setup (SHA-256 mismatch)
    const c2 = buildPreparedRelease();
    fs.appendFileSync(path.join(c2.downloadDir, 'EverDriver_0.4.0_x64-setup.exe'), 'X');
    expect(() => verifyReleaseDir({ root: c2.repo.root, verifyDir: c2.downloadDir })).toThrow(/SHA-256 mismatch/i);

    // SHA256SUMS.txt missing latest.json
    const c3 = buildPreparedRelease();
    const lines = fs.readFileSync(path.join(c3.downloadDir, 'SHA256SUMS.txt'), 'utf8').split('\n').filter((l) => l && !l.endsWith('latest.json'));
    fs.writeFileSync(path.join(c3.downloadDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
    expect(() => verifyReleaseDir({ root: c3.repo.root, verifyDir: c3.downloadDir })).toThrow(/entry count mismatch/i);

    // Wrong URL in latest.json (even with updated SHA256SUMS.txt)
    const c4 = buildPreparedRelease();
    const latest4 = JSON.parse(fs.readFileSync(path.join(c4.downloadDir, 'latest.json'), 'utf8'));
    latest4.platforms['windows-x86_64'].url = 'https://evil.example/setup.exe';
    fs.writeFileSync(path.join(c4.downloadDir, 'latest.json'), `${JSON.stringify(latest4, null, 2)}\n`, 'utf8');
    rewriteSums(c4.downloadDir);
    expect(() => verifyReleaseDir({ root: c4.repo.root, verifyDir: c4.downloadDir })).toThrow(/url mismatch/i);

    // Wrong version in latest.json (even with updated SHA256SUMS.txt)
    const c5 = buildPreparedRelease();
    const latest5 = JSON.parse(fs.readFileSync(path.join(c5.downloadDir, 'latest.json'), 'utf8'));
    latest5.version = '0.9.9';
    fs.writeFileSync(path.join(c5.downloadDir, 'latest.json'), `${JSON.stringify(latest5, null, 2)}\n`, 'utf8');
    rewriteSums(c5.downloadDir);
    expect(() => verifyReleaseDir({ root: c5.repo.root, verifyDir: c5.downloadDir })).toThrow(/version mismatch/i);

    // Tampered setup + re-hashed SHA256SUMS.txt (signature fails)
    const c6 = buildPreparedRelease();
    fs.appendFileSync(path.join(c6.downloadDir, 'EverDriver_0.4.0_x64-setup.exe'), 'Z');
    rewriteSums(c6.downloadDir);
    expect(() => verifyReleaseDir({ root: c6.repo.root, verifyDir: c6.downloadDir })).toThrow(/file signature/i);

    // Portable zip replaced with NSIS-marked exe + re-hashed SHA256SUMS.txt
    const c7 = buildPreparedRelease();
    const badZip = makeZip([
      { name: 'ae64-control.exe', data: makeExeBytes({ pubkey: c7.kp.pubkeyBase64, marker: BUNDLE_MARKER_NSIS }), method: 8 },
    ]);
    fs.writeFileSync(path.join(c7.downloadDir, 'EverDriver_0.4.0_x64-portable.zip'), badZip);
    rewriteSums(c7.downloadDir);
    expect(() => verifyReleaseDir({ root: c7.repo.root, verifyDir: c7.downloadDir })).toThrow(/marked as NSIS/i);

    // Valid download dir that differs byte-for-byte from --out (e.g. different pub_date re-hashed)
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

describe('repo tauri.conf.json invariants', () => {
  it('keeps placeholder pubkey, requireSignedVersion true, createUpdaterArtifacts false, and exact endpoint', () => {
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
      pubkey: PLACEHOLDER_PUBKEY,
      requireSignedVersion: true,
      windows: { installMode: 'passive' },
    });
    expect(() => validateTauriConfig(conf)).toThrow(/placeholder/i);
  });
});
