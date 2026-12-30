import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { taskDigest } from '../packs/crew-core/skills/hangar-plan/scripts/plan.mjs';
import { appendEvent, checkResponse, headPath, readEvents, readyTasks, reduce, repairHead, runStatus, takeOver } from '../packs/crew-core/skills/hangar-plan/scripts/runlog.mjs';
import { SCRIPTS, demoPlan } from './helpers.js';

const plan = demoPlan();
const d1 = taskDigest(plan.tasks[0]);
let seq = 0;
const ev = (type, extra = {}) => ({ v: 1, seq: ++seq, at: '2026-12-30T10:00:00Z', type, task: 'T1', taskDigest: d1, ...extra });
const changes = (round) => ev('review', { round, tree: 'g', verdict: { verdict: 'changes', summary: 's', findings: [{ id: `T1.R${round}.F1`, severity: 'major', issue: 'i', evidence: 'e' }] } });
const toRework = () => [ev('start', { tree: 'b' }), ev('red', { proven: true, tree: 'r' }), ev('green', { proven: true, tree: 'g' }), changes(1)];
const state = (events) => reduce(plan, events).tasks.get('T1');

test('rounds are never reset; a person can grant more', () => {
  const events = [...toRework(), ev('green', { proven: true, tree: 'g', response: {} }), changes(2),
    ev('green', { proven: true, tree: 'g', response: {} }), changes(3), ev('escalate', { reason: 'rounds-exhausted' })];
  let s = state(events);
  assert.equal(s.status, 'escalated');
  assert.equal(s.rounds, 3);
  const iv = (action, extra = {}) => ev('intervene', { intervention: { id: 'T1.I1', by: 'p', action, ...extra } });
  const r = reduce(plan, [...events, iv('side-with-reviewer')]);
  assert.match(r.problems.join(), /no review rounds left/);
  s = state([...events, iv('guidance', { grantRounds: 1, note: 'Use the locale' })]);
  assert.equal(s.status, 'rework');
  assert.equal(s.rounds, 3, 'kept');
  assert.equal(s.grantedRounds, 1);
  assert.equal(state([...events, iv('accept-owner', { overrides: ['T1.R3.F1'] })]).status, 'done');
  assert.equal(state([...events, iv('skip')]).status, 'skipped');
  assert.equal(state([...events, iv('retry', { grantRounds: 1 })]).status, 'pending');
  assert.equal(state([...events, iv('reassign', { grantRounds: 1, reassign: { owner: { agent: 'codex' } } })]).assignees.owner.agent, 'codex');
});

test('an intervention on a code task with no proven red sends it back to the tester', () => {
  const s = state([ev('start', { tree: 'b' }), ev('red', { proven: false }), ev('escalate', { reason: 'red-unproven' }),
    ev('intervene', { intervention: { id: 'T1.I1', by: 'p', action: 'guidance', note: 'Test the public API' } })]);
  assert.equal(s.status, 'started');
  assert.equal(s.attempts.red, 0);
});

test('rounds used up without an escalate event is a problem', () => {
  const events = [...toRework(), ev('green', { proven: true, tree: 'g' }), changes(2), ev('green', { proven: true, tree: 'g' }), changes(3)];
  const r = reduce(plan, events);
  assert.match(r.problems.join(), /not escalated/);
  assert.equal(r.tasks.get('T1').status, 'escalated');
});

test('events out of order are problems, not state changes', () => {
  let r = reduce(plan, [ev('green', { proven: true, tree: 'g' })]);
  assert.match(r.problems[0], /green runs after/);
  r = reduce(plan, [ev('start', { tree: 'b' }), ev('green', { proven: true, tree: 'g' })]);
  assert.match(r.problems[0], /a code task needs red first/);
  r = reduce(plan, [ev('start', { tree: 'b' }), ev('red', { proven: true, tree: 'r' }), ev('green', { proven: true, tree: 'g' }), ev('review', { round: 1, tree: 'other', verdict: { verdict: 'approve', findings: [] } })]);
  assert.match(r.problems[0], /not the tree that was proven green/);
});

test('a replan that changes an unfinished task starts it again', () => {
  const s = state([...toRework(), ev('green', { proven: false, taskDigest: 'sha256:changed' })]);
  assert.equal(s.status, 'pending');
});

test('ready tasks and run status', () => {
  const done = [ev('start', { tree: 'b' }), ev('red', { proven: true, tree: 'r' }), ev('green', { proven: true, tree: 'g' }),
    ev('review', { round: 1, tree: 'g', verdict: { verdict: 'approve', summary: 's', findings: [] } })];
  let r = reduce(plan, done);
  assert.deepEqual(readyTasks(plan, r.tasks), ['T2']);
  assert.equal(runStatus(plan, r), 'in-progress');
  const t2 = (type, extra) => ({ ...ev(type, extra), task: 'T2', taskDigest: taskDigest(plan.tasks[1]) });
  r = reduce(plan, [...done, t2('start', { tree: 'g' }), t2('green', { proven: true, tree: 'h' }), t2('review', { round: 1, tree: 'h', verdict: { verdict: 'approve', summary: 's', findings: [] } })]);
  assert.equal(runStatus(plan, r), 'checks');
  const all = [...done, t2('start', { tree: 'g' }), t2('green', { proven: true, tree: 'h' }), t2('review', { round: 1, tree: 'h', verdict: { verdict: 'approve', summary: 's', findings: [] } })];
  assert.equal(runStatus(plan, reduce(plan, [...all, { ...ev('check', { name: 'all', proven: false }), task: undefined }])), 'checks');
  assert.equal(runStatus(plan, reduce(plan, [...all, { ...ev('check', { name: 'all', proven: true }), task: undefined }])), 'done');
});

