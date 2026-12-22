// Signs the NSIS setup.exe with Tauri's signer, verifies the minisign signature
// and built binary version/freshness/markers/config against tauri.conf.json, and
// writes the GitHub release files into --out:
//   EverDriver_<version>_x64-setup.exe
//   EverDriver_<version>_x64-portable.zip
//   latest.json
//   SHA256SUMS.txt
//
// Usage:
//   Sign & package:
//     node scripts/desktop/release-files.mjs --key <path> [--out <dir>] [--target <cargo target dir>]
//   Verify a downloaded release folder (no key needed):
//     node scripts/desktop/release-files.mjs --verify <dir> [--out <dir>]
//
// Target directory precedence: --target, then CARGO_TARGET_DIR (must be absolute),
// then src-tauri/target.
// Password is read from TAURI_SIGNING_PRIVATE_KEY_PASSWORD (or empty if unset).
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 as zlibCrc32, inflateRawSync } from 'node:zlib';

export const PLACEHOLDER_PUBKEY = 'REPLACE_WITH_PUBLIC_KEY';
export const DEFAULT_REPO = 'NovaSeele/ae64-driver';
export const EXPECTED_ENDPOINT = `https://github.com/${DEFAULT_REPO}/releases/latest/download/latest.json`;
export const BUNDLE_MARKER_PORTABLE = '__TAURI_BUNDLE_TYPE_VAR_UNK';
export const BUNDLE_MARKER_NSIS = '__TAURI_BUNDLE_TYPE_VAR_NSS';

// ASN.1 SubjectPublicKeyInfo prefix for a 32-byte raw Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TRUSTED_COMMENT_PREFIX = 'trusted comment: ';
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LF_SIG = 0x04034b50;

export function resolveTargetDir({ root, targetArg = null, env = process.env }) {
  if (targetArg) {
    return resolve(targetArg);
  }
  const envTarget = typeof env?.CARGO_TARGET_DIR === 'string' ? env.CARGO_TARGET_DIR.trim() : '';
  if (envTarget) {
    // Reject relative paths (including Windows drive-relative "\foo"): Cargo resolves
    // relative CARGO_TARGET_DIR against its cwd (src-tauri during `tauri build`).
    const driveRelative = process.platform === 'win32' && /^[\\/](?![\\/])/.test(envTarget);
    if (!isAbsolute(envTarget) || driveRelative) {
      throw new Error(
        `CARGO_TARGET_DIR must be an absolute path (got "${envTarget}"); Cargo resolves relative paths against its working directory (src-tauri during tauri build)`,
      );
    }
    return resolve(envTarget);
  }
  return join(root, 'src-tauri', 'target');
}

function readPeVersionString(buf, name) {
  const key = Buffer.from(`${name}\0`, 'utf16le');
  let idx = 0;
  while ((idx = buf.indexOf(key, idx)) !== -1) {
    if (idx >= 6 && buf.readUInt16LE(idx - 2) === 1) {
      const valLen = buf.readUInt16LE(idx - 4);
      // VS_VERSION_INFO String header is 6 bytes (wLength, wValueLength, wType);
      // Value starts on the next 4-byte boundary relative to the String entry.
      const pad = (4 - ((6 + key.length) % 4)) % 4;
      const start = idx + key.length + pad;
      if (valLen > 0 && start + valLen * 2 <= buf.length) {
        return buf.subarray(start, start + valLen * 2).toString('utf16le').replace(/\0+$/, '');
      }
    }
    idx += 2;
  }
  return null;
}

export function readPeVersionInfo(exeBytes) {
  const buf = Buffer.isBuffer(exeBytes) ? exeBytes : Buffer.from(exeBytes);
  return {
    productVersion: readPeVersionString(buf, 'ProductVersion'),
    fileVersion: readPeVersionString(buf, 'FileVersion'),
  };
}

