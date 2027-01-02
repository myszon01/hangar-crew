import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { packages } from '../scripts/packages.mjs';
import { buildSourcePackage, packNames } from '../scripts/source-package.mjs';

const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the root package is private: only the pack packages are published', () => {
  assert.equal(root.private, true);
});

test('release packages: one rendered package per pack per target, scoped, at the root version', async () => {
  const list = await packages();
  assert.ok(list.some((p) => p.id === 'crew-core:claude'));
  assert.equal(new Set(list.map((p) => p.name)).size, list.length, 'package names are unique');
  for (const p of list.filter((p) => p.target !== 'source')) {
    assert.equal(p.id, `${p.pack}:${p.target}`);
    assert.equal(p.name, `@myszon01/${p.pack}-${p.target}`);
    // The Release workflow checks the same on a tag; here a mismatch shows up in the version PR.
    assert.equal(p.version, root.version, `packs/${p.pack}/bundle.json version equals package.json`);
  }
});

test('a usage-only pack is released as its source package only: there is nothing to render for an agent', async () => {
  const list = await packages();
  assert.deepEqual(list.filter((p) => p.pack === 'crew-usage-litellm').map((p) => p.id), ['crew-usage-litellm:source']);
});

test('every pack has a source package @<scope>/<pack> at the root version, listed first for the release', async () => {
  const list = await packages();
  for (const pack of packNames()) {
    const source = list.find((p) => p.id === `${pack}:source`);
    assert.ok(source, `${pack}:source is released`);
    assert.equal(source.name, `@myszon01/${pack}`);
    assert.equal(source.version, root.version);
  }
});

test('a packed source package holds the pack folder, its package.json, LICENSE and a README, with the hangar-pack keyword', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'crew-source-test-'));
  try {
    for (const pack of packNames()) {
      const dir = path.join(tmp, pack);
      const manifest = buildSourcePackage(pack, dir);
      assert.ok(manifest.keywords.includes('hangar-pack'));
      assert.equal(manifest.scripts, undefined, 'no install scripts');
      assert.equal(manifest.dependencies, undefined);
      const bundle = JSON.parse(readFileSync(new URL(`../packs/${pack}/bundle.json`, import.meta.url), 'utf8'));
      assert.equal(manifest.version, bundle.version, 'bundle.json version equals the package version');
      const out = execFileSync('npm', ['pack', dir, '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', shell: process.platform === 'win32' });
      const packed = JSON.parse(out)[0].files.map((f) => f.path).sort();
      const expected = [...new Set([...walk(fileURLToPath(new URL(`../packs/${pack}/`, import.meta.url))), 'package.json', 'LICENSE', 'README.md'])].sort();
      assert.deepEqual(packed, expected, `${pack}: the tarball is the pack folder, with LICENSE and a README`);
      assert.equal(readFileSync(path.join(dir, 'LICENSE'), 'utf8'), readFileSync(new URL('../LICENSE', import.meta.url), 'utf8'));
      const readme = readFileSync(path.join(dir, 'README.md'), 'utf8');
      assert.match(readme, /^# \S/, `${pack}: README has a title`);
      assert.ok(readme.includes(bundle.description) || existsSync(new URL(`../packs/${pack}/README.md`, import.meta.url)), `${pack}: README describes the pack`);
      const repo = manifest.repository;
      assert.equal(repo?.directory, `packs/${pack}`, `${pack}: repository.directory`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function walk(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name.startsWith('.')) return [];
    const rel = prefix === '' ? d.name : `${prefix}/${d.name}`;
    return d.isDirectory() ? walk(path.join(dir, d.name), rel) : [rel];
  });
}
