import type { KeyObject } from 'node:crypto';

export const PLACEHOLDER_PUBKEY: string;
export const DEFAULT_REPO: string;
export const EXPECTED_ENDPOINT: string;
export const BUNDLE_MARKER_PORTABLE: string;
export const BUNDLE_MARKER_NSIS: string;

export interface PeVersionInfo {
  productVersion: string | null;
  fileVersion: string | null;
}

export interface ParsedMinisignPubkey {
  alg: 'Ed' | 'ED';
  keyId: Buffer;
  rawKey: Buffer;
  keyObject: KeyObject;
}

export interface ParsedMinisignSignature {
  alg: 'Ed' | 'ED';
  keyId: Buffer;
  signature: Buffer;
  trustedComment: string;
  globalSignature: Buffer;
}

export interface VerifyOptions {
  expectedVersion?: string;
}

export interface VerifiedSignature {
  alg: 'Ed' | 'ED';
  keyId: string;
  trustedComment: string;
}

export interface ValidatedTauriConfig {
  endpoint: string;
  pubkey: string;
}

export interface SingleFileZipEntry {
  name: string;
  data: Buffer;
  method: number;
  crc32: number;
}

export interface BundleMarkerCounts {
  unkCount: number;
  nssCount: number;
}

export interface LatestJson {
  version: string;
  notes: string;
  pub_date: string;
  platforms: {
    'windows-x86_64': {
      signature: string;
      url: string;
    };
  };
}

export interface Sha256Entry {
  name: string;
  data?: Uint8Array;
  hash?: string;
}

export interface ParsedArgs {
  key: string | null;
  verify: string | null;
  out: string | null;
  target: string | null;
}

export interface SignFileParams {
  filePath: string;
  keyPath: string;
  version: string;
  root: string;
}

export interface PrepareReleaseFilesOptions {
  root: string;
  keyPath: string;
  outDir?: string | null;
  targetDir?: string | null;
  env?: Record<string, string | undefined>;
  signFile?: (params: SignFileParams) => string;
  now?: () => Date;
}

export interface PrepareReleaseFilesResult {
  outDir: string;
  files: string[];
  latest: LatestJson;
  sums: string;
}

export interface VerifyReleaseDirOptions {
  root: string;
  verifyDir: string;
  compareDir?: string | null;
}

export interface VerifyReleaseDirResult {
  verifyDir: string;
  version: string;
  files: string[];
}

export function resolveTargetDir(options: {
  root: string;
  targetArg?: string | null;
  env?: Record<string, string | undefined>;
}): string;
export function readPeVersionInfo(exeBytes: Uint8Array): PeVersionInfo;
export function assertExeVersion(exeBytes: Uint8Array, expectedVersion: string, label: string): void;
export function assertExeFresh(options: { root: string; exePath: string; tauriConf: unknown }): void;
export function parseMinisignPubkey(pubkeyBase64: string): ParsedMinisignPubkey;
export function parseMinisignSignature(signatureBase64: string): ParsedMinisignSignature;
export function verifyMinisignSignature(
  data: Uint8Array,
  signatureBase64: string,
  pubkeyBase64: string,
  options?: VerifyOptions,
): VerifiedSignature;
export function validateTauriConfig(tauriConf: unknown): ValidatedTauriConfig;
export function readSingleFileZip(zipBytes: Uint8Array, expectedName?: string): SingleFileZipEntry;
export function inspectBundleMarker(exeBytes: Uint8Array): BundleMarkerCounts;
export function assertPortableBundleMarker(exeBytes: Uint8Array, label: string): void;
export function assertEmbeddedConfig(
  exeBytes: Uint8Array,
  config: { endpoint: string; pubkey: string },
  label: string,
): void;
export function buildLatestJson(params: {
  version: string;
  signature: string;
  pubDate: Date | string;
  repo?: string;
}): LatestJson;
export function sha256Hex(data: Uint8Array): string;
export function formatSha256Sums(entries: Sha256Entry[]): string;
export function parseSha256Sums(text: string): Map<string, string>;
export function parseArgs(argv: string[]): ParsedArgs;
export function signWithTauriCli(params: SignFileParams): string;
export function prepareReleaseFiles(options: PrepareReleaseFilesOptions): PrepareReleaseFilesResult;
export function verifyReleaseDir(options: VerifyReleaseDirOptions): VerifyReleaseDirResult;
