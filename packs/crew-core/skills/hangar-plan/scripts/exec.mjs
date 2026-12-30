// Run a plan's test or check command exactly once through the platform shell, with a timeout that kills the
// whole process tree, and save its output. No dependencies.
//
// The command string is passed to the shell as one argument and is never split or re-joined:
//   POSIX:   /bin/sh -c "<command>"
//   Windows: cmd.exe /d /s /c "<command>"   (Node's `shell: true`)

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';

/** Exit codes that mean the command could not run at all, so they never prove red. */
export const NOT_RUN = process.platform === 'win32' ? [9009] : [126, 127];

// cmd.exe often reports a missing command as exit code 1, so on Windows its message is checked as well.
const CMD_NOT_FOUND = /is not recognized as an internal or external command/;

/** True when a finished run shows the command could not run at all. */
export function couldNotRun({ exitCode, notFound }) {
  return NOT_RUN.includes(exitCode) || notFound === true;
}

export function runCommand(command, { cwd, timeoutSeconds = 600, log, echo = process.stderr } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (log) mkdirSync(path.dirname(log), { recursive: true });
    const out = log ? createWriteStream(log) : null;
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // its own process group, so a timeout can kill all of it
      windowsHide: true,
    });
    let head = '';
    const write = (chunk) => {
      if (head.length < 4096) head += chunk.toString();
      out?.write(chunk);
      echo?.write(chunk);
    };
    child.stdout.on('data', write);
    child.stderr.on('data', write);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutSeconds * 1000);
    let error;
    child.on('error', (e) => { error = e; });
    // A test command must not leave processes behind; they would also hold its output open. (POSIX only: on
    // Windows the pid of a process that has exited can be reused, so only a timeout kills there.)
    if (process.platform !== 'win32') child.on('exit', () => killTree(child.pid));
    child.on('close', (code) => {
      clearTimeout(timer);
      const done = () => resolve({
        exitCode: timedOut || error || code === null ? null : code,
        timedOut,
        error: error?.message,
        durationMs: Date.now() - started,
        ...(process.platform === 'win32' && CMD_NOT_FOUND.test(head) && { notFound: true }),
      });
      if (out) out.end(done);
      else done();
    });
  });
}

export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}
