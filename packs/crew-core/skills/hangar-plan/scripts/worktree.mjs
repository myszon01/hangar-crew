// Snapshots of the working tree. Never changes the index, HEAD or any file. No dependencies.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function git(args, opts = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/** Whether git ignores a path (which need not exist). */
export const isIgnored = (root, rel) => spawnSync('git', ['check-ignore', '-q', '--no-index', '--', rel], { cwd: root }).status === 0;

// Real paths on both sides, so short (8.3) Windows names and symlinked temp folders compare equal.
const real = (p) => realpathSync.native(path.resolve(p));
export const projectRoot = (cwd = '.') => real(git(['rev-parse', '--show-toplevel'], { cwd }).trim());

/** A path relative to the project root, with "/" separators. The file's folder must exist. */
export function relToRoot(root, file) {
  const abs = path.resolve(file);
  const dir = existsSync(abs) ? real(abs) : path.join(real(path.dirname(abs)), path.basename(abs));
  return path.relative(root, dir).split(path.sep).join('/');
}

// Never trust the repository's own idea of the working tree: the index can mark files skip-worktree or
// assume-unchanged, and config can add clean filters or an fsmonitor. These settings switch all of that off.
const RAW = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.ignoreStat=false'];

/**
 * Git tree id of the working tree: tracked and untracked files, .gitignore respected, `.hangar/` and the
 * `exclude` paths (relative to the root) left out. The tree is built from the bytes on disk, with no filters,
 * into a temporary empty index, so nothing in the repository's index or config changes what it contains.
 */
export function snapshot(root, { exclude = [] } = {}) {
  const skip = ['.hangar', ...exclude];
  const skipped = (f) => skip.some((p) => f === p || f.startsWith(`${p}/`));
  const listed = git([...RAW, 'ls-files', '-c', '-o', '--exclude-standard', '-z'], { cwd: root }).split('\0').filter(Boolean);
  const staged = new Map(); // gitlinks (submodules) keep the commit the index records
  for (const line of git([...RAW, 'ls-files', '-s', '-z'], { cwd: root }).split('\0').filter(Boolean)) {
    const [meta, file] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
    const [mode, sha] = meta.split(' ');
    if (mode === '160000') staged.set(file, sha);
  }
  const files = [];
  const links = [];
  const entries = [];
  for (const file of [...new Set(listed)].sort()) {
    if (file.endsWith('/') || skipped(file)) continue; // a nested repository, or a path that never counts
    let st;
    try { st = lstatSync(path.join(root, file)); } catch { continue; } // deleted
    if (st.isSymbolicLink()) links.push(file);
    else if (st.isFile()) files.push({ file, mode: process.platform !== 'win32' && st.mode & 0o111 ? '100755' : '100644' });
    else if (st.isDirectory() && staged.has(file)) entries.push(`160000 ${staged.get(file)}\t${file}`);
  }
  // hash-object reads paths one per line, so a name with a line break is hashed on its own.
  const plain = files.filter((f) => !f.file.includes('\n'));
  const shas = plain.length
    ? git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: root, input: plain.map((f) => f.file).join('\n') + '\n' }).trim().split('\n')
    : [];
  plain.forEach((f, i) => entries.push(`${f.mode} ${shas[i]}\t${f.file}`));
  for (const f of files.filter((x) => x.file.includes('\n'))) {
    entries.push(`${f.mode} ${git(['hash-object', '-w', '--no-filters', '--stdin'], { cwd: root, input: readFileSync(path.join(root, f.file)) }).trim()}\t${f.file}`);
  }
  for (const file of links) {
    entries.push(`120000 ${git(['hash-object', '-w', '--no-filters', '--stdin'], { cwd: root, input: readlinkSync(path.join(root, file)) }).trim()}\t${file}`);
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    git(['update-index', '-z', '--index-info'], { cwd: root, env, input: entries.map((e) => `${e}\0`).join('') });
    return git(['write-tree'], { cwd: root, env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Keep a snapshot from git gc: trees no ref reaches are pruned after two weeks (at once with --prune=now),
 * and a paused plan needs its old trees for diffs. Refs live under refs/hangar/<plan-id>/.
 */
export const pinTree = (root, planId, name, tree) => git(['update-ref', `refs/hangar/${planId}/${name}`, tree], { cwd: root });

/** Drop a plan's pinned snapshots (when its run is done). */
export function unpinPlan(root, planId) {
  const refs = git(['for-each-ref', '--format=%(refname)', `refs/hangar/${planId}/`], { cwd: root }).split('\n').filter(Boolean);
  if (refs.length) git(['update-ref', '--stdin'], { cwd: root, input: refs.map((r) => `delete ${r}\n`).join('') });
  return refs.length;
}

/** Tracked and untracked files that are not ignored, relative to the root. */
export const listFiles = (root) => git([...RAW, 'ls-files', '-c', '-o', '--exclude-standard', '-z'], { cwd: root }).split('\0').filter(Boolean);

/** Symbolic links in the working tree that lead outside the project: changes made through them are not seen. */
export function outsideLinks(root) {
  return listFiles(root).filter((f) => {
    try {
      if (!lstatSync(path.join(root, f)).isSymbolicLink()) return false;
      const rel = path.relative(root, real(path.join(root, f)));
      return rel.startsWith('..') || path.isAbsolute(rel);
    } catch {
      return false; // a dangling link
    }
  });
}

/** Files that differ between two tree ids. */
export function changedFiles(root, from, to) {
  return git(['diff', '--name-only', '--no-renames', '-z', from, to], { cwd: root }).split('\0').filter(Boolean);
}

/** A diff between two trees: everything but `exclude`, or with `only`, just those paths or globs. */
export function diff(root, from, to, { exclude = [], only } = {}) {
  const paths = only ? only.map((p) => (/[*?]/.test(p) ? `:(glob)${p}` : `:(literal)${p}`)) : ['.', ...exclude.map((p) => `:(exclude,literal)${p}`)];
  return git(['diff', '--no-renames', from, to, '--', ...paths], { cwd: root });
}

/** Every file path in a tree. */
export const treeFiles = (root, tree) => git(['ls-tree', '-r', '--name-only', '-z', tree], { cwd: root }).split('\0').filter(Boolean);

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
