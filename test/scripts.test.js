import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPhase } from '../packs/crew-core/skills/hangar-plan/scripts/run-phase.mjs';
import { globToRegExp, outsideWriteSet, snapshot } from '../packs/crew-core/skills/hangar-plan/scripts/worktree.mjs';

const scripts = fileURLToPath(new URL('../packs/crew-core/skills/hangar-plan/scripts/', import.meta.url));
const fixtures = fileURLToPath(new URL('fixtures/plans/', import.meta.url));
const node = (script, args, opts) => spawnSync(process.execPath, [path.join(scripts, script), ...args], { encoding: 'utf8', ...opts });

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-test-'));
  dirs.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  writeFileSync(path.join(dir, '.gitignore'), 'ignored/\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git };
}

test('red is proven only by a non-zero exit code', () => {
  assert.equal(runPhase('red', 'exit 1').proven, true);
  assert.equal(runPhase('red', 'exit 0').proven, false);
  assert.equal(runPhase('green', 'exit 0').proven, true);
  assert.equal(runPhase('green', 'exit 3').proven, false);
  const { evidence } = runPhase('red', 'exit 7', { by: 'hangar' });
  assert.equal(evidence.exitCode, 7);
  assert.equal(evidence.by, 'hangar');
  assert.match(evidence.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('a timeout proves neither red nor green', () => {
  for (const phase of ['red', 'green']) {
    const { proven, evidence } = runPhase(phase, 'sleep 5', { timeoutSeconds: 1 });
    assert.equal(proven, false);
    assert.equal(evidence.exitCode, null);
    assert.match(evidence.summary, /timed out/);
  }
});

test('run-phase CLI: exit status and one evidence line on stdout', () => {
  const r = node('run-phase.mjs', ['red', '--', 'echo', 'noise;', 'exit', '2']);
  assert.equal(r.status, 0);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'the command output goes to stderr');
  assert.equal(JSON.parse(lines[0]).exitCode, 2);
  assert.match(r.stderr, /noise/);
  assert.equal(node('run-phase.mjs', ['green', '--', 'exit 1']).status, 1);
  assert.equal(node('run-phase.mjs', ['blue', '--', 'true']).status, 2);
  assert.equal(node('run-phase.mjs', ['red']).status, 2);
});

test('check-plan CLI', () => {
  const ok = node('check-plan.mjs', [path.join(fixtures, 'valid.md'), '--ready']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'T2\nT4\n');
  const bad = node('check-plan.mjs', [path.join(scripts, 'check-plan.mjs')]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no ```json hangar-plan block/);
  const verdict = node('check-plan.mjs', ['--verdict', '-'], {
    input: 'Looks good.\n\n```json hangar-verdict\n{"verdict":"approve","summary":"ok","findings":[]}\n```\n',
  });
  assert.equal(verdict.status, 0, verdict.stderr);
  assert.equal(JSON.parse(verdict.stdout).verdict, 'approve');
});

test('globs', () => {
  assert.ok(globToRegExp('src/**').test('src/a/b.ts'));
  assert.ok(globToRegExp('src/**/x.ts').test('src/x.ts'));
  assert.ok(globToRegExp('src/**/x.ts').test('src/a/b/x.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'));
  assert.ok(globToRegExp('src/?.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('a.b').test('axb'));
  assert.deepEqual(outsideWriteSet(['src/a.ts', 'README.md'], ['src/**']), ['README.md']);
});

test('snapshots see untracked files, skip .hangar/ and ignored files, and leave git state alone', () => {
  const { dir, git } = repo();
  const s1 = snapshot(dir);
  assert.equal(snapshot(dir), s1, 'stable');
  mkdirSync(path.join(dir, '.hangar/plans'), { recursive: true });
  writeFileSync(path.join(dir, '.hangar/plans/p.md'), 'plan');
  mkdirSync(path.join(dir, 'ignored'));
  writeFileSync(path.join(dir, 'ignored/x'), 'x');
  assert.equal(snapshot(dir), s1, '.hangar/ and ignored files do not count');
  writeFileSync(path.join(dir, 'new.txt'), 'new');
  const s2 = snapshot(dir);
  assert.notEqual(s2, s1, 'an untracked file counts');
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  assert.notEqual(snapshot(dir), s2, 'a tracked change counts');
  assert.match(git('status', '--porcelain'), /^ M a\.txt$/m, 'the change is still unstaged');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'the index is untouched');
});

test('worktree scope: files outside the task write set fail', () => {
  const { dir } = repo();
  mkdirSync(path.join(dir, '.hangar/plans'), { recursive: true });
  const plan = readFileSync(path.join(fixtures, 'valid.md'), 'utf8');
  writeFileSync(path.join(dir, '.hangar/plans/greeting.md'), plan);
  const base = node('worktree.mjs', ['snapshot'], { cwd: dir }).stdout.trim();
  mkdirSync(path.join(dir, 'src/cli'), { recursive: true });
  writeFileSync(path.join(dir, 'src/cli/main.js'), 'x');
  // The runner's own plan edits never count against a task.
  writeFileSync(path.join(dir, '.hangar/plans/greeting.md'), `${plan}\n`);
  const inScope = node('worktree.mjs', ['scope', base, '.hangar/plans/greeting.md', 'T2'], { cwd: dir });
  assert.equal(inScope.status, 0, inScope.stderr);
  assert.equal(inScope.stdout, 'ok\tsrc/cli/main.js\n');
  writeFileSync(path.join(dir, 'a.txt'), 'oops\n');
  const outside = node('worktree.mjs', ['scope', base, '.hangar/plans/greeting.md', 'T2'], { cwd: dir });
  assert.equal(outside.status, 1);
  assert.match(outside.stdout, /OUTSIDE\ta\.txt/);
  const diff = node('worktree.mjs', ['diff', base], { cwd: dir });
  assert.match(diff.stdout, /\+oops/);
  assert.match(diff.stdout, /src\/cli\/main\.js/);
});

test('worktree diff can be limited to some paths', () => {
  const { dir } = repo();
  const base = node('worktree.mjs', ['snapshot'], { cwd: dir }).stdout.trim();
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  writeFileSync(path.join(dir, 'b.txt'), 'new\n');
  assert.equal(node('worktree.mjs', ['diff', base, 'b.txt'], { cwd: dir }).stdout.includes('a.txt'), false);
  assert.match(node('worktree.mjs', ['diff', base, 'b.txt'], { cwd: dir }).stdout, /\+new/);
});
