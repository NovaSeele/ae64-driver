// Packs deployable switch-runner files into a given empty folder, copying src/swl/bookmark.src.js as lib/reader.src.js.
// Usage: node server/switch-runner/pack.mjs <empty-dest-dir>

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const READER_SRC = path.join(REPO_ROOT, 'src', 'swl', 'bookmark.src.js');

export const DEPLOY_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'server.mjs',
  'job.mjs',
  'config.mjs',
  'lib/protocol.mjs',
  'lib/runner.mjs',
  'lib/kill.mjs',
  'lib/visit.mjs',
  'lib/standin.src.js',
  'lib/standin-table.json',
  'switch-runner.service',
  'apparmor/everdriver-switch-runner',
  'README.md',
]);

export function packRunner(destDir) {
  if (typeof destDir !== 'string' || destDir.trim() === '') {
    throw new Error('destination directory is required');
  }
  const dest = path.resolve(destDir);
  if (fs.existsSync(dest)) {
    const stat = fs.statSync(dest);
    if (!stat.isDirectory()) throw new Error('destination path is not a directory');
    if (fs.readdirSync(dest).length > 0) throw new Error('destination directory must be empty');
  } else {
    fs.mkdirSync(dest, { recursive: true });
  }

  for (const rel of DEPLOY_FILES) {
    const src = path.join(HERE, rel);
    const out = path.join(dest, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(src, out);
  }

  const readerOut = path.join(dest, 'lib', 'reader.src.js');
  fs.mkdirSync(path.dirname(readerOut), { recursive: true });
  fs.copyFileSync(READER_SRC, readerOut);

  return { dest, files: [...DEPLOY_FILES, 'lib/reader.src.js'] };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const destArg = process.argv[2];
  if (!destArg) {
    console.error('usage: node server/switch-runner/pack.mjs <empty-dest-dir>');
    process.exit(2);
  }
  const res = packRunner(destArg);
  console.log(`packed ${res.files.length} files into ${res.dest}`);
}
