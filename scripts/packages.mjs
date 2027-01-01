#!/usr/bin/env node
// The npm packages a release publishes: one per pack (packs/<pack>/bundle.json) per target in its
// "targets", named the way `agentic-bundle build <target> --npm` names them.
//
//   node scripts/packages.mjs            JSON list for the Release matrix: ["crew-core:claude", ...]
//   node scripts/packages.mjs --names    one npm package name per line
//
// The root package (@myszon01/hangar-crew) is private and never published.

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// agentic-bundle has no documented library API yet; these are the modules its CLI uses.
import { loadBundle } from '@myszon01/agentic-bundle/lib/bundle.js';
import { npmName } from '@myszon01/agentic-bundle/lib/npm.js';
import { resolveTargets } from '@myszon01/agentic-bundle/lib/targets/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** [{ id: "crew-core:claude", pack, target, name, version }] for every pack × target. */
export async function packages() {
  const dir = path.join(root, 'packs');
  const packs = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(dir, d.name, 'bundle.json')))
    .map((d) => d.name)
    .sort();
  const list = [];
  for (const pack of packs) {
    const bundle = await loadBundle(path.join(dir, pack));
    for (const target of resolveTargets([], bundle)) {
      list.push({ id: `${pack}:${target.id}`, pack, target: target.id, name: npmName(bundle, target), version: bundle.version });
    }
  }
  return list;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const list = await packages();
  if (process.argv.includes('--names')) console.log(list.map((p) => p.name).join('\n'));
  else console.log(JSON.stringify(list.map((p) => p.id)));
}