export function assertExeVersion(exeBytes, expectedVersion, label) {
  const { productVersion, fileVersion } = readPeVersionInfo(exeBytes);
  if (!productVersion && !fileVersion) {
    throw new Error(`${label} is missing Windows version info (ProductVersion/FileVersion)`);
  }
  if (productVersion !== expectedVersion) {
    throw new Error(
      `${label} ProductVersion (${productVersion ?? 'missing'}) does not match package.json (${expectedVersion})`,
    );
  }
  if (fileVersion !== expectedVersion) {
    throw new Error(
      `${label} FileVersion (${fileVersion ?? 'missing'}) does not match package.json (${expectedVersion})`,
    );
  }
}

function newestFileInTree(rootDir) {
  let newest = null;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const mtimeMs = statSync(full).mtimeMs;
        if (!newest || mtimeMs > newest.mtimeMs) {
          newest = { path: full, mtimeMs };
        }
      }
    }
  }
  return newest;
}

export function assertExeFresh({ root, exePath, tauriConf }) {
  assertBuiltAfterSources({ root, builtPath: exePath, label: 'Release exe', tauriConf });
}

function assertBuiltAfterSources({ root, builtPath, label, tauriConf }) {
  const builtMtime = statSync(builtPath).mtimeMs;
  const tauriDir = join(root, 'src-tauri');

  // Embedded frontend (tauri-codegen emits include_bytes! for every file in frontendDist,
  // so Cargo always relinks ae64-control.exe whenever any frontend file is newer).
  const frontendRel = typeof tauriConf?.build?.frontendDist === 'string'
    ? tauriConf.build.frontendDist
    : '../dist-desktop';
  const frontendDir = resolve(tauriDir, frontendRel);
  if (!existsSync(frontendDir)) {
    throw new Error(`Frontend build directory not found: ${frontendDir}`);
  }
  const newestFrontend = newestFileInTree(frontendDir);
  if (!newestFrontend) {
    throw new Error(`Frontend build directory is empty: ${frontendDir}`);
  }
  if (builtMtime < newestFrontend.mtimeMs) {
    throw new Error(
      `${label} (${builtPath}) is older than frontend asset (${newestFrontend.path}); rebuild first`,
    );
  }

  // Shell inputs tracked by Cargo / tauri-build: any change triggers a relink, so
  // checking them cannot fail on a valid incremental build.
  for (const file of [
    join(tauriDir, 'tauri.conf.json'),
    join(tauriDir, 'Cargo.toml'),
    join(tauriDir, 'build.rs'),
  ]) {
    if (existsSync(file) && builtMtime < statSync(file).mtimeMs) {
      throw new Error(`${label} (${builtPath}) is older than ${file}; rebuild first`);
    }
  }
  for (const dir of [join(tauriDir, 'src'), join(tauriDir, 'capabilities'), join(tauriDir, 'icons')]) {
    if (!existsSync(dir)) continue;
    const newest = newestFileInTree(dir);
    if (newest && builtMtime < newest.mtimeMs) {
      throw new Error(`${label} (${builtPath}) is older than ${newest.path}; rebuild first`);
    }
  }
}

function decodeBase64Strict(str, label) {
  if (
    typeof str !== 'string' ||
    str.length === 0 ||
    str.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(str)
  ) {
    throw new Error(`Invalid base64 in ${label}`);
  }
  const buf = Buffer.from(str, 'base64');
  if (buf.toString('base64') !== str) {
    throw new Error(`Invalid base64 in ${label}`);
  }
  return buf;
}

export function parseMinisignPubkey(pubkeyBase64) {
  if (typeof pubkeyBase64 !== 'string' || pubkeyBase64.trim() === '' || pubkeyBase64 === PLACEHOLDER_PUBKEY) {
    throw new Error('tauri.conf.json plugins.updater.pubkey is still the placeholder');
  }
  const decodedText = decodeBase64Strict(pubkeyBase64, 'pubkey').toString('utf8');
  const lines = decodedText.split(/\r?\n/);
  if (lines.length < 2 || !lines[0] || !lines[1]) {
    throw new Error('Invalid minisign public key format');
  }
  const bin = decodeBase64Strict(lines[1], 'pubkey body');
  if (bin.length !== 42) {
    throw new Error(`Invalid minisign public key length: ${bin.length} (expected 42)`);
  }
  const alg = bin.subarray(0, 2).toString('ascii');
  if (alg !== 'Ed' && alg !== 'ED') {
    throw new Error(`Unsupported minisign public key algorithm: ${alg}`);
  }
  const keyId = Buffer.from(bin.subarray(2, 10));
  const rawKey = Buffer.from(bin.subarray(10, 42));
  const keyObject = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: 'der',
    type: 'spki',
  });
  return { alg, keyId, rawKey, keyObject };
}