test('responses answer every open finding; disputes need evidence', () => {
  assert.deepEqual(checkResponse({ responses: [{ finding: 'T1.R1.F1', action: 'fixed', note: 'n' }] }, ['T1.R1.F1']), []);
  assert.match(checkResponse({ responses: [] }, ['T1.R1.F1']).join(), /no answer for T1\.R1\.F1/);
  assert.match(checkResponse({ responses: [{ finding: 'T1.R1.F1', action: 'disputed', note: 'n' }] }, ['T1.R1.F1']).join(), /evidence: required/);
  assert.match(checkResponse({ responses: [{ finding: 'X', action: 'fixed', note: 'n' }] }, ['T1.R1.F1']).join(), /not an open finding/);
});

test('the run log: parallel appends keep the chain, an unfinished line is dropped, CRLF is fine, a removed last line is found', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-log-'));
  try {
    const log = path.join(dir, 'runs', 'p.jsonl');
    const script = `import { appendEvent } from ${JSON.stringify(pathToFileURL(path.join(SCRIPTS, 'runlog.mjs')).href)};
for (let i = 0; i < 25; i++) appendEvent(${JSON.stringify(log)}, { type: 'check', name: 'n' + process.pid + '-' + i });`;
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const runs = Array.from({ length: 4 }, () => new Promise((res) => {
      spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'inherit' }).on('close', res);
    }));
    assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0]);
    assert.equal(readEvents(log).length, 100);

    appendFileSync(log, '{"v":1,"seq":101,"type":"che'); // a runner killed mid-write
    assert.equal(readEvents(log).length, 100);
    assert.equal(readEvents(log).partial, true);
    assert.equal(appendEvent(log, { type: 'check', name: 'after' }).seq, 101);
    assert.equal(readEvents(log).partial, false);

    writeFileSync(log, readFileSync(log, 'utf8').replace(/\n/g, '\r\n')); // core.autocrlf on checkout
    assert.equal(readEvents(log).length, 101);

    const lines = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
    writeFileSync(log, `${lines.slice(0, -1).join('\n')}\n`);
    assert.throws(() => readEvents(log), /ends at #100 .* events were removed/);
    writeFileSync(log, `${[...lines.slice(0, -1), lines.at(-1).replace('after', 'edited')].join('\n')}\n`);
    assert.throws(() => readEvents(log), /does not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock left by a runner that is gone is taken over; a live holder is not robbed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-lock-'));
  try {
    const log = path.join(dir, 'p.jsonl');
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    writeFileSync(`${log}.lock`, `${dead} ${hostname()} some-nonce`);
    assert.equal(appendEvent(log, { type: 'check', name: 'n' }).seq, 1);
    // Another host's lock is never judged by its pid, only by its age.
    writeFileSync(`${log}.lock`, `${dead} some-other-host some-nonce`);
    utimesSync(`${log}.lock`, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
    assert.equal(appendEvent(log, { type: 'check', name: 'n' }).seq, 2);
    assert.equal(existsSync(`${log}.lock`), false, 'released');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repairHead rewrites a lost head from an intact chain and records who did it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-repair-'));
  try {
    const log = path.join(dir, 'p.jsonl');
    appendEvent(log, { type: 'check', name: 'a' });
    appendEvent(log, { type: 'check', name: 'b' });
    rmSync(headPath(log));
    assert.throws(() => readEvents(log), /does not match/);
    const e = repairHead(log, { by: 'founder', summary: 'head lost in a copy' });
    assert.equal(e.type, 'repair');
    assert.equal(e.previousHead, null);
    const events = readEvents(log);
    assert.equal(events.length, 3);
    assert.deepEqual(reduce(plan, events).problems, []);
    // A broken chain is not repaired.
    writeFileSync(log, readFileSync(log, 'utf8').replace('"name":"a"', '"name":"x"'));
    assert.throws(() => repairHead(log, { by: 'founder', summary: 's' }), /the log was edited/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock takeover that finds a fresh lock puts it back and never deletes it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-takeover-'));
  try {
    const lock = path.join(dir, 'p.jsonl.lock');
    writeFileSync(lock, '1 host live-nonce');
    // The waiter judged an older lock stale; meanwhile this live one replaced it.
    assert.equal(takeOver(lock, '2 host stale-nonce'), false);
    assert.equal(readFileSync(lock, 'utf8'), '1 host live-nonce', 'put back');
    assert.deepEqual(readdirSync(dir), ['p.jsonl.lock']);
    assert.equal(takeOver(lock, '1 host live-nonce'), true);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(takeOver(lock, 'gone'), false, 'nothing to take over');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
