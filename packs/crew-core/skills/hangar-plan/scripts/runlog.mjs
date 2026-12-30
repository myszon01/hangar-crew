// The run log: .hangar/runs/<plan-id>.jsonl, one event per line, append-only, written only by hangar.mjs (or
// by Agent Hangar following the same spec). The state of every task is computed from it. No dependencies.

import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import { isObj, limits, sha256, taskDigest } from './plan.mjs';

export const EVENT_TYPES = ['start', 'red', 'green', 'review', 'escalate', 'intervene', 'child', 'check', 'repair', 'abandon', 'release'];
export const TASK_STATUS = ['pending', 'started', 'red', 'green', 'rework', 'done', 'escalated', 'skipped'];
export const REASONS = ['rounds-exhausted', 'red-unproven', 'green-unproven', 'out-of-scope', 'tests-changed',
  'role-stopped', 'check-failed', 'child-unapproved'];
export const ACTIONS = ['accept-owner', 'side-with-reviewer', 'guidance', 'reassign', 'split', 'skip', 'retry'];
export const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
export const BLOCKING = ['blocker', 'major'];

export const runDir = (root) => path.join(root, '.hangar', 'runs');
export const runLogPath = (root, planId) => path.join(runDir(root), `${planId}.jsonl`);

export const headPath = (log) => log.replace(/\.jsonl$/, '.head.json');

/** The log's complete lines, without line ends, and the length in bytes of the part they make up. */
function readLines(file) {
  const text = readFileSync(file, 'utf8');
  const cut = text.lastIndexOf('\n') + 1; // an unterminated last line is a write that did not finish
  const lines = text.slice(0, cut).split('\n').slice(0, -1).map((l) => l.replace(/\r$/, '')).filter(Boolean);
  return { lines, complete: Buffer.byteLength(text.slice(0, cut)), partial: cut < text.length };
}

/**
 * Read and verify the log. Every line carries its sequence number and the hash of the line before it, and the
 * head file (<plan-id>.head.json) the number and hash of the last line, so an edited, reordered or removed line
 * is found. The result has `partial: true` when an unfinished last line was left out.
 */
export function readEvents(file, { checkHead = true } = {}) {
  const head = !checkHead ? null : existsSync(headPath(file)) ? JSON.parse(readFileSync(headPath(file), 'utf8')) : null;
  if (!existsSync(file)) {
    if (head?.seq > 0) throw new Error(`${file}: the log is missing; ${headPath(file)} says it had ${head.seq} event(s)`);
    return [];
  }
  const { lines, partial } = readLines(file);
  let prev = null;
  const hashes = [];
  const events = lines.map((line, i) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`${file}:${i + 1}: not valid JSON`);
    }
    if (e.seq !== i + 1 || e.prev !== prev) throw new Error(`${file}:${i + 1}: the log was edited (sequence or hash chain broken)`);
    prev = sha256(line);
    hashes.push(prev);
    return e;
  });
  const n = events.length;
  // The head may lag by one line: a run stopped between writing the line and the head.
  const headOk = !checkHead || (head ? (head.seq === n && head.hash === hashes[n - 1]) || (head.seq === n - 1 && head.hash === hashes[n - 2])
    : n <= 1);
  if (!headOk) {
    throw new Error(head && head.seq > n
      ? `${file}: the log ends at #${n} but ${headPath(file)} says #${head.seq}: events were removed`
      : `${file}: the last event does not match ${headPath(file)}: the log or its head was edited`);
  }
  events.partial = partial;
  return events;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const readLock = (lock) => { try { return readFileSync(lock, 'utf8'); } catch { return null; } };
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // it exists, owned by someone else
  }
};

/**
 * Run fn while holding <log>.lock, so two runners never append at once. The lock holds "<pid> <host> <nonce>".
 * A waiter takes over a lock only when it is stale: its process is gone (same host only, since a pid means
 * nothing across hosts or containers), or it is older than 60 s, far longer than any append. The takeover is
 * a rename, which only one waiter can win; if what it renamed is not the lock it judged stale, it puts it back.
 * A holder removes only its own lock.
 */
