// Dev-only generator for lib/standin-table.json from MockTransport({ seed: 'pro' }).
// Run: node server/switch-runner/make-table.mjs

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

function toHex(bytes) {
  return Array.from(bytes, (b) => (b & 0xff).toString(16).padStart(2, '0')).join(' ');
}

function trimReply(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return toHex(bytes.slice(0, end));
}

/**
 * Every read command the app knows across families 01–07, excluding 02 07 00 (answered with an empty list by the stand-in).
 * Family 08 and 0x10 are intentionally excluded.
 */
export function buildReadCommands() {
  const cmds = [
    // 01 device
    [0x01, 0x01],
    [0x01, 0x02],
    [0x01, 0x03],
    // 02 global (02 07 00 omitted)
    [0x02, 0x03, 0x00],
    [0x02, 0x03, 0x01],
    [0x02, 0x03, 0x03, 0x00],
    [0x02, 0x03, 0x03, 0x01],
    [0x02, 0x03, 0x03, 0x02],
    [0x02, 0x03, 0x03, 0x03],
    [0x02, 0x04, 0x00],
    [0x02, 0x04, 0x01],
    [0x02, 0x05, 0x00],
    [0x02, 0x05, 0x01],
    [0x02, 0x08, 0x00],
    [0x02, 0x09, 0x01],
    [0x02, 0x0c, 0x00],
    [0x02, 0x0d, 0x01],
    [0x02, 0x0e, 0x00],
    [0x02, 0x10, 0x01],
  ];

  // 03 layout: keymap rows (03 01), single keycodes (03 03), style (03 05), default rows (03 06)
  for (let layer = 0; layer <= 3; layer++) {
    for (let row = 0; row <= 5; row++) cmds.push([0x03, 0x01, layer, row]);
  }
  for (let layer = 0; layer <= 3; layer++) {
    for (let row = 0; row <= 5; row++) {
      for (let col = 0; col <= 20; col++) cmds.push([0x03, 0x03, layer, row, col]);
    }
  }
  for (let row = 0; row <= 5; row++) cmds.push([0x03, 0x05, row]);
  for (let sys = 0; sys <= 1; sys++) {
    for (let layer = 0; layer <= 3; layer++) {
      const x = (sys << 4) | layer;
      for (let row = 0; row <= 5; row++) cmds.push([0x03, 0x06, x, row]);
    }
  }

  // 04 performance: key records (04 01), axis rows (04 03)
  for (let row = 0; row <= 5; row++) {
    for (let col = 0; col <= 20; col++) cmds.push([0x04, 0x01, row, col]);
  }
  for (let type = 0; type <= 3; type++) {
    for (let row = 0; row <= 5; row++) cmds.push([0x04, 0x03, type, row]);
  }

  // 05 lighting: base & palette (05 01), LED pages (05 03, zeroed after byte 3)
  for (let area = 0; area <= 1; area++) {
    for (let kind = 0; kind <= 1; kind++) cmds.push([0x05, 0x01, area, kind]);
  }
  for (let area = 0; area <= 1; area++) {
    for (let page = 0; page <= 8; page++) cmds.push([0x05, 0x03, area, page]);
  }

  // 06 advanced: key records (06 01)
  for (let row = 0; row <= 5; row++) {
    for (let col = 0; col <= 20; col++) cmds.push([0x06, 0x01, row, col]);
  }

  // 07 macro: meta (07 01) and page 0 of each macro (07 03; higher empty pages match the 4-byte echo)
  for (let id = 0; id <= 15; id++) cmds.push([0x07, 0x01, id]);
  for (let id = 0; id <= 15; id++) cmds.push([0x07, 0x03, id, 0]);

  return cmds;
}

/**
 * Build the static read-answer table from a `MockTransport` instance (created with `{ seed: 'pro' }`).
 * Zeroes board (4..7) and serial (17..28) in `01 02`, zeroes `05 03` after byte 3, and trims trailing zeros.
 */
export function buildTable(mock) {
  const table = {};
  for (const cmd of buildReadCommands()) {
    const req = new Array(64).fill(0);
    for (let i = 0; i < cmd.length; i++) req[i] = cmd[i];
    const reply = Array.from(mock.handle(req));
    if (cmd[0] === 0x01 && cmd[1] === 0x02) {
      for (let i = 4; i <= 7; i++) reply[i] = 0;
      for (let i = 17; i <= 28; i++) reply[i] = 0;
    } else if (cmd[0] === 0x05 && cmd[1] === 0x03) {
      for (let i = 4; i < reply.length; i++) reply[i] = 0;
    }
    table[toHex(cmd)] = trimReply(reply);
  }
  return table;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '../..');
  const { createServer } = await import('vite');
  const server = await createServer({
    root: repoRoot,
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { MockTransport } = await server.ssrLoadModule('/src/protocol/mock.ts');
    const mock = new MockTransport({ seed: 'pro' });
    const table = buildTable(mock);
    await mock.close();
    const outPath = path.join(here, 'lib', 'standin-table.json');
    fs.writeFileSync(outPath, `${JSON.stringify(table, null, 2)}\n`, 'utf8');
    console.log(`wrote ${Object.keys(table).length} entries to ${path.relative(repoRoot, outPath)}`);
  } finally {
    await server.close();
  }
}
