#!/usr/bin/env node
// Snapshots of the working tree, for /build. Never changes the index, HEAD or any file.
//
//   node worktree.mjs snapshot                         print a git tree id for the working tree as it is now
//                                                      (tracked and untracked files, .gitignore respected,
//                                                      .hangar/ left out so plan edits do not change it)
//   node worktree.mjs diff <tree> [paths...]           print the diff from <tree> to the working tree now
//                                                      (only for the given paths, if any)
//   node worktree.mjs scope <tree> <plan.md> <task>    list files changed since <tree>; exit 1 if any is
//                                                      outside the task's write set ("files")

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPlanFile } from './check-plan.mjs';

function git(args, opts = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/** Tree id of the working tree, written through a temporary copy of the index. */
export function snapshot(cwd = '.') {
  const top = git(['rev-parse', '--show-toplevel'], { cwd }).trim();
  const index = path.resolve(top, git(['rev-parse', '--git-path', 'index'], { cwd: top }).trim());
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-index-'));
  const tmpIndex = path.join(dir, 'index');
  try {
    if (existsSync(index)) copyFileSync(index, tmpIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    git(['add', '-A', '--', '.', ':(exclude).hangar'], { cwd: top, env });
    // Files already tracked under .hangar/ stay in the copied index; drop them so plan edits never change the id.
    git(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', '.hangar'], { cwd: top, env });
    return git(['write-tree'], { cwd: top, env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function changedFiles(tree, cwd = '.') {
  const now = snapshot(cwd);
  return git(['diff', '--name-only', '--no-renames', tree, now], { cwd }).split('\n').filter(Boolean);
}

/** Glob → RegExp: `**` any depth, `*` within one path segment, `?` one character; paths use `/`. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function outsideWriteSet(files, globs) {
  const res = globs.map(globToRegExp);
  return files.filter((f) => !res.some((re) => re.test(f)));
}

function main([cmd, ...args]) {
  if (cmd === 'snapshot') {
    console.log(snapshot());
    return 0;
  }
  if (cmd === 'diff' && args.length >= 1) {
    const [tree, ...paths] = args;
    process.stdout.write(git(['diff', '--no-renames', tree, snapshot(), '--', ...paths]));
    return 0;
  }
  if (cmd === 'scope' && args.length === 3) {
    const [tree, planFile, taskId] = args;
    const { plan, errors } = checkPlanFile(planFile);
    if (errors.length) {
      errors.forEach((e) => console.error(`error: ${e}`));
      return 2;
    }
    const task = plan.tasks.find((t) => t.id === taskId);
    if (!task) {
      console.error(`error: no task ${taskId} in ${planFile}`);
      return 2;
    }
    // The plan file itself is written by the runner, so it never counts against a task.
    const top = git(['rev-parse', '--show-toplevel']).trim();
    const planRel = path.relative(top, path.resolve(planFile)).split(path.sep).join('/');
    const changed = changedFiles(tree).filter((f) => f !== planRel);
    const outside = outsideWriteSet(changed, task.files ?? []);
    changed.forEach((f) => console.log(`${outside.includes(f) ? 'OUTSIDE' : 'ok'}\t${f}`));
    if (outside.length) console.error(`${outside.length} file(s) changed outside ${taskId}'s write set`);
    return outside.length ? 1 : 0;
  }
  console.error('usage: worktree.mjs snapshot | diff <tree> [paths...] | scope <tree> <plan.md> <task-id>');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 2;
  }
}
