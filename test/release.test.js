import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { packages } from '../scripts/packages.mjs';

const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the root package is private: only the pack packages are published', () => {
  assert.equal(root.private, true);
});

test('release packages: one per pack per target, scoped, at the root version', async () => {
  const list = await packages();
  assert.ok(list.some((p) => p.id === 'crew-core:claude'));
  assert.equal(new Set(list.map((p) => p.name)).size, list.length, 'package names are unique');
  for (const p of list) {
    assert.equal(p.id, `${p.pack}:${p.target}`);
    assert.equal(p.name, `@myszon01/${p.pack}-${p.target}`);
    // The Release workflow checks the same on a tag; here a mismatch shows up in the version PR.
    assert.equal(p.version, root.version, `packs/${p.pack}/bundle.json version equals package.json`);
  }
});
