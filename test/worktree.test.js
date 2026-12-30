import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { couldNotRun, programOf, runCommand } from '../packs/crew-core/skills/hangar-plan/scripts/exec.mjs';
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
  assert.ok(couldNotRun(missing), `exit ${missing.exitCode}`);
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

test('snapshots read the bytes on disk: skip-worktree, assume-unchanged and clean filters change nothing', () => {
  const { dir, git, write } = repo();
  write('test/x.test.mjs', 'strong\n');
  write('test/y.test.mjs', 'strong\n');
  write('test/z.test.mjs', 'strong\n');
  git('add', '.');
  git('commit', '-qm', 'tests');
  const base = snapshot(dir);
  const weakened = (file) => {
    write(file, 'weak\n');
    const changed = changedFiles(dir, base, snapshot(dir));
    write(file, 'strong\n');
    return changed;
  };
  git('update-index', '--skip-worktree', 'test/x.test.mjs');
  assert.deepEqual(weakened('test/x.test.mjs'), ['test/x.test.mjs'], 'skip-worktree');
  git('update-index', '--assume-unchanged', 'test/y.test.mjs');
  assert.deepEqual(weakened('test/y.test.mjs'), ['test/y.test.mjs'], 'assume-unchanged');
  // A clean filter that turns the weak test back into the strong one, as git add would store it.
  git('config', 'filter.hide.clean', 'node -e "process.stdout.write(\'strong\\n\')"');
  write('.git/info/attributes', 'test/z.test.mjs filter=hide\n');
  assert.deepEqual(weakened('test/z.test.mjs'), ['test/z.test.mjs'], 'clean filter');
  assert.equal(snapshot(dir), base);
});

test('a run ends soon after its command exits, even when a process that left the group holds the output open', async () => {
  const { dir } = repo();
  // The escapee starts its own session (setsid on POSIX), keeps stdout open for 20 s and prints its pid.
  write(dir, 'escape.cjs', "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'inherit' });\nc.unref();\nconsole.log('pid', c.pid);\n");
  const logFile = path.join(dir, 'run.log');
  for (const [command, timeoutSeconds] of [['node escape.cjs', 600], ['node escape.cjs && node -e "setTimeout(() => {}, 20000)"', 1]]) {
    const t = Date.now();
    const r = await runCommand(command, { cwd: dir, timeoutSeconds, echo: null, log: logFile });
    const pid = Number(/pid (\d+)/.exec(readFileSync(logFile, 'utf8'))?.[1]);
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    assert.ok(Date.now() - t < 10000, `${command}: took ${Date.now() - t} ms`);
    assert.equal(r.timedOut, timeoutSeconds === 1);
    if (timeoutSeconds !== 1) assert.equal(r.exitCode, 0);
  }
});

test('a command whose program is not installed does not run, whatever language the shell speaks', async () => {
  assert.equal(programOf('node --test a.mjs'), 'node');
  assert.equal(programOf('npm run test&&x'), 'npm');
  assert.equal(programOf('FOO=1 node x'), null);
  assert.equal(programOf('./run.sh'), null);
  assert.equal(programOf('"C:/Program Files/x.exe"'), null);
  const r = await runCommand('no-such-command-hangar-test --flag', { echo: null });
  assert.equal(r.notFound, true);
  assert.equal(r.exitCode, null);
  assert.ok(couldNotRun(r));
  // Output that happens to contain cmd.exe's English message is just output.
  const said = await runCommand('node -e "console.log(\'x is not recognized as an internal or external command\'); process.exit(1)"', { echo: null });
  assert.equal(said.exitCode, 1);
  assert.ok(!couldNotRun(said));
});
