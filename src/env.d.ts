/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
/** True in the desktop (Tauri) build, `vite build --mode desktop`. */
declare const __DESKTOP__: boolean;
declare const process: { env: Record<string, string | undefined> };

interface Buffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: 'utf8' | 'base64' | 'ascii' | 'hex'): string;
  subarray(begin?: number, end?: number): Buffer;
  writeUInt16LE(value: number, offset: number): number;
  writeUInt32LE(value: number, offset: number): number;
  equals(otherBuffer: Uint8Array): boolean;
}
declare const Buffer: {
  alloc(size: number): Buffer;
  from(data: Uint8Array): Buffer;
  from(str: string, encoding?: 'utf8' | 'base64' | 'ascii' | 'hex'): Buffer;
  concat(list: ReadonlyArray<Uint8Array>): Buffer;
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function readdirSync(
    path: string,
    options: { withFileTypes: true },
  ): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  export function readdirSync(path: string): string[];
  export function rmSync(path: string, options: { force: boolean; recursive?: boolean }): void;
  export function readFileSync(path: string, encoding: string): string;
  export function readFileSync(path: string): Buffer;
  export function writeFileSync(path: string, data: string, encoding: string): void;
  export function writeFileSync(path: string, data: Uint8Array): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
  export function mkdtempSync(prefix: string): string;
  export function copyFileSync(src: string, dest: string): void;
  export function unlinkSync(path: string): void;
  export function appendFileSync(path: string, data: string | Uint8Array): void;
  export function utimesSync(path: string, atime: Date | number, mtime: Date | number): void;
}

declare module 'node:path' {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function basename(p: string): string;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:zlib' {
  export function crc32(data: Uint8Array): number;
  export function deflateRawSync(data: Uint8Array): Buffer;
}

declare module 'node:child_process' {
  export function execFileSync(file: string, args: string[], options: { encoding: 'utf8' }): string;
}

declare module 'node:crypto' {
  export interface KeyObject {
    export(options: { format: 'der'; type: 'spki' }): Buffer;
  }
  export function createHash(algorithm: 'sha256' | 'blake2b512'): {
    update(data: Uint8Array): {
      digest(): Buffer;
      digest(encoding: 'hex'): string;
    };
  };
  export function generateKeyPairSync(type: 'ed25519'): { publicKey: KeyObject; privateKey: KeyObject };
  export function randomBytes(size: number): Buffer;
  export function sign(algorithm: null, data: Uint8Array, key: KeyObject): Buffer;
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<object, object, unknown>;
  export default component;
}
