#!/usr/bin/env node
// Run an agentic-bundle command for every pack in packs/, e.g.
//   node scripts/each-pack.mjs validate
//   node scripts/each-pack.mjs build all --out dist      (each pack builds into dist/<pack>/)
//   node scripts/each-pack.mjs install all --dir ~/code/project
// Stops at the first pack that fails. agentic-bundle itself only knows one harness per --source.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', '@myszon01', 'agentic-bundle', 'bin', 'agentic-bundle.js');
if (!existsSync(cli)) {
  console.error('agentic-bundle is not installed; run `npm ci` first.');
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('usage: each-pack.mjs <agentic-bundle command> [args...]');
  process.exit(2);
}
const outAt = args.indexOf('--out');
const packs = readdirSync(path.join(root, 'packs'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(path.join(root, 'packs', d.name, 'bundle.json')))
  .map((d) => d.name)
  .sort();

for (const pack of packs) {
  const packArgs = [...args];
  if (outAt !== -1) packArgs[outAt + 1] = path.join(args[outAt + 1], pack);
  else if (args[0] === 'build') packArgs.push('--out', path.join('dist', pack));
  console.log(`── ${pack}`);
  const r = spawnSync(process.execPath, [cli, ...packArgs, '--source', path.join(root, 'packs', pack)], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
