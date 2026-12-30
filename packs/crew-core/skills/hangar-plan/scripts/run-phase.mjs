#!/usr/bin/env node
// Run a task's test command and decide red or green from its exit code, never from anyone's word.
//
//   node run-phase.mjs red|green|check [--cwd <dir>] [--timeout <seconds>] [--by <name>] -- <command...>
//
// The command's own output goes to stderr. The last line on stdout is one evidence entry (JSON) to append
// to the task's "evidence" list. Exit status: 0 if the phase is proven (red: the command failed with a
// non-zero exit code; green and check: it exited 0), 1 if not, 2 on a usage error.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshot } from './worktree.mjs';

export function runPhase(phase, command, { cwd = '.', timeoutSeconds = 600, by = 'build' } = {}) {
  const tree = gitTree(cwd); // before the run: the code that was tested, not files the run wrote
  const shell = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', command]] : ['sh', ['-c', command]];
  const result = spawnSync(shell[0], shell[1], {
    cwd,
    // stdout is kept for the evidence line, so the command's stdout goes to stderr too.
    stdio: ['ignore', 2, 2],
    timeout: timeoutSeconds * 1000,
  });
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
  const exitCode = timedOut || result.status === null ? null : result.status;
  const proven = phase === 'red' ? Number.isInteger(exitCode) && exitCode !== 0 : exitCode === 0;
  const evidence = { phase, at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), by, command, exitCode };
  if (tree) evidence.tree = tree;
  if (timedOut) evidence.summary = `timed out after ${timeoutSeconds}s`;
  else if (result.error) evidence.summary = `could not start: ${result.error.message}`;
  return { proven, evidence };
}

// The tree the command ran against, so a review can be tied to the exact code that was tested.
function gitTree(cwd) {
  try {
    return snapshot(cwd);
  } catch {
    return undefined; // not a git checkout
  }
}

function main(argv) {
  const sep = argv.indexOf('--');
  const [phase, ...rest] = sep === -1 ? argv : argv.slice(0, sep);
  const command = sep === -1 ? '' : argv.slice(sep + 1).join(' ');
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (rest[i] === '--cwd') opts.cwd = value;
    else if (rest[i] === '--timeout') opts.timeoutSeconds = Number(value);
    else if (rest[i] === '--by') opts.by = value;
    else return usage(`unknown option ${rest[i]}`);
  }
  if (!['red', 'green', 'check'].includes(phase)) return usage('the phase must be red, green or check');
  if (!command.trim()) return usage('give the command after --');
  if (opts.timeoutSeconds !== undefined && !(Number.isInteger(opts.timeoutSeconds) && opts.timeoutSeconds >= 1)) {
    return usage('--timeout needs a whole number of seconds');
  }
  const { proven, evidence } = runPhase(phase, command, opts);
  const want = phase === 'red' ? 'a non-zero exit code' : 'exit code 0';
  console.error(`${phase}: ${proven ? 'proven' : 'NOT proven'} (exit code ${evidence.exitCode ?? 'none'}, wanted ${want})`);
  console.log(JSON.stringify(evidence));
  return proven ? 0 : 1;
}

function usage(message) {
  console.error(`run-phase: ${message}\nusage: run-phase.mjs red|green|check [--cwd <dir>] [--timeout <s>] [--by <name>] -- <command...>`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