export function parseMinisignSignature(signatureBase64) {
  const decodedText = decodeBase64Strict(signatureBase64, 'signature').toString('utf8');
  const lines = decodedText.split(/\r?\n/);
  if (lines.length < 4 || !lines[0] || !lines[1] || !lines[2] || !lines[3]) {
    throw new Error('Invalid minisign signature format');
  }
  const sigBin = decodeBase64Strict(lines[1], 'signature body');
  if (sigBin.length !== 74) {
    throw new Error(`Invalid minisign signature length: ${sigBin.length} (expected 74)`);
  }
  const alg = sigBin.subarray(0, 2).toString('ascii');
  if (alg !== 'ED' && alg !== 'Ed') {
    throw new Error(`Unsupported minisign signature algorithm: ${alg}`);
  }
  const keyId = Buffer.from(sigBin.subarray(2, 10));
  const signature = Buffer.from(sigBin.subarray(10, 74));

  if (!lines[2].startsWith(TRUSTED_COMMENT_PREFIX)) {
    throw new Error('Minisign signature is missing trusted comment prefix');
  }
  const trustedComment = lines[2].slice(TRUSTED_COMMENT_PREFIX.length);

  const globalSignature = decodeBase64Strict(lines[3], 'global signature');
  if (globalSignature.length !== 64) {
    throw new Error(`Invalid minisign global signature length: ${globalSignature.length} (expected 64)`);
  }

  return { alg, keyId, signature, trustedComment, globalSignature };
}

export function verifyMinisignSignature(data, signatureBase64, pubkeyBase64, { expectedVersion } = {}) {
  const pub = parseMinisignPubkey(pubkeyBase64);
  const sig = parseMinisignSignature(signatureBase64);

  if (!pub.keyId.equals(sig.keyId)) {
    throw new Error(
      `Minisign key ID mismatch: signature ${sig.keyId.toString('hex')} != pubkey ${pub.keyId.toString('hex')}`,
    );
  }

  const payload = sig.alg === 'ED' ? createHash('blake2b512').update(data).digest() : Buffer.from(data);
  if (!cryptoVerify(null, payload, pub.keyObject, sig.signature)) {
    throw new Error('Minisign file signature verification failed');
  }

  const globalData = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, 'utf8')]);
  if (!cryptoVerify(null, globalData, pub.keyObject, sig.globalSignature)) {
    throw new Error('Minisign global signature verification failed');
  }

  if (expectedVersion) {
    const versionField = sig.trustedComment
      .split('\t')
      .find((field) => field.startsWith('version:'));
    if (!versionField) {
      throw new Error(`Minisign signature is missing signed version (expected ${expectedVersion})`);
    }
    const signedVersion = versionField.slice('version:'.length).replace(/^v/, '');
    const announced = String(expectedVersion).replace(/^v/, '');
    if (signedVersion !== announced) {
      throw new Error(`Signed version mismatch: signature has ${signedVersion}, expected ${announced}`);
    }
  }

  return { alg: sig.alg, keyId: sig.keyId.toString('hex'), trustedComment: sig.trustedComment };
}

