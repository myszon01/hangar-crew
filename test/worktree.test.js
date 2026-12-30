import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { runCommand, NOT_RUN } from '../packs/crew-core/skills/hangar-plan/scripts/exec.mjs';
import { changedFiles, globToRegExp, outside, snapshot } from '../packs/crew-core/skills/hangar-plan/scripts/worktree.mjs';
import { cleanup, repo, write } from './helpers.js';

after(cleanup);

test('globs', () => {
  assert.ok(globToRegExp('src/**').test('src/a/b.ts'));
  assert.ok(globToRegExp('src/**/x.ts').test('src/x.ts'));
  assert.ok(globToRegExp('src/**/x.ts').test('src/a/b/x.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'));
  assert.ok(globToRegExp('src/?.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('a.b').test('axb'));
  assert.deepEqual(outside(['src/a.ts', 'README.md'], ['src/**']), ['README.md']);
});

test('snapshots: untracked files count; .hangar/, ignored files and excluded paths do not; git state is untouched', () => {
  const { dir, git, write } = repo();
  const s1 = snapshot(dir);
  assert.equal(snapshot(dir), s1, 'stable');
  write('.hangar/plans/p.md', 'plan');
  write('ignored/x', 'x');
  write('plans/elsewhere.md', 'a plan kept outside .hangar');
  assert.equal(snapshot(dir, { exclude: ['plans/elsewhere.md'] }), s1);
  write('new.txt', 'new');
  const s2 = snapshot(dir);
  assert.notEqual(s2, s1);
  write('README.md', 'changed\n');
  assert.notEqual(snapshot(dir), s2);
  assert.match(git('status', '--porcelain'), /^ M README\.md$/m, 'still unstaged');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'the index is untouched');
});

test('non-ASCII and spaced paths are reported as they are', () => {
  const { dir, write } = repo();
  const base = snapshot(dir);
  write('src/żółw ü.ts', 'x');
  const changed = changedFiles(dir, base, snapshot(dir));
  assert.deepEqual(changed, ['src/żółw ü.ts']);
  assert.deepEqual(outside(changed, ['src/**']), []);
});

test('a command runs once through the shell, exactly as written', async () => {
  const r = await runCommand('node -e "process.exit(Number(process.argv[1]))" 7', { echo: null });
  assert.equal(r.exitCode, 7);
  assert.equal((await runCommand('node -e "process.exit(0)" && node -e "process.exit(3)"', { echo: null })).exitCode, 3);
  const missing = await runCommand('no-such-command-hangar-test', { echo: null });
  assert.ok(NOT_RUN.includes(missing.exitCode), `exit ${missing.exitCode}`);
});

test('a timeout kills the whole process tree and proves nothing', async () => {
  const { dir } = repo();
  const marker = path.join(dir, 'survivor');
  // The shell starts node, which starts a grandchild that would write the marker after 2 s.
  write(dir, 'grandchild.cjs', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 2000);\n`);
  write(dir, 'parent.cjs', "require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'grandchild.cjs')], { stdio: 'inherit' });\nsetTimeout(() => {}, 10000);\n");
  const r = await runCommand('node parent.cjs', { cwd: dir, timeoutSeconds: 1, echo: null });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  await new Promise((res) => setTimeout(res, 2500));
  assert.equal(existsSync(marker), false, 'the grandchild was killed too');
});
