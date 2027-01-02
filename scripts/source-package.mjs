#!/usr/bin/env node
// A pack's *source* npm package: the pack folder itself (packs/<pack>/), as `@<scope>/<pack>`, for tools that
// render a pack themselves (Agent Hangar pins each one by version and sha512 and renders it per session). The
// rendered per-agent packages (`@<scope>/<pack>-<target>`) stay, for people who use Crew without Hangar.
//
//   node scripts/source-package.mjs <pack> <out-dir>   build the package folder (then `npm pack <out-dir>`)
//   node scripts/source-package.mjs --check            build every pack's into a temporary folder and check it
//
// The package holds only the pack folder and a generated package.json: `files` lists the folder's own entries,
// there are no scripts or dependencies, and its version is bundle.json's.

import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packsDir = path.join(root, 'packs');

export function packNames() {
  return readdirSync(packsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(packsDir, d.name, 'bundle.json')))
    .map((d) => d.name)
    .sort();
}

/**
 * A usage-only pack (crew-usage-litellm): it adds only usage providers for Agent Hangar (`hangar.usageProviders`,
 * scripts under usage/), and no agents, commands or skills, so there is nothing to render for an agent. It is
 * released as its source package only, and the role checks skip it.
 */
export function isUsageOnly(pack) {
  const dir = path.join(packsDir, pack);
  const bundle = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const providers = bundle.hangar?.usageProviders;
  return Array.isArray(providers) && providers.length > 0 && ['agents', 'commands', 'skills'].every((d) => !existsSync(path.join(dir, d)));
}

/** The package.json of a pack's source package, from its bundle.json. */
export function sourceManifest(pack) {
  const dir = path.join(packsDir, pack);
  const bundle = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const scope = bundle.npm?.scope;
  if (typeof scope !== 'string' || !scope.startsWith('@')) throw new Error(`packs/${pack}/bundle.json: npm.scope must be an @scope`);
  if (bundle.name !== pack) throw new Error(`packs/${pack}/bundle.json: name ${bundle.name} is not the folder name`);
  const keywords = [...new Set(['hangar-pack', ...(bundle.keywords ?? [])])];
  const files = readdirSync(dir).filter((f) => !f.startsWith('.')).sort();
  const repository = typeof bundle.repository === 'string' ? { type: 'git', url: `git+${bundle.repository}.git`, directory: `packs/${pack}` } : bundle.repository;
  return {
    name: `${scope}/${pack}`,
    version: bundle.version,
    description: bundle.description,
    keywords,
    license: bundle.license,
    ...(bundle.author !== undefined && { author: bundle.author }),
    ...(repository !== undefined && { repository }),
    files,
    publishConfig: { access: bundle.npm?.access ?? 'public' },
  };
}

/** Builds `<out>` as the package folder: a copy of packs/<pack>/ and its package.json. */
export function buildSourcePackage(pack, out) {
  const manifest = sourceManifest(pack);
  rmSync(out, { recursive: true, force: true });
  cpSync(path.join(packsDir, pack), out, { recursive: true, filter: (src) => !path.basename(src).startsWith('.') || src === path.join(packsDir, pack) });
  writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--check') {
    const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const tmp = mkdtempSync(path.join(tmpdir(), 'crew-source-'));
    let status = 0;
    try {
      for (const pack of packNames()) {
        const m = buildSourcePackage(pack, path.join(tmp, pack));
        console.log(`${m.name}@${m.version}`);
        if (m.version !== version) {
          console.error(`::error file=packs/${pack}/bundle.json::source package ${m.name} is ${m.version}, not package.json's ${version}`);
          status = 1;
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(status);
  }
  if (args.length !== 2 || !packNames().includes(args[0])) {
    console.error('usage: node scripts/source-package.mjs <pack> <out-dir> | --check');
    process.exit(2);
  }
  const m = buildSourcePackage(args[0], path.resolve(args[1]));
  console.log(`${m.name}@${m.version} in ${args[1]}`);
}