function withLock(file, fn) {
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const mine = `${process.pid} ${hostname()} ${randomUUID()}`;
  for (let waited = 0; ; waited += 25) {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, mine);
      closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const seen = readLock(lock);
      if (seen !== null && stale(lock, seen)) {
        takeOver(lock, seen);
        continue;
      }
      if (waited > 15000) throw new Error(`${lock}: another hangar.mjs (${seen ?? '?'}) is writing the log; try again`);
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    if (readLock(lock) === mine) rmSync(lock, { force: true });
  }
}

/**
 * Remove a stale lock. It is renamed to a unique name first, which only one waiter can win. If the renamed file
 * is not the lock that was judged stale (a runner took the lock in between), it is put back by creating the lock
 * again exclusively with its content; a lock that cannot be put back is never deleted: that is an error.
 */
export function takeOver(lock, seen) {
  const moved = `${lock}.${randomUUID()}`;
  try {
    renameSync(lock, moved);
  } catch {
    return false; // another waiter took it over first, or the holder released it
  }
  const got = readLock(moved);
  if (got === seen) {
    rmSync(moved, { force: true });
    return true;
  }
  try {
    const fd = openSync(lock, 'wx');
    writeSync(fd, got ?? '');
    closeSync(fd);
    rmSync(moved, { force: true });
  } catch {
    throw new Error(`${lock}: two runners raced for the lock and the live one could not be put back (it is in ${moved}). Stop every runner of this plan, remove both files, and run the step again.`);
  }
  return false;
}

function stale(lock, seen) {
  const [pid, host] = seen.split(' ');
  let age = 0;
  try { age = Date.now() - statSync(lock).mtimeMs; } catch { return false; }
  if (age > 60000) return true;
  return host === hostname() && Number(pid) > 0 && !alive(Number(pid));
}

/** Append one event; sets v, seq, at and prev, and moves the head. */
export function appendEvent(file, event) {
  return withLock(file, () => appendLocked(file, event));
}

function appendLocked(file, event) {
  if (existsSync(file)) {
    const { complete, partial } = readLines(file);
    if (partial) truncateSync(file, complete); // drop the line a stopped run left unfinished
  }
  const events = readEvents(file);
  const last = events.length ? readLines(file).lines.at(-1) : null;
  const full = {
    v: 1,
    seq: events.length + 1,
    at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    ...event,
    prev: last === null ? null : sha256(last),
  };
  const line = JSON.stringify(full);
  appendFileSync(file, `${line}\n`);
  const tmp = `${headPath(file)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ seq: full.seq, hash: sha256(line) })}\n`);
  renameSync(tmp, headPath(file));
  return full;
}

/**
 * Rewrite a lost or wrong head from the log as it is, then record a `repair` event. The chain is still checked;
 * only the head check is skipped. A person decides this (hangar.mjs repair-head needs a terminal).
 */
export function repairHead(file, { by, summary }) {
  return withLock(file, () => {
    readEvents(file, { checkHead: false });
    const previousHead = existsSync(headPath(file)) ? readFileSync(headPath(file), 'utf8').trim() : null;
    const { lines } = readLines(file);
    writeFileSync(headPath(file), `${JSON.stringify({ seq: lines.length, hash: sha256(lines.at(-1)) })}\n`);
    return appendLocked(file, { type: 'repair', by, summary, previousHead });
  });
}

// ---------------------------------------------------------------- verdicts and responses

