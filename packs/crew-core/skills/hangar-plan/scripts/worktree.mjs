// Snapshots of the working tree. Never changes the index, HEAD or any file. No dependencies.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function git(args, opts = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

// Real paths on both sides, so short (8.3) Windows names and symlinked temp folders compare equal.
const real = (p) => realpathSync.native(path.resolve(p));
export const projectRoot = (cwd = '.') => real(git(['rev-parse', '--show-toplevel'], { cwd }).trim());

/** A path relative to the project root, with "/" separators. The file's folder must exist. */
export function relToRoot(root, file) {
  const abs = path.resolve(file);
  const dir = existsSync(abs) ? real(abs) : path.join(real(path.dirname(abs)), path.basename(abs));
  return path.relative(root, dir).split(path.sep).join('/');
}

/**
 * Git tree id of the working tree: tracked and untracked files, .gitignore respected, `.hangar/` and the
 * `exclude` paths (relative to the root) left out. Written through a temporary copy of the index.
 */
export function snapshot(root, { exclude = [] } = {}) {
  const index = path.resolve(root, git(['rev-parse', '--git-path', 'index'], { cwd: root }).trim());
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-index-'));
  const tmpIndex = path.join(dir, 'index');
  try {
    if (existsSync(index)) copyFileSync(index, tmpIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const skip = ['.hangar', ...exclude];
    git(['add', '-A', '--', '.', ...skip.map((p) => `:(exclude,literal)${p}`)], { cwd: root, env });
    // Paths already tracked stay in the copied index; drop them so they never change the id.
    git(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', ...skip.map((p) => `:(literal)${p}`)], { cwd: root, env });
    return git(['write-tree'], { cwd: root, env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Files that differ between two tree ids. */
export function changedFiles(root, from, to) {
  return git(['diff', '--name-only', '--no-renames', '-z', from, to], { cwd: root }).split('\0').filter(Boolean);
}

export function diff(root, from, to, paths = []) {
  return git(['diff', '--no-renames', from, to, '--', ...paths.map((p) => `:(literal)${p}`)], { cwd: root });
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
  return new RegExp(`^${re}$`, 'u');
}

export const matches = (file, globs) => globs.some((g) => globToRegExp(g).test(file));
export const outside = (files, globs) => files.filter((f) => !matches(f, globs));
export const inside = (files, globs) => files.filter((f) => matches(f, globs));