export function validateTauriConfig(tauriConf) {
  if (!tauriConf || typeof tauriConf !== 'object') {
    throw new Error('Invalid tauri.conf.json');
  }
  if (tauriConf?.bundle?.createUpdaterArtifacts !== false) {
    throw new Error('tauri.conf.json bundle.createUpdaterArtifacts must be false');
  }

  const updater = tauriConf?.plugins?.updater;
  if (!updater || typeof updater !== 'object') {
    throw new Error('tauri.conf.json is missing plugins.updater');
  }

  if (
    !Array.isArray(updater.endpoints) ||
    updater.endpoints.length !== 1 ||
    updater.endpoints[0] !== EXPECTED_ENDPOINT
  ) {
    throw new Error(`tauri.conf.json plugins.updater.endpoints must be exactly [${EXPECTED_ENDPOINT}]`);
  }

  if (updater.dangerousInsecureTransportProtocol || updater['dangerous-insecure-transport-protocol']) {
    throw new Error('tauri.conf.json must not enable dangerousInsecureTransportProtocol');
  }

  const requireSigned = updater.requireSignedVersion ?? updater['require-signed-version'];
  if (
    requireSigned !== true ||
    updater.requireSignedVersion === false ||
    updater['require-signed-version'] === false
  ) {
    throw new Error('tauri.conf.json plugins.updater.requireSignedVersion must be true');
  }

  if (
    (updater.allowDowngrades !== undefined && updater.allowDowngrades !== false) ||
    (updater['allow-downgrades'] !== undefined && updater['allow-downgrades'] !== false)
  ) {
    throw new Error('tauri.conf.json plugins.updater.allowDowngrades must be absent or false');
  }

  parseMinisignPubkey(updater.pubkey);
  return { endpoint: EXPECTED_ENDPOINT, pubkey: updater.pubkey };
}

export function readSingleFileZip(zipBytes, expectedName = 'ae64-control.exe') {
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  if (buf.length < 22) {
    throw new Error('Invalid zip: file too short');
  }

  // Locate End of Central Directory (EOCD) record from the end of the archive.
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === ZIP_EOCD_SIG && buf.readUInt16LE(pos + 20) === buf.length - pos - 22) {
      eocdPos = pos;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid zip: End of Central Directory record not found');
  }

  const diskNum = buf.readUInt16LE(eocdPos + 4);
  const cdDisk = buf.readUInt16LE(eocdPos + 6);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error('Invalid zip: multi-disk archives are not supported');
  }
  if (totalEntries !== 1) {
    throw new Error(`Invalid portable zip: expected 1 entry, found ${totalEntries}`);
  }
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > eocdPos) {
    throw new Error('Invalid zip: central directory out of bounds');
  }
  if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== ZIP_CD_SIG) {
    throw new Error('Invalid zip: bad central directory header');
  }

  const flags = buf.readUInt16LE(cdOffset + 8);
  if (flags & 1) {
    throw new Error('Invalid zip: encrypted entries are not supported');
  }
  const method = buf.readUInt16LE(cdOffset + 10);
  if (method !== 0 && method !== 8) {
    throw new Error(`Invalid zip: unsupported compression method ${method}`);
  }

  const expectedCrc = buf.readUInt32LE(cdOffset + 16);
  const compressedSize = buf.readUInt32LE(cdOffset + 20);
  const uncompressedSize = buf.readUInt32LE(cdOffset + 24);
  const nameLen = buf.readUInt16LE(cdOffset + 28);
  const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);

  if (cdOffset + 46 + nameLen > buf.length) {
    throw new Error('Invalid zip: truncated filename');
  }
  const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
  if (expectedName && name !== expectedName) {
    throw new Error(`Invalid portable zip: expected entry ${expectedName}, found ${name}`);
  }

  if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== ZIP_LF_SIG) {
    throw new Error('Invalid zip: bad local file header');
  }
  const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > cdOffset) {
    throw new Error('Invalid zip: compressed data out of bounds');
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  const data = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
  if (data.length !== uncompressedSize) {
    throw new Error(`Invalid zip: uncompressed size mismatch (${data.length} != ${uncompressedSize})`);
  }

  const actualCrc = zlibCrc32(data) >>> 0;
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `Invalid zip: CRC-32 mismatch (${actualCrc.toString(16).padStart(8, '0')} != ${expectedCrc.toString(16).padStart(8, '0')})`,
    );
  }

  return { name, data, method, crc32: actualCrc };
}