/** Check a verdict object; returns a list of errors. */
export function checkVerdict(v, where = 'verdict') {
  const errors = [];
  if (!isObj(v)) return [`${where}: must be an object`];
  if (!['approve', 'changes'].includes(v.verdict)) errors.push(`${where}.verdict: "approve" or "changes"`);
  if (typeof v.summary !== 'string' || !v.summary.trim()) errors.push(`${where}.summary: required string`);
  if (!Array.isArray(v.findings)) return [...errors, `${where}.findings: required array (may be empty)`];
  v.findings.forEach((f, i) => {
    const w = `${where}.findings[${i}]`;
    if (!isObj(f)) return errors.push(`${w}: must be an object`);
    if (!SEVERITIES.includes(f.severity)) errors.push(`${w}.severity: one of ${SEVERITIES.join(', ')}`);
    if (typeof f.issue !== 'string' || !f.issue.trim()) errors.push(`${w}.issue: required string`);
    if (typeof f.evidence !== 'string' || !f.evidence.trim()) errors.push(`${w}.evidence: required string`);
    if (f.line !== undefined && !(Number.isInteger(f.line) && f.line >= 1)) errors.push(`${w}.line: positive integer`);
  });
  const blocking = v.findings.some((f) => isObj(f) && BLOCKING.includes(f.severity));
  if (v.verdict === 'approve' && blocking) errors.push(`${where}: "approve" with a blocker or major finding; the verdict must be "changes"`);
  if (v.verdict === 'changes' && !blocking) errors.push(`${where}: "changes" needs at least one blocker or major finding`);
  return errors;
}

/** Give findings their ids, T<n>.R<round>.F<i>. */
export const numberFindings = (verdict, taskId, round) => ({
  ...verdict,
  findings: verdict.findings.map((f, i) => ({ ...f, id: `${taskId}.R${round}.F${i + 1}` })),
});

/** Check a developer's response to the blocking findings of the last review. */
export function checkResponse(r, openFindings) {
  const errors = [];
  if (!isObj(r) || !Array.isArray(r.responses)) return ['response: an object with a "responses" array'];
  const answered = new Set();
  r.responses.forEach((x, i) => {
    const w = `responses[${i}]`;
    if (!isObj(x)) return errors.push(`${w}: must be an object`);
    if (!openFindings.includes(x.finding)) errors.push(`${w}.finding: "${x.finding}" is not an open finding (${openFindings.join(', ') || 'none'})`);
    answered.add(x.finding);
    if (!['fixed', 'disputed'].includes(x.action)) errors.push(`${w}.action: "fixed" or "disputed"`);
    if (typeof x.note !== 'string' || !x.note.trim()) errors.push(`${w}.note: required string`);
    if (x.action === 'disputed' && !(typeof x.evidence === 'string' && x.evidence.trim())) errors.push(`${w}.evidence: required when disputing`);
  });
  const missing = openFindings.filter((f) => !answered.has(f));
  if (missing.length) errors.push(`response: no answer for ${missing.join(', ')}`);
  return errors;
}

/** An intervention may override only findings that a review of the same task raised. */
export function checkOverrides(events, taskId, overrides) {
  const known = events.filter((e) => e.task === taskId && e.type === 'review').flatMap((e) => e.verdict?.findings?.map((f) => f.id) ?? []);
  const bad = overrides.filter((f) => !known.includes(f));
  return bad.length ? [`overrides: ${bad.join(', ')} ${bad.length > 1 ? 'are not findings' : 'is not a finding'} of ${taskId}'s reviews (${known.join(', ') || 'none yet'})`] : [];
}

// ---------------------------------------------------------------- state

const freshTask = (task) => ({
  id: task.id,
  status: 'pending',
  rounds: 0,
  grantedRounds: 0,
  attempts: { red: 0, green: 0 },
  digest: taskDigest(task),
  base: null,
  redTree: null,
  greenTree: null,
  lastReview: null,
  openFindings: [],
  responded: false,
  escalation: null,
  assignees: null,
  worktree: null,
  interventions: [],
  startedAt: null,
  updatedAt: null,
});

/**
 * Replay the events against the plan. Returns { tasks: Map<id, state>, checks, problems }, where `problems` are
 * events the rules do not allow (a log written by hand, or by a runner with a bug).
 */
