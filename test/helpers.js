import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planDigest } from '../packs/crew-core/skills/hangar-plan/scripts/plan.mjs';

export const SCRIPTS = fileURLToPath(new URL('../packs/crew-core/skills/hangar-plan/scripts/', import.meta.url));
const dirs = [];
export const cleanup = () => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));

/** A temporary folder that `cleanup` removes. */
export function tempDir(prefix = 'hangar-tmp-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A throwaway git repository with one commit. */
export function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-test-'));
  dirs.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'core.autocrlf', 'false');
  write(dir, '.gitignore', 'ignored/\n');
  write(dir, 'README.md', '# demo\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git, write: (f, text) => write(dir, f, text) };
}

export function write(dir, file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

/** Run hangar.mjs; returns { status, stdout, stderr }. */
export function hangar(cwd, ...args) {
  const opts = typeof args.at(-1) === 'object' ? args.pop() : {};
  // NODE_TEST_CONTEXT would make the plan's own `node --test` report to this test runner instead of exiting.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return spawnSync(process.execPath, [path.join(SCRIPTS, 'hangar.mjs'), ...args], { cwd, encoding: 'utf8', env, ...opts });
}

export const planMarkdown = (plan) => `# ${plan.title}\n\nProse for people.\n\n\`\`\`json hangar-plan\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;

/** Approve a plan the way Agent Hangar or `hangar.mjs approve` does. */
export const approved = (plan, by = 'maintainer') => ({
  ...plan, status: 'approved', approval: { by, at: '2026-12-30T10:00:00Z', revision: plan.revision, digest: planDigest(plan) },
});

// A test command that is portable across sh and cmd.exe: run a node test file, with a JUnit report in {report}.
export const nodeTest = (file) => `node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="{report}/junit.xml" ${file}`;
export const NODE_TEST = nodeTest('test/greet.test.mjs');
export const REPORT = { format: 'junit' };

export function demoPlan(extra = {}) {
  return {
    format: 'hangar-plan/1',
    id: 'greeting',
    title: 'Add a greeting',
    status: 'draft',
    revision: 1,
    goal: 'greet() returns a greeting.',
    checks: [{ name: 'all', command: 'node --test test/greet.test.mjs' }],
    tasks: [
      {
        id: 'T1',
        title: 'Add greet()',
        owner: 'developer',
        files: ['src/greet.mjs'],
        testFiles: ['test/greet.test.mjs'],
        acceptance: [{ id: 'T1.A1', criterion: "greet('Ada') returns 'Hello, Ada!'" }],
        test: { command: nodeTest('test/greet.test.mjs'), report: REPORT },
      },
      {
        id: 'T2',
        title: 'Document it',
        kind: 'change',
        owner: 'developer',
        description: 'README only.',
        dependsOn: ['T1'],
        files: ['README.md'],
        test: { command: 'node -e "process.exit(require(\'fs\').readFileSync(\'README.md\',\'utf8\').includes(\'greet\') ? 0 : 1)"' },
      },
    ],
    ...extra,
  };
}

export const GREET_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { greet } from '../src/greet.mjs';
test('T1.A1 greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'));
`;