function countBytes(haystack, needle) {
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

export function inspectBundleMarker(exeBytes) {
  const buf = Buffer.isBuffer(exeBytes) ? exeBytes : Buffer.from(exeBytes);
  return {
    unkCount: countBytes(buf, Buffer.from(BUNDLE_MARKER_PORTABLE, 'ascii')),
    nssCount: countBytes(buf, Buffer.from(BUNDLE_MARKER_NSIS, 'ascii')),
  };
}

// In tauri-utils (src/platform.rs), static mut __TAURI_BUNDLE_TYPE starts as
// "__TAURI_BUNDLE_TYPE_VAR_UNK", while bundle_type()'s match arm also holds one
// literal copy of "__TAURI_BUNDLE_TYPE_VAR_NSS". When tauri-bundler builds NSIS,
// it overwrites the UNK marker in place with NSS, leaving unkCount == 0.
export function assertPortableBundleMarker(exeBytes, label) {
  const { unkCount, nssCount } = inspectBundleMarker(exeBytes);
  if (unkCount === 0) {
    if (nssCount > 0) {
      throw new Error(`${label} is marked as NSIS (${BUNDLE_MARKER_NSIS}), not portable (${BUNDLE_MARKER_PORTABLE})`);
    }
    throw new Error(`${label} is missing portable bundle marker (${BUNDLE_MARKER_PORTABLE})`);
  }
}

// tauri_utils::tokens::json_value_lit embeds PluginConfig string values via
// plain UTF-8 Rust &str literals, so both endpoint and pubkey appear verbatim
// in the compiled binary.
export function assertEmbeddedConfig(exeBytes, { endpoint, pubkey }, label) {
  const buf = Buffer.isBuffer(exeBytes) ? exeBytes : Buffer.from(exeBytes);
  if (!buf.includes(Buffer.from(endpoint, 'utf8'))) {
    throw new Error(`${label} does not contain expected updater endpoint (${endpoint})`);
  }
  if (!buf.includes(Buffer.from(pubkey, 'utf8'))) {
    throw new Error(`${label} does not contain tauri.conf.json updater pubkey`);
  }
}

export function buildLatestJson({ version, signature, pubDate, repo = DEFAULT_REPO }) {
  const dateStr = pubDate instanceof Date ? pubDate.toISOString() : String(pubDate);
  return {
    version,
    notes: '',
    pub_date: dateStr.replace(/\.\d{3}Z$/, 'Z'),
    platforms: {
      'windows-x86_64': {
        signature: signature.trim(),
        url: `https://github.com/${repo}/releases/download/v${version}/EverDriver_${version}_x64-setup.exe`,
      },
    },
  };
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function formatSha256Sums(entries) {
  return entries.map(({ name, data, hash }) => `${hash ?? sha256Hex(data)}  ${name}\n`).join('');
}

export function parseSha256Sums(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('SHA256SUMS.txt is empty');
  }
  if (text.includes('\r')) {
    throw new Error('SHA256SUMS.txt must use LF line endings');
  }
  if (!text.endsWith('\n')) {
    throw new Error('SHA256SUMS.txt must end with LF');
  }
  const map = new Map();
  const lines = text.slice(0, -1).split('\n');
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) {
      throw new Error(`Invalid SHA256SUMS.txt line: ${line}`);
    }
    const [, hash, name] = m;
    if (map.has(name)) {
      throw new Error(`Duplicate entry in SHA256SUMS.txt: ${name}`);
    }
    map.set(name, hash);
  }
  return map;
}

