// DESIGN KBI §5, §7 & CONTRACT §4: static guards on the Tauri shell's read-only KBI implementation and CSP.
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC_DIR = path.resolve('src-tauri/src');
const RUST_FILES = fs
  .readdirSync(SRC_DIR)
  .filter((name) => name.endsWith('.rs'))
  .sort()
  .map((name) => ({ name, text: fs.readFileSync(path.join(SRC_DIR, name), 'utf8') }));

const FORBIDDEN_RUST_NAMES = [
  'WriteFile',
  'ReadFile',
  'DeviceIoControl',
  'HidD_GetFeature',
  'HidD_SetFeature',
  'HidD_GetInputReport',
  'HidD_SetOutputReport',
  'HidD_GetSerialNumberString',
  'HidD_FlushQueue',
  'GENERIC_READ',
  'GENERIC_WRITE',
  'GENERIC_ALL',
  'GENERIC_EXECUTE',
  'FILE_GENERIC_READ',
  'FILE_GENERIC_WRITE',
  'FILE_READ_DATA',
  'FILE_WRITE_DATA',
  'hidapi',
];

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://hub.xsyd.top/storage/firmware/ https://everdriver.novaseele.com/api/keyboard-info https://everdriver.novaseele.com/api/switch-lists https://everdriver.novaseele.com/api/switch-lists/ ipc: http://ipc.localhost; worker-src 'self'; manifest-src 'self'; base-uri 'self'; form-action 'none'";

function extractCallArgs(src: string, openParenIdx: number): string[] {
  let depth = 0;
  let cur = '';
  const args: string[] = [];
  for (let i = openParenIdx + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') {
      depth++;
      cur += ch;
    } else if (ch === ')') {
      if (depth === 0) {
        args.push(cur);
        return args;
      }
      depth--;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      args.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  throw new Error('Unclosed CreateFileW call');
}

describe('KBI §5 & §7: Rust shell read-only source guards', () => {
  it('calls CreateFileW exactly once in src-tauri/src, with desired access 0', () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const callRe = /\bCreateFileW\s*\(/g;
    for (const f of RUST_FILES) {
      for (const m of f.text.matchAll(callRe)) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        calls.push({ file: f.name, args: extractCallArgs(f.text, openIdx) });
      }
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('kbi.rs');

    const args = calls[0].args
      .map((a) => a.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim())
      .filter((a) => a.length > 0);
    expect(args.length).toBe(7);
    expect(args[1]).toBe('0');
  });

  it('contains none of the forbidden I/O, feature/report, serial, or access-flag names in src-tauri/src or Cargo.toml', () => {
    for (const f of RUST_FILES) {
      for (const name of FORBIDDEN_RUST_NAMES) {
        expect(f.text, `${f.name} must not mention ${name}`).not.toContain(name);
      }
    }
    const cargoToml = fs.readFileSync(path.resolve('src-tauri/Cargo.toml'), 'utf8');
    expect(cargoToml).not.toContain('hidapi');
  });

  it('registers kbi::kbi_list and kbi::kbi_read in main.rs', () => {
    const main = RUST_FILES.find((f) => f.name === 'main.rs')?.text ?? '';
    expect(main).toContain('mod kbi;');
    expect(main).toContain('kbi::kbi_list');
    expect(main).toContain('kbi::kbi_read');
  });

  it('sets the exact CSP string in src-tauri/tauri.conf.json', () => {
    const conf = JSON.parse(fs.readFileSync(path.resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      app: { security: { csp: string } };
    };
    expect(conf.app.security.csp).toBe(EXPECTED_CSP);
  });
});
