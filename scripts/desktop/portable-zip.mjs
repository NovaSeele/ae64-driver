// Zips the release exe as EverDriver_<version>_x64-portable.zip next to the NSIS setup.exe.
// Run by `npm run desktop:build` after `tauri build`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseTarget(argv) {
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

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const targetArg = parseTarget(process.argv.slice(2));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const targetDir = targetArg ? resolve(targetArg) : join(root, 'src-tauri', 'target');
const release = join(targetDir, 'release');
const exe = join(release, 'ae64-control.exe');
const outDir = join(release, 'bundle', 'nsis');
const zip = join(outDir, `EverDriver_${version}_x64-portable.zip`);

if (!existsSync(exe)) throw new Error(`Release exe not found: ${exe}`);
mkdirSync(outDir, { recursive: true });
rmSync(zip, { force: true });
const env = { ...process.env, ZIP_SRC: exe, ZIP_OUT: zip };
// PowerShell 7's inherited PSModulePath breaks Windows PowerShell 5.1 autoloading Microsoft.PowerShell.Archive.
delete env.PSModulePath;
execFileSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', 'Compress-Archive -LiteralPath $env:ZIP_SRC -DestinationPath $env:ZIP_OUT'],
  { stdio: 'inherit', env },
);
console.log(`Portable zip: ${zip}`);