export function parseArgs(argv) {
  const out = { key: null, verify: null, out: null, target: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readVal = (flag) => {
      if (arg === flag) {
        if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
        return argv[++i];
      }
      if (arg.startsWith(`${flag}=`)) {
        const val = arg.slice(flag.length + 1);
        if (!val) throw new Error(`Missing value for ${flag}`);
        return val;
      }
      return null;
    };

    const key = readVal('--key');
    if (key !== null) {
      out.key = key;
      continue;
    }
    const verify = readVal('--verify');
    if (verify !== null) {
      out.verify = verify;
      continue;
    }
    const outDir = readVal('--out');
    if (outDir !== null) {
      out.out = outDir;
      continue;
    }
    const target = readVal('--target');
    if (target !== null) {
      out.target = target;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (out.verify && out.key) {
    throw new Error('Cannot combine --verify with --key');
  }
  if (out.verify && out.target) {
    throw new Error('Cannot combine --verify with --target');
  }
  if (!out.verify && !out.key) {
    throw new Error('Missing required --key <path> or --verify <dir>');
  }
  return out;
}

export function signWithTauriCli({ filePath, keyPath, version, root }) {
  const tauriBin = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  if (!existsSync(tauriBin)) {
    throw new Error(`Tauri CLI not found: ${tauriBin}`);
  }
  const env = { ...process.env };
  delete env.TAURI_SIGNING_PRIVATE_KEY;
  delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '';

  try {
    execFileSync(
      process.execPath,
      [tauriBin, 'signer', 'sign', '-f', keyPath, '--app-version', version, filePath],
      { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
    );
  } catch (err) {
    const code = err?.status ?? 'unknown';
    throw new Error(`tauri signer sign failed (exit ${code})`);
  }

  const sigPath = `${filePath}.sig`;
  if (!existsSync(sigPath)) {
    throw new Error(`Signature file was not created: ${sigPath}`);
  }
  return readFileSync(sigPath, 'utf8').trim();
}

function readRepoVersionAndConfig(root) {
  const tauriConf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const config = validateTauriConfig(tauriConf);
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('Invalid version in package.json');
  }
  return { version, tauriConf, ...config };
}

export function prepareReleaseFiles({
  root,
  keyPath,
  outDir,
  targetDir,
  env = process.env,
  signFile = signWithTauriCli,
  now = () => new Date(),
}) {
  // Validate tauri.conf.json first (refuses placeholder pubkey and test settings before touching key).
  const { version, tauriConf, endpoint, pubkey } = readRepoVersionAndConfig(root);

  if (!existsSync(keyPath)) {
    throw new Error(`Signing key file not found: ${keyPath}`);
  }

  const resolvedTarget = resolveTargetDir({ root, targetArg: targetDir, env });
  const releaseDir = join(resolvedTarget, 'release');
  const exePath = join(releaseDir, 'ae64-control.exe');
  const nsisDir = join(releaseDir, 'bundle', 'nsis');
  const setupName = `EverDriver_${version}_x64-setup.exe`;
  const zipName = `EverDriver_${version}_x64-portable.zip`;
  const setupPath = join(nsisDir, setupName);
  const zipPath = join(nsisDir, zipName);

  if (!existsSync(exePath)) throw new Error(`Release exe not found: ${exePath}`);
  if (!existsSync(setupPath)) throw new Error(`NSIS setup not found: ${setupPath}`);
  if (!existsSync(zipPath)) throw new Error(`Portable zip not found: ${zipPath}`);

  assertExeFresh({ root, exePath, tauriConf });

  const exeMtime = statSync(exePath).mtimeMs;
  const setupMtime = statSync(setupPath).mtimeMs;
  // Not compared with the exe: the Tauri bundler marks the exe for NSIS, packs it, then writes the unmarked exe back,
  // so the exe of every good build is a few ms newer than its setup. Every build rewrites frontendDist first, so a
  // setup left from an earlier build is older than the sources.
  assertBuiltAfterSources({ root, builtPath: setupPath, label: 'NSIS setup', tauriConf });
  const hooksRel = tauriConf?.bundle?.windows?.nsis?.installerHooks;
  if (typeof hooksRel === 'string' && hooksRel) {
    const hooksPath = resolve(join(root, 'src-tauri'), hooksRel);
    if (existsSync(hooksPath) && setupMtime < statSync(hooksPath).mtimeMs) {
      throw new Error(`NSIS setup (${setupPath}) is older than ${hooksPath}; rebuild first`);
    }
  }
  if (statSync(zipPath).mtimeMs < exeMtime) {
    throw new Error(`Portable zip is older than ${exePath}; run portable-zip.mjs first`);
  }

  const exeBytes = readFileSync(exePath);
  const zipBytes = readFileSync(zipPath);
  const zipEntry = readSingleFileZip(zipBytes, 'ae64-control.exe');

  assertExeVersion(readFileSync(setupPath), version, setupName);
  assertExeVersion(exeBytes, version, 'target/release/ae64-control.exe');
  assertExeVersion(zipEntry.data, version, `${zipName}:ae64-control.exe`);
  assertPortableBundleMarker(exeBytes, 'target/release/ae64-control.exe');
  assertPortableBundleMarker(zipEntry.data, `${zipName}:ae64-control.exe`);
  assertEmbeddedConfig(exeBytes, { endpoint, pubkey }, 'target/release/ae64-control.exe');
  assertEmbeddedConfig(zipEntry.data, { endpoint, pubkey }, `${zipName}:ae64-control.exe`);

  // Sign a temporary copy under the real setup filename so input and --out stay clean on failure.
  const stageDir = mkdtempSync(join(tmpdir(), 'ae64-release-sign-'));
  let signature;
  try {
    const stagedSetup = join(stageDir, setupName);
    copyFileSync(setupPath, stagedSetup);
    signature = signFile({ filePath: stagedSetup, keyPath: resolve(keyPath), version, root }).trim();
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  const setupBytes = readFileSync(setupPath);
  verifyMinisignSignature(setupBytes, signature, pubkey, { expectedVersion: version });

  const latest = buildLatestJson({ version, signature, pubDate: now() });
  const latestText = `${JSON.stringify(latest, null, 2)}\n`;
  const latestBytes = Buffer.from(latestText, 'utf8');
  const sums = formatSha256Sums([
    { name: setupName, data: setupBytes },
    { name: zipName, data: zipBytes },
    { name: 'latest.json', data: latestBytes },
  ]);

  const resolvedOut = outDir ? resolve(outDir) : join(releaseDir, 'release-files');
  mkdirSync(resolvedOut, { recursive: true });

  const outSetup = join(resolvedOut, setupName);
  const outZip = join(resolvedOut, zipName);
  const outLatest = join(resolvedOut, 'latest.json');
  const outSums = join(resolvedOut, 'SHA256SUMS.txt');

  if (resolve(setupPath) !== resolve(outSetup)) copyFileSync(setupPath, outSetup);
  if (resolve(zipPath) !== resolve(outZip)) copyFileSync(zipPath, outZip);
  writeFileSync(outLatest, latestBytes);
  writeFileSync(outSums, sums, 'utf8');

  return {
    outDir: resolvedOut,
    files: [outSetup, outZip, outLatest, outSums],
    latest,
    sums,
  };
}

export function verifyReleaseDir({ root, verifyDir, compareDir = null }) {
  const { version, endpoint, pubkey } = readRepoVersionAndConfig(root);
  const resolvedVerify = resolve(verifyDir);
  const setupName = `EverDriver_${version}_x64-setup.exe`;
  const zipName = `EverDriver_${version}_x64-portable.zip`;
  const expectedFiles = [setupName, zipName, 'latest.json', 'SHA256SUMS.txt'];

  for (const name of expectedFiles) {
    const filePath = join(resolvedVerify, name);
    if (!existsSync(filePath)) {
      throw new Error(`Missing release file in ${resolvedVerify}: ${name}`);
    }
  }

  const setupBytes = readFileSync(join(resolvedVerify, setupName));
  const zipBytes = readFileSync(join(resolvedVerify, zipName));
  const latestBytes = readFileSync(join(resolvedVerify, 'latest.json'));
  const sumsBytes = readFileSync(join(resolvedVerify, 'SHA256SUMS.txt'));

  const sumsMap = parseSha256Sums(sumsBytes.toString('utf8'));
  const hashedNames = [setupName, zipName, 'latest.json'];
  if (sumsMap.size !== hashedNames.length) {
    throw new Error(
      `SHA256SUMS.txt entry count mismatch: expected ${hashedNames.length} (${hashedNames.join(', ')}), got ${sumsMap.size}`,
    );
  }

  const fileMap = new Map([
    [setupName, setupBytes],
    [zipName, zipBytes],
    ['latest.json', latestBytes],
  ]);
  for (const name of hashedNames) {
    const expectedHash = sumsMap.get(name);
    if (!expectedHash) {
      throw new Error(`SHA256SUMS.txt is missing ${name}`);
    }
    const actualHash = sha256Hex(fileMap.get(name));
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${name}: ${actualHash} != ${expectedHash}`);
    }
  }

  let latest;
  try {
    latest = JSON.parse(latestBytes.toString('utf8'));
  } catch (err) {
    throw new Error(`Invalid latest.json: ${err.message}`);
  }
  if (latest?.version !== version) {
    throw new Error(`latest.json version mismatch: ${latest?.version} != ${version}`);
  }
  if (
    typeof latest?.pub_date !== 'string' ||
    !latest.pub_date.endsWith('Z') ||
    Number.isNaN(Date.parse(latest.pub_date))
  ) {
    throw new Error(`latest.json has invalid pub_date: ${latest?.pub_date}`);
  }
  const win = latest?.platforms?.['windows-x86_64'];
  const expectedUrl = `https://github.com/${DEFAULT_REPO}/releases/download/v${version}/${setupName}`;
  if (win?.url !== expectedUrl) {
    throw new Error(`latest.json windows-x86_64 url mismatch: ${win?.url} != ${expectedUrl}`);
  }
  if (typeof win?.signature !== 'string' || !win.signature) {
    throw new Error('latest.json is missing windows-x86_64 signature');
  }
  verifyMinisignSignature(setupBytes, win.signature, pubkey, { expectedVersion: version });

  const zipEntry = readSingleFileZip(zipBytes, 'ae64-control.exe');
  assertExeVersion(zipEntry.data, version, `${zipName}:ae64-control.exe`);
  assertPortableBundleMarker(zipEntry.data, `${zipName}:ae64-control.exe`);
  assertEmbeddedConfig(zipEntry.data, { endpoint, pubkey }, `${zipName}:ae64-control.exe`);

  if (compareDir) {
    const resolvedCompare = resolve(compareDir);
    const allBytes = new Map([
      [setupName, setupBytes],
      [zipName, zipBytes],
      ['latest.json', latestBytes],
      ['SHA256SUMS.txt', sumsBytes],
    ]);
    for (const name of expectedFiles) {
      const refPath = join(resolvedCompare, name);
      if (!existsSync(refPath)) {
        throw new Error(`Reference file missing in ${resolvedCompare}: ${name}`);
      }
      const refBytes = readFileSync(refPath);
      if (!allBytes.get(name).equals(refBytes)) {
        throw new Error(`Byte mismatch between ${resolvedVerify} and ${resolvedCompare} for ${name}`);
      }
    }
  }

  return {
    verifyDir: resolvedVerify,
    version,
    files: expectedFiles.map((name) => join(resolvedVerify, name)),
  };
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const args = parseArgs(process.argv.slice(2));
  if (args.verify) {
    const result = verifyReleaseDir({
      root,
      verifyDir: args.verify,
      compareDir: args.out,
    });
    console.log(`Verified release ${result.version} in ${result.verifyDir}${args.out ? ` (matches ${resolve(args.out)})` : ''}`);
    return;
  }
  const result = prepareReleaseFiles({
    root,
    keyPath: args.key,
    outDir: args.out,
    targetDir: args.target,
  });
  console.log(`Release files written to ${result.outDir}:`);
  for (const file of result.files) {
    console.log(`  ${file}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