export function reduce(plan, events) {
  const { maxReviewRounds } = limits(plan);
  const defs = new Map(plan.tasks.map((t) => [t.id, t]));
  const tasks = new Map(plan.tasks.map((t) => [t.id, freshTask(t)]));
  const checks = new Map();
  const problems = [];
  const removed = [];
  const released = [];
  let abandoned = null;
  let lastTaskEventSeq = 0;

  for (const e of events) {
    if (e.type === 'abandon') {
      abandoned = abandoned ?? { seq: e.seq, by: e.by };
      continue;
    }
    if (e.type === 'release') {
      released.push({ seq: e.seq, by: e.by });
      continue;
    }
    if (e.type === 'repair') {
      // A head that recorded this seq or a later one means the repair papered over removed events.
      let old = null;
      try { old = JSON.parse(e.previousHead ?? 'null'); } catch { /* unreadable: unknown */ }
      if (old && Number.isInteger(old.seq) && old.seq >= e.seq) {
        removed.push({ seq: e.seq, by: e.by, headSeq: old.seq });
        problems.push(`#${e.seq} repair by ${e.by}: the old head recorded #${old.seq}, so event(s) #${e.seq}–#${old.seq} were removed before the repair; a person must decide how the run goes on`);
      }
      continue;
    }
    if (e.type === 'check') {
      checks.set(e.name, { ...e, afterTasks: lastTaskEventSeq });
      continue;
    }
    const s = tasks.get(e.task);
    if (!s) {
      problems.push(`#${e.seq} ${e.type}: unknown task "${e.task}"`);
      continue;
    }
    lastTaskEventSeq = e.seq;
    const bad = (why) => problems.push(`#${e.seq} ${e.type} ${e.task}: ${why} (status ${s.status})`);
    s.updatedAt = e.at;
    // A replan that changed a task which had not finished starts it again.
    if (e.taskDigest && e.taskDigest !== s.digest && s.status !== 'done') Object.assign(s, freshTask(defs.get(s.id)));
    const allowed = maxReviewRounds + s.grantedRounds;
    switch (e.type) {
      case 'start':
        if (s.status !== 'pending') { bad('a task starts only from pending'); break; }
        Object.assign(s, { status: 'started', base: e.tree, attempts: { red: 0, green: 0 }, startedAt: s.startedAt ?? e.at });
        if (e.assignees) s.assignees = e.assignees;
        if (e.worktree) s.worktree = e.worktree;
        break;
      case 'red':
        if (!['started', 'rework'].includes(s.status)) { bad('red runs after start, or in rework'); break; }
        if (e.proven) Object.assign(s, { status: 'red', redTree: e.tree, attempts: { ...s.attempts, red: 0 } });
        else s.attempts.red++;
        break;
      case 'green':
        if (!['started', 'red', 'green', 'rework'].includes(s.status)) { bad('green runs after red, start (change tasks) or rework'); break; }
        if (s.status === 'started' && (defs.get(s.id).kind ?? 'code') === 'code') { bad('a code task needs red first'); break; }
        if (e.response) s.responded = true;
        if (e.proven) Object.assign(s, { status: 'green', greenTree: e.tree, attempts: { ...s.attempts, green: 0 } });
        else s.attempts.green++;
        break;
      case 'review': {
        if (s.status !== 'green') { bad('a review needs green first'); break; }
        if (e.tree !== s.greenTree) { bad('the reviewed tree is not the tree that was proven green'); break; }
        s.rounds++;
        s.lastReview = e.verdict;
        s.openFindings = e.verdict.findings.filter((f) => BLOCKING.includes(f.severity)).map((f) => f.id);
        s.responded = false;
        if (e.verdict.verdict === 'approve') s.status = 'done';
        else if (s.rounds < allowed) Object.assign(s, { status: 'rework', attempts: { red: 0, green: 0 } });
        else s.status = 'rework-exhausted'; // must be followed by an escalate event
        break;
      }
      case 'escalate':
        if (['done', 'skipped', 'escalated'].includes(s.status)) { bad('nothing to escalate'); break; }
        Object.assign(s, { status: 'escalated', escalation: { reason: e.reason, summary: e.summary, question: e.question, at: e.at } });
        break;
      case 'intervene': {
        if (s.status !== 'escalated') { bad('a person intervenes on an escalated task'); break; }
        s.interventions.push(e.intervention);
        const { action, grantRounds = 0 } = e.intervention;
        s.grantedRounds += grantRounds;
        s.escalation = null;
        s.attempts = { red: 0, green: 0 };
        // A finding the person overrode needs no answer from the owner.
        const overrides = e.intervention.overrides ?? [];
        s.openFindings = s.openFindings.filter((f) => !overrides.includes(f));
        // Back to work: rework once there is something to rework, else to the first step again.
        const resume = s.redTree || ((defs.get(s.id).kind ?? 'code') !== 'code' && s.greenTree) ? 'rework' : 'started';
        if (action === 'accept-owner') s.status = 'done';
        else if (action === 'side-with-reviewer' || action === 'guidance') s.status = resume;
        else if (action === 'reassign') {
          s.assignees = { ...s.assignees, ...e.intervention.reassign };
          s.status = resume;
        } else if (action === 'split' || action === 'skip') s.status = 'skipped';
        else if (action === 'retry') s.status = 'pending';
        if (s.status === 'rework' && s.rounds >= maxReviewRounds + s.grantedRounds) {
          bad('no review rounds left: grant at least one (grantRounds)');
        }
        break;
      }
      case 'child':
        if (s.status !== 'started' || (defs.get(s.id).kind ?? 'code') !== 'plan') { bad('only a started plan task settles from its child plan'); break; }
        if (e.run === 'done') s.status = 'done';
        break;
      default:
        bad(`unknown event type "${e.type}"`);
    }
  }
  for (const s of tasks.values()) {
    if (s.status === 'rework-exhausted') {
      problems.push(`${s.id}: review rounds used up but not escalated`);
      s.status = 'escalated';
    }
  }
  // A plan that a person abandoned stays abandoned: a plan file that says otherwise was edited back.
  if (abandoned && plan.status !== 'abandoned') {
    problems.push(`#${abandoned.seq}: ${abandoned.by} abandoned this plan, but its file now says "${plan.status}"; an abandoned plan never runs again (replan under a new id)`);
  }
  return { tasks, checks, problems, removed, abandoned, released, lastTaskSeq: lastTaskEventSeq };
}

/** Pending tasks whose dependencies are all done, in plan order. */
export function readyTasks(plan, tasks) {
  return plan.tasks
    .filter((t) => tasks.get(t.id).status === 'pending' && (t.dependsOn ?? []).every((d) => tasks.get(d)?.status === 'done'))
    .map((t) => t.id);
}

/** not-started | in-progress | blocked | checks | done ("checks": every task finished, plan checks not yet passed). */
export function runStatus(plan, { tasks, checks, lastTaskSeq, removed = [], abandoned = null }) {
  if (removed.length || abandoned) return 'blocked';
  const all = [...tasks.values()];
  if (all.every((s) => s.status === 'pending')) return 'not-started';
  if (all.every((s) => ['done', 'skipped'].includes(s.status))) {
    // Each check's latest result must be a pass recorded after the last task event.
    const passed = (plan.checks ?? []).every((c, i) => {
      const r = checks.get(c.name ?? `checks[${i}]`);
      return r?.proven === true && r.seq > lastTaskSeq;
    });
    return passed ? 'done' : 'checks';
  }
  const active = all.some((s) => ['started', 'red', 'green', 'rework'].includes(s.status));
  return !active && readyTasks(plan, tasks).length === 0 ? 'blocked' : 'in-progress';
}
