// Zips the release exe as EverDriver_<version>_x64-portable.zip next to the NSIS setup.exe.
// Run by `npm run desktop:build` after `tauri build`.
// Target directory precedence: --target, then CARGO_TARGET_DIR (must be absolute),
// then src-tauri/target.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExeFresh, assertExeVersion, resolveTargetDir } from './release-files.mjs';

export function parseTarget(argv) {
  let target = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --target');
      target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
      if (!target) throw new Error('Missing value for --target');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return target;
}

function defaultZip({ exe, zip }) {
  const env = { ...process.env, ZIP_SRC: exe, ZIP_OUT: zip };
  // PowerShell 7's inherited PSModulePath breaks Windows PowerShell 5.1 autoloading Microsoft.PowerShell.Archive.
  delete env.PSModulePath;
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Compress-Archive -LiteralPath $env:ZIP_SRC -DestinationPath $env:ZIP_OUT'],
    { stdio: 'inherit', env },
  );
}

export function packPortableZip({ root, targetArg = null, env = process.env, runZip = defaultZip }) {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const tauriConf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const targetDir = resolveTargetDir({ root, targetArg, env });
  const release = join(targetDir, 'release');
  const exe = join(release, 'ae64-control.exe');
  const outDir = join(release, 'bundle', 'nsis');
  const zip = join(outDir, `EverDriver_${version}_x64-portable.zip`);

  if (!existsSync(exe)) throw new Error(`Release exe not found: ${exe}`);
  assertExeVersion(readFileSync(exe), version, exe);
  assertExeFresh({ root, exePath: exe, tauriConf });

  mkdirSync(outDir, { recursive: true });
  rmSync(zip, { force: true });
  runZip({ exe, zip });
  return { exe, zip, targetDir };
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const targetArg = parseTarget(process.argv.slice(2));
  const { zip } = packPortableZip({ root, targetArg });
  console.log(`Portable zip: ${zip}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
