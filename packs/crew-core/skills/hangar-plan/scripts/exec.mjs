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

/** How long a run may hold its output open after it exits, or after a timeout kill, before it is cut off. */
export const GRACE_MS = 2000;

/** True when a finished run shows the command could not run at all. */
export function couldNotRun({ exitCode, notFound }) {
  return NOT_RUN.includes(exitCode) || notFound === true;
}

// cmd.exe's own commands, which `where` does not find.
const CMD_BUILTINS = new Set(['assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir',
  'echo', 'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink', 'move', 'path', 'pause',
  'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir', 'set', 'setlocal', 'shift', 'start', 'time',
  'title', 'type', 'ver', 'verify', 'vol']);

/**
 * The program a command starts, when it can be told without a shell: a plain first word. Assignments, paths,
 * quotes, variables and shell syntax give null, and then only the exit code says whether it ran.
 */
export function programOf(command) {
  const word = /^\s*([A-Za-z0-9_][A-Za-z0-9_.+-]*)(?=\s|$|&|\||;)/.exec(command)?.[1];
  return word ?? null;
}

/** False when the command's program is certainly not installed (checked with command -v, or where on Windows). */
export function programExists(program, { cwd } = {}) {
  if (process.platform === 'win32') {
    if (CMD_BUILTINS.has(program.toLowerCase())) return true;
    return spawnSync('where', [program], { cwd, stdio: 'ignore', windowsHide: true }).status === 0;
  }
  return spawnSync('/bin/sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', program], { cwd, stdio: 'ignore' }).status === 0;
}

export function runCommand(command, { cwd, timeoutSeconds = 600, log, echo = process.stderr, env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (log) mkdirSync(path.dirname(log), { recursive: true });
    const out = log ? createWriteStream(log) : null;
    const program = programOf(command);
    if (program && !programExists(program, { cwd })) {
      const message = `hangar: "${program}" was not found, so the command did not run: ${command}\n`;
      out?.write(message);
      echo?.write(message);
      const done = () => resolve({ exitCode: null, timedOut: false, notFound: true, error: `"${program}" not found`, durationMs: Date.now() - started });
      return out ? out.end(done) : done();
    }
    const child = spawn(command, {
      cwd,
      ...(env && { env }),
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // its own process group, so a timeout can kill all of it
      windowsHide: true,
    });
    const write = (chunk) => {
      out?.write(chunk);
      echo?.write(chunk);
    };
    child.stdout.on('data', write);
    child.stderr.on('data', write);
    let timedOut = false;
    let exitCode = null;
    let error;
    let settled = false;
    let grace;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // A process that left the group can still hold the pipes; stop reading them so the run ends.
      child.stdout.destroy();
      child.stderr.destroy();
      const done = () => resolve({
        exitCode: timedOut || error ? null : exitCode,
        timedOut,
        error: error?.message,
        durationMs: Date.now() - started,
      });
      if (out) out.end(done);
      else done();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      grace = setTimeout(finish, GRACE_MS);
    }, timeoutSeconds * 1000);
    child.on('error', (e) => { error = e; finish(); });
    child.on('exit', (code) => {
      exitCode = code;
      // A test command must not leave processes behind. (POSIX only: on Windows the pid of a process that has
      // exited can be reused, so only a timeout kills there.)
      if (process.platform !== 'win32') killTree(child.pid);
      if (!timedOut) grace = setTimeout(finish, GRACE_MS);
    });
    child.on('close', finish);
  });
}

/** Kill a run's whole process tree: its process group on POSIX, taskkill /T on Windows. */
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch { /* the group is gone */ }
}
