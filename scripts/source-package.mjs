#!/usr/bin/env node
// A pack's *source* npm package: the pack folder itself (packs/<pack>/), as `@<scope>/<pack>`, for tools that
// render a pack themselves (Agent Hangar pins each one by version and sha512 and renders it per session). The
// rendered per-agent packages (`@<scope>/<pack>-<target>`) stay, for people who use Crew without Hangar.
//
//   node scripts/source-package.mjs <pack> <out-dir>   build the package folder (then `npm pack <out-dir>`)
//   node scripts/source-package.mjs --check            build every pack's into a temporary folder and check it
//
// The package holds the pack folder, a generated package.json, the repository's LICENSE and a README (the pack's
// own README.md, or one generated from bundle.json): `files` lists them, there are no scripts or dependencies,
// and its version is bundle.json's.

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

/** The pack's contents by kind (agents, commands, skills), as names without extensions. */
function contents(dir) {
  const names = (sub) => (existsSync(path.join(dir, sub)) ? readdirSync(path.join(dir, sub)).filter((f) => !f.startsWith('.')).map((f) => f.replace(/\.md$/, '')).sort() : []);
  return { agents: names('agents'), commands: names('commands'), skills: names('skills') };
}

/** The README of a pack's source package when the pack folder has none: what it is, what it holds, how to use it. */
export function sourceReadme(pack) {
  const dir = path.join(packsDir, pack);
  const bundle = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const name = `${bundle.npm.scope}/${pack}`;
  const have = contents(dir);
  const requires = bundle.hangar?.requires ?? [];
  const lines = [
    `# ${name}`,
    '',
    bundle.description,
    '',
    `This is the pack's **source package**: the \`packs/${pack}\` folder of [Hangar Crew](https://github.com/myszon01/hangar-crew), as it is`,
    'in the repository. [Agent Hangar](https://github.com/myszon01/agent-hangar) pins it by version and sha512 and adds it to one',
    'session at a time, so you install nothing yourself. To use the pack in an agent without Hangar, install its rendered',
    `package for that agent instead; Hangar Crew's README lists them (Install).`,
    '',
    '## Contents',
    '',
    ...(have.agents.length > 0 ? [`- Agents: ${have.agents.join(', ')}`] : []),
    ...(have.commands.length > 0 ? [`- Commands: ${have.commands.map((c) => `/${c}`).join(', ')}`] : []),
    ...(have.skills.length > 0 ? [`- Skills: ${have.skills.join(', ')}`] : []),
    ...(requires.length > 0 ? [`- Requires: ${requires.map((r) => `${bundle.npm.scope}/${r}`).join(', ')}`] : []),
    '',
    '## License',
    '',
    `${bundle.license}. See LICENSE.`,
    '',
  ];
  return lines.join('\n');
}

/** The package.json of a pack's source package, from its bundle.json. */
export function sourceManifest(pack) {
  const dir = path.join(packsDir, pack);
  const bundle = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const scope = bundle.npm?.scope;
  if (typeof scope !== 'string' || !scope.startsWith('@')) throw new Error(`packs/${pack}/bundle.json: npm.scope must be an @scope`);
  if (bundle.name !== pack) throw new Error(`packs/${pack}/bundle.json: name ${bundle.name} is not the folder name`);
  const keywords = [...new Set(['hangar-pack', ...(bundle.keywords ?? [])])];
  const files = [...new Set([...readdirSync(dir).filter((f) => !f.startsWith('.')), 'LICENSE', 'README.md'])].sort();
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
  cpSync(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));
  if (!existsSync(path.join(out, 'README.md'))) writeFileSync(path.join(out, 'README.md'), sourceReadme(pack));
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
