import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
// agentic-bundle has no documented library API yet; these are the modules its CLI uses.
import { loadBundle, validateBundle } from '@myszon01/agentic-bundle/lib/bundle.js';

const root = fileURLToPath(new URL('../packs/', import.meta.url));
const packs = readdirSync(root).filter((d) => existsSync(path.join(root, d, 'bundle.json'))).sort();
const WRITE_TOOLS = ['write', 'edit', 'bash'];
// Roles that must not change anything: their allowlist is enforced by the agent, not just their wording.
const READ_ONLY = new Set(['planner', 'reviewer']);

test('there is a crew-core pack', () => assert.ok(packs.includes('crew-core')));

for (const pack of packs) {
  test(`${pack}: valid for agentic-bundle, no warnings`, async () => {
    const bundle = await loadBundle(path.join(root, pack));
    const { errors, warnings } = validateBundle(bundle);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(bundle.name, pack, 'bundle.json "name" equals the folder name');
    assert.ok(bundle.manifest.keywords?.includes('hangar-pack'), 'Agent Hangar finds packs by the "hangar-pack" keyword');
  });

  test(`${pack}: every agent has a tool allowlist, and read-only roles cannot write`, async () => {
    const bundle = await loadBundle(path.join(root, pack));
    for (const agent of bundle.agents) {
      assert.ok(Array.isArray(agent.meta.tools) && agent.meta.tools.length, `${agent.name}: needs a tools list`);
      if (READ_ONLY.has(agent.name) || /-(planner|reviewer)$/.test(agent.name)) {
        const bad = agent.meta.tools.filter((t) => WRITE_TOOLS.includes(t));
        assert.deepEqual(bad, [], `${agent.name} is read-only`);
      }
    }
  });
}

test('crew-core: the roles /plan and /build delegate to exist', async () => {
  const bundle = await loadBundle(path.join(root, 'crew-core'));
  const agents = new Set(bundle.agents.map((a) => a.name));
  assert.deepEqual([...agents].sort(), ['developer', 'planner', 'reviewer', 'tester']);
  const commands = new Map(bundle.commands.map((c) => [c.name, c.body]));
  assert.deepEqual([...commands.keys()].sort(), ['build', 'plan']);
  for (const [name, body] of commands) {
    for (const role of body.match(/`(planner|tester|developer|reviewer)`/g) ?? []) {
      assert.ok(agents.has(role.slice(1, -1)), `/${name} names ${role}`);
    }
  }
  assert.match(commands.get('build'), /run-phase\.mjs red/);
  assert.match(commands.get('build'), /maxReviewRounds/);
});
