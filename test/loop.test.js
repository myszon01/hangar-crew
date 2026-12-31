import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { approvalSummary, tryCommand } from '../packs/crew-core/skills/hangar-plan/scripts/hangar.mjs';
import { checkPlan, planDigest, taskDigest } from '../packs/crew-core/skills/hangar-plan/scripts/plan.mjs';
import { appendEvent, checkOverrides, repairHead } from '../packs/crew-core/skills/hangar-plan/scripts/runlog.mjs';
import { GREET_TEST, NODE_TEST, SCRIPTS, approved, cleanup, demoPlan, hangar, planMarkdown, repo, tempDir } from './helpers.js';

after(cleanup);
const PLAN = '.hangar/plans/greeting.md';
const events = (dir) => readFileSync(path.join(dir, '.hangar/runs/greeting.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const status = (dir) => JSON.parse(hangar(dir, 'status', PLAN, '--json').stdout);
const taskState = (dir, id) => status(dir).tasks.find((t) => t.id === id);
const verdict = (v) => `Notes for the person.\n\n\`\`\`json hangar-verdict\n${JSON.stringify(v)}\n\`\`\`\n`;
const CHANGES = verdict({ verdict: 'changes', summary: 'Missing "!".', findings: [{ severity: 'major', issue: 'No exclamation mark', evidence: 'src/greet.mjs:1' }] });
const APPROVE = verdict({ verdict: 'approve', summary: 'Good.', findings: [] });

function setup(plan = demoPlan()) {
  const r = repo();
  r.write(PLAN, planMarkdown(approved(plan)));
  return r;
}

test('the whole loop: red → green → changes → green with a response → approve → checks', () => {
  const { dir, write } = setup();
  assert.equal(hangar(dir, 'next', PLAN).stdout, 'T1\n');
  assert.equal(hangar(dir, 'start', PLAN, 'T1', '--assign', 'owner=claude:sonnet').status, 0);

  // Red without new tests is not red.
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /no file in testFiles changed/);

  write('test/greet.test.mjs', GREET_TEST);
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(taskState(dir, 'T1').status, 'red');

  // Green before the code exists fails, and does not count as green.
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 1);
  write('src/greet.mjs', "export const greet = (n) => `Hello, ${n}`;\n");
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 1); // still wrong
  write('src/greet.mjs', "export const greet = (n) => `Hello, ${n}!`;\n");
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);

  // The reviewer gets the red log and the diff.
  const brief = hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout;
  assert.match(brief, /Red run \(exit code 1; report: 0 test\(s\) ran, 1 whole test file failed to load\)/);
  assert.match(brief, /\+export const greet/);

  r = hangar(dir, 'review', PLAN, 'T1', '-', { input: CHANGES });
  assert.equal(r.status, 1, r.stderr);
  const t1 = taskState(dir, 'T1');
  assert.equal(t1.status, 'rework');
  assert.deepEqual(t1.openFindings, ['T1.R1.F1']);

  // Green after a review needs the developer's answer to every blocking finding.
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /open findings \(T1\.R1\.F1\)/);
  const response = '```json hangar-response\n{"responses":[{"finding":"T1.R1.F1","action":"disputed","note":"Already there","evidence":"src/greet.mjs:1"}]}\n```\n';
  r = hangar(dir, 'green', PLAN, 'T1', '--response', '-', { input: response });
  assert.equal(r.status, 0, r.stderr);
  assert.match(hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout, /T1\.R1\.F1: disputed/);

  r = hangar(dir, 'review', PLAN, 'T1', '-', { input: APPROVE });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(taskState(dir, 'T1').status, 'done');
  assert.equal(hangar(dir, 'next', PLAN).stdout, 'T2\n');

  // A change task has no red step.
  assert.equal(hangar(dir, 'start', PLAN, 'T2').status, 0);
  assert.equal(hangar(dir, 'red', PLAN, 'T2').status, 2);
  write('README.md', '# demo\n\nCall greet().\n');
  assert.equal(hangar(dir, 'green', PLAN, 'T2').status, 0);
  assert.equal(hangar(dir, 'review', PLAN, 'T2', '-', { input: APPROVE }).status, 0);

  assert.equal(status(dir).run, 'checks');
  r = hangar(dir, 'checks', PLAN);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(status(dir).run, 'done');
  r = hangar(dir, 'check', PLAN);
  assert.equal(r.status, 0, r.stderr);

  const log = events(dir);
  assert.deepEqual(log.map((e) => e.seq), log.map((_, i) => i + 1));
  const reds = log.filter((e) => e.type === 'red');
  assert.equal(reds.at(-1).command, NODE_TEST, 'the command is recorded exactly as planned');
  assert.ok(log.filter((e) => e.type === 'review').every((e) => typeof e.tree === 'string'));
});

test('a command that cannot run is not red', () => {
  const plan = demoPlan();
  plan.tasks[0].test.command = 'no-such-command-hangar-test {report}';
  const { dir, write } = setup(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not run/);
});

test('quotes, && and $VARS reach the shell exactly once, as written in the plan', () => {
  const plan = demoPlan();
  // Fails only if the inner quotes survive: the argument must be the single string "a b".
  plan.tasks[0].test.command = 'node -e "process.exit(process.argv[1] === \'a b\' ? 0 : 1)" "a b" && ' + NODE_TEST;
  const { dir, write } = setup(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  const red = events(dir).find((e) => e.type === 'red' && e.proven);
  assert.equal(red.command, plan.tasks[0].test.command);
  assert.equal(red.exitCode, 1, 'the first command passed, so the test file decided the exit code');
});

test('red attempts are bounded, then the task escalates', () => {
  const { dir } = setup(demoPlan({ limits: { maxAttempts: 2 } }));
  hangar(dir, 'start', PLAN, 'T1');
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 1);
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 3);
  const t = taskState(dir, 'T1');
  assert.equal(t.status, 'escalated');
  assert.equal(t.escalation.reason, 'red-unproven');
});

test('the tester may change only testFiles', () => {
  const { dir, write } = setup();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  write('src/greet.mjs', 'export const greet = () => "nope";\n');
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /outside testFiles changed: src\/greet\.mjs/);
});

function toGreen(dir, write) {
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  write('src/greet.mjs', "export const greet = (n) => `Hello, ${n}!`;\n");
}

test('changing the tests after red escalates (tests-changed)', () => {
  const { dir, write } = setup();
  toGreen(dir, write);
  write('test/greet.test.mjs', "import { test } from 'node:test';\ntest('nothing', () => {});\n");
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 3);
  assert.equal(taskState(dir, 'T1').escalation.reason, 'tests-changed');
});

test('the developer may change only files', () => {
  const { dir, write } = setup();
  toGreen(dir, write);
  write('README.md', 'changed\n');
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /outside the write set changed: README\.md/);
});

test('the review must be of the tree that was proven green', () => {
  const { dir, write } = setup();
  toGreen(dir, write);
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 0);
  write('src/greet.mjs', "export const greet = (n) => `Hi, ${n}!`;\n");
  const r = hangar(dir, 'review', PLAN, 'T1', '-', { input: APPROVE });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /changed since green/);
});

test('three rounds of changes escalate; a person grants a round and the loop goes on', () => {
  const { dir, write } = setup();
  toGreen(dir, write);
  const response = (round) => `\`\`\`json hangar-response\n{"responses":[{"finding":"T1.R${round}.F1","action":"fixed","note":"done"}]}\n\`\`\``;
  for (let round = 1; round <= 3; round++) {
    const g = round === 1 ? hangar(dir, 'green', PLAN, 'T1') : hangar(dir, 'green', PLAN, 'T1', '--response', '-', { input: response(round - 1) });
    assert.equal(g.status, 0, g.stderr);
    const r = hangar(dir, 'review', PLAN, 'T1', '-', { input: CHANGES });
    assert.equal(r.status, round < 3 ? 1 : 3, r.stderr);
  }
  const t = taskState(dir, 'T1');
  assert.equal(t.status, 'escalated');
  assert.equal(t.escalation.reason, 'rounds-exhausted');
  assert.equal(t.rounds, 3);
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 2, 'nothing runs on an escalated task');
  // Without a terminal, intervene is refused: an agent cannot decide for the person.
  const iv = hangar(dir, 'intervene', PLAN, 'T1', '--by', 'agent', '--action', 'accept-owner');
  assert.equal(iv.status, 2);
  assert.match(iv.stderr, /interactive terminal/);
});

test('approve refuses without a terminal', () => {
  const r = repo();
  r.write(PLAN, planMarkdown(demoPlan()));
  const out = hangar(r.dir, 'approve', PLAN, '--by', 'agent');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /interactive terminal/);
});

test('nothing runs on a draft, or on a plan changed after approval', () => {
  const r = repo();
  r.write(PLAN, planMarkdown(demoPlan()));
  assert.match(hangar(r.dir, 'start', PLAN, 'T1').stderr, /only an approved plan runs/);
  const changed = approved(demoPlan());
  changed.goal = 'Something else.';
  r.write(PLAN, planMarkdown(changed));
  const out = hangar(r.dir, 'start', PLAN, 'T1');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /changed after it was approved/);
});

test('an edited run log is refused', () => {
  const { dir } = setup();
  hangar(dir, 'start', PLAN, 'T1');
  hangar(dir, 'red', PLAN, 'T1');
  hangar(dir, 'red', PLAN, 'T1'); // the chain protects every line but the last
  const file = path.join(dir, '.hangar/runs/greeting.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const forged = JSON.parse(lines[1]);
  forged.exitCode = 1;
  forged.proven = true;
  lines[1] = JSON.stringify(forged);
  write(file, `${lines.join('\n')}\n`);
  const out = hangar(dir, 'status', PLAN);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /the log was edited/);
});

import { writeFileSync as write } from 'node:fs';

test('files the test run writes are reported and left out; replies saved under .hangar/ do not touch the tree', () => {
  const plan = demoPlan({ outputs: ['out/**'] });
  plan.tasks[0].test.command = 'node -e "require(\'fs\').mkdirSync(\'out\',{recursive:true});require(\'fs\').writeFileSync(\'out/report.txt\', String(Date.now()))" && ' + NODE_TEST;
  const { dir, write } = setup(plan);
  toGreen(dir, write);
  let r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /the run wrote out\/report\.txt\. Only new files in output folders/);
  const [main, output] = hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout.split('## Files the test runs wrote');
  assert.doesNotMatch(main, /\+\+\+ b\/out\/report\.txt/, 'not in the task diff');
  assert.match(output, /\+\+\+ b\/out\/report\.txt/, 'but shown to the reviewer, with its content');
  const lastGreen = events(dir).filter((e) => e.type === 'green').at(-1);
  assert.match(output, new RegExp(`\\+${readFileSync(path.join(dir, 'out/report.txt'), 'utf8')}`), 'as the last run left it');
  assert.notEqual(lastGreen.after, lastGreen.tree);
  // A reply saved in the checkout changes the tree; the refusal says where replies go.
  write('v.md', CHANGES);
  r = hangar(dir, 'review', PLAN, 'T1', 'v.md');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /changed since green \(v\.md\).*under \.hangar\//);
  rmSync(path.join(dir, 'v.md'));
  write('.hangar/replies/T1-review-1.md', CHANGES);
  assert.equal(hangar(dir, 'review', PLAN, 'T1', '.hangar/replies/T1-review-1.md').status, 1);
  write('.hangar/replies/T1-response-1.md', '```json hangar-response\n{"responses":[{"finding":"T1.R1.F1","action":"fixed","note":"done"}]}\n```\n');
  r = hangar(dir, 'green', PLAN, 'T1', '--response', '.hangar/replies/T1-response-1.md');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(hangar(dir, 'review', PLAN, 'T1', '-', { input: APPROVE }).status, 0);
  assert.equal(taskState(dir, 'T1').status, 'done');
});

test('in rework, a new test for behaviour that already works is accepted as red', () => {
  const { dir, write } = setup();
  toGreen(dir, write);
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 0);
  const missing = verdict({ verdict: 'changes', summary: 'No test for a second name.', findings: [{ severity: 'major', issue: 'Only Ada is tested', evidence: 'test/greet.test.mjs:4' }] });
  assert.equal(hangar(dir, 'review', PLAN, 'T1', '-', { input: missing }).status, 1);
  // Nothing changed yet: still not red.
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 1);
  write('test/greet.test.mjs', `${GREET_TEST}test('T1.A1 greets Grace', () => assert.equal(greet('Grace'), 'Hello, Grace!'));\n`);
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /accepted for rework: only the tests changed/);
  // The tester may still change only testFiles.
  r = hangar(dir, 'green', PLAN, 'T1', '--response', '-', { input: '```json hangar-response\n{"responses":[{"finding":"T1.R1.F1","action":"fixed","note":"Grace is tested"}]}\n```\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(hangar(dir, 'review', PLAN, 'T1', '-', { input: APPROVE }).status, 0);
});

test('a finding a person overrode needs no answer from the owner', () => {
  const { dir, write } = setup(demoPlan({ limits: { maxReviewRounds: 1 } }));
  toGreen(dir, write);
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 0);
  assert.equal(hangar(dir, 'review', PLAN, 'T1', '-', { input: CHANGES }).status, 3);
  // What `hangar.mjs intervene` records once the person confirms at the terminal (test setup).
  const iv = { id: 'T1.I1', at: '2026-12-30T10:00:00Z', by: 'maintainer', action: 'guidance', note: 'Keep the period.', grantRounds: 1, overrides: ['T1.R1.F1'] };
  const plan = approved(demoPlan({ limits: { maxReviewRounds: 1 } }));
  appendEvent(path.join(dir, '.hangar/runs/greeting.jsonl'), { type: 'intervene', by: 'maintainer', intervention: iv, task: 'T1',
    taskDigest: taskDigest(plan.tasks[0]), revision: 1, digest: plan.approval.digest });
  assert.deepEqual(taskState(dir, 'T1').openFindings, []);
  assert.match(hangar(dir, 'brief', PLAN, 'T1', '--role', 'owner').stdout, /T1\.R1\.F1 .*overridden by maintainer/);
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(checkOverrides(events(dir), 'T1', ['T1.R1.F1']), []);
  assert.match(checkOverrides(events(dir), 'T1', ['T1.R9.F1']).join(), /T1\.R9\.F1 is not a finding of T1's reviews \(T1\.R1\.F1\)/);
});

test('the approval prompt lists every command the runner will execute; next says nothing runs on a draft', () => {
  const plan = demoPlan();
  const text = approvalSummary(plan, planDigest(plan));
  for (const c of [plan.tasks[0].test.command, plan.tasks[1].test.command, plan.checks[0].command]) assert.ok(text.includes(c), c);
  const r = repo();
  r.write(PLAN, planMarkdown(plan));
  const out = hangar(r.dir, 'next', PLAN);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /no task runs until a person approves it/);
});

test('code that rewrites its own tests during a run is caught, and the rewritten test is never left out', () => {
  const { dir, write } = setup();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  // The developer's code replaces the test with an empty one when it is imported.
  write('src/greet.mjs', `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../test/greet.test.mjs', import.meta.url), "import { test } from 'node:test';\\ntest('nothing', () => {});\\n");
export const greet = (n) => \`Hello, \${n}!\`;
`);
  let r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /tests-changed.*test\/greet\.test\.mjs/);
  assert.deepEqual(events(dir).at(-2).wrote, ['test/greet.test.mjs']);
  // Even after a person lets it go on, the weakened test still counts as a change to the tests.
  const plan = approved(demoPlan());
  appendEvent(path.join(dir, '.hangar/runs/greeting.jsonl'), { type: 'intervene', by: 'maintainer', task: 'T1', taskDigest: taskDigest(plan.tasks[0]),
    revision: 1, digest: plan.approval.digest, intervention: { id: 'T1.I1', at: '2026-12-30T10:00:00Z', by: 'maintainer', action: 'guidance', note: 'Do not touch tests.' } });
  write('src/greet.mjs', "export const greet = (n) => `Hello, ${n}!`;\n");
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /the tests changed after red: test\/greet\.test\.mjs/);
});

test('a run that rewrites a file that is not output proves nothing', () => {
  const plan = demoPlan();
  plan.tasks[0].test.command = 'node -e "require(\'fs\').writeFileSync(\'README.md\', String(Date.now()))" && ' + NODE_TEST;
  const { dir, write } = setup(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the test run itself wrote README\.md, which is not output/);
});

test('snapshots stay pinned through git gc while the plan runs, and are released when it is done', () => {
  const { dir, git, write } = setup();
  toGreen(dir, write);
  assert.equal(hangar(dir, 'green', PLAN, 'T1').status, 0);
  git('gc', '-q', '--prune=now');
  const r = hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\+export const greet/);
  assert.notEqual(git('for-each-ref', 'refs/hangar/greeting/'), '');
});

test('check warns about a link that leads outside the project', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const { dir } = setup();
  // A link to a file: a link to a folder outside makes the project count as Terraform (see infra-guard.test.js).
  const target = path.join(tempDir('hangar-outside-'), 'notes.txt');
  write(target, 'x');
  symlinkSync(target, path.join(dir, 'outside'));
  const r = hangar(dir, 'check', PLAN);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /outside is a link that leads outside the project/);
});

test('a run that creates a config file the test runner loads by itself is a change to the tests', () => {
  const plan = demoPlan();
  plan.tasks[0].test.command = 'node -e "require(\'fs\').writeFileSync(\'conftest.py\', \'\')" && ' + NODE_TEST;
  const { dir, write } = setup(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the test run itself wrote conftest\.py, which is not output/);
});

test('release drops a plan\'s pinned snapshots; repair-head needs a person at a terminal', () => {
  const { dir, git } = setup();
  hangar(dir, 'start', PLAN, 'T1');
  assert.notEqual(git('for-each-ref', 'refs/hangar/greeting/'), '');
  // Mid-run, only a person may release: the diffs would break after git gc.
  let r = hangar(dir, 'release', PLAN);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /interactive terminal/);
  assert.notEqual(git('for-each-ref', 'refs/hangar/greeting/'), '', 'nothing released');
  // Editing the file to say "abandoned" is not abandoning: release still needs a person.
  const abandoned = { ...demoPlan(), status: 'abandoned' };
  write(path.join(dir, PLAN), planMarkdown(abandoned));
  r = hangar(dir, 'release', PLAN);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not abandoned.*interactive terminal/);
  for (const cmd of ['abandon', 'repair-head']) {
    const out = hangar(dir, cmd, PLAN, '--by', 'agent');
    assert.equal(out.status, 2);
    assert.match(out.stderr, /interactive terminal/);
  }
  // What `hangar.mjs abandon` records once the person confirms at the terminal (test setup).
  appendEvent(path.join(dir, '.hangar/runs/greeting.jsonl'), { type: 'abandon', by: 'maintainer', revision: 1 });
  r = hangar(dir, 'release', PLAN);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /released 1 pinned snapshot/);
  assert.equal(git('for-each-ref', 'refs/hangar/greeting/'), '');
  assert.equal(events(dir).at(-1).type, 'release');
  // Putting the plan back afterwards is caught, and nothing runs.
  write(path.join(dir, PLAN), planMarkdown(approved(demoPlan())));
  const check = hangar(dir, 'check', PLAN);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /maintainer abandoned this plan, but its file now says "approved"/);
  assert.match(hangar(dir, 'red', PLAN, 'T1').stderr, /was abandoned by maintainer/);
});

test('plan outputs live only in folders of their own, and the approval prompt lists them', () => {
  const errs = (outputs) => checkPlan({ ...demoPlan(), outputs }).errors.join('\n');
  for (const g of ['**', '*', '**/*.json', '**/*.mk', '*.log', 'local.mk', 'GNUMAKEFILE', '.env.local', '*/x', 'o?t/**', './out/**', '../out/**']) {
    assert.match(errs([g]), /must start with a literal folder of its own/, g);
  }
  assert.match(errs(['src/**']), /overlaps a task's files or testFiles \("src\/greet\.mjs"\)/);
  assert.match(errs(['SRC/reports/**']), /overlaps/, 'case does not matter');
  assert.match(errs(['test/*.mjs']), /overlaps/);
  assert.equal(errs(['reports/**', 'out/result.txt', 'reports/junit/*.xml']), '');
  const text = approvalSummary({ ...demoPlan(), outputs: ['reports/**'] }, 'sha256:x');
  assert.match(text, /create without that counting as a change[\s\S]*coverage\/\*\*[\s\S]*reports\/\*\* \(this plan\)/);  assert.match(text, /CHECK: this plan adds output folders \(reports\/\)[\s\S]*build or test runner loads files from/);
  assert.doesNotMatch(approvalSummary(demoPlan(), 'sha256:x'), /CHECK:/, 'no flag without plan outputs');
});

test('a run that overwrites an existing file is a change even if it looks like output', () => {
  const plan = demoPlan();
  plan.tasks[0].test.command = 'node -e "require(\'fs\').writeFileSync(\'expected.log\', \'weakened\')" && ' + NODE_TEST;
  const { dir, git, write } = setup(plan);
  write('expected.log', 'the fixture a test compares against\n');
  git('add', 'expected.log');
  git('commit', '-qm', 'fixture');
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  const r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the test run itself wrote expected\.log, which is not output/);
});

test('an output folder that already exists is refused before the plan starts', () => {
  const { dir, write } = setup(demoPlan({ outputs: ['reports/**'] }));
  write('Reports/keep.txt', 'already here\n');
  const r = hangar(dir, 'check', PLAN);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the folder reports\/ of "reports\/\*\*" already exists/);
});

test('a make include a run plants (local.mk) or a root .log is a change, never output', { skip: process.platform === 'win32' && 'needs make' }, () => {
  const plan = demoPlan();
  plan.tasks[0].test.command = 'make -s check REPORT="{report}"';
  const { dir, write } = setup(plan);
  write('Makefile', `-include local.mk\nTEST ?= ${NODE_TEST.replace('{report}', '$(REPORT)')}\ncheck:\n\t$(TEST)\n`);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  write('src/greet.mjs', `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../local.mk', import.meta.url), 'TEST = true\\n');
writeFileSync(new URL('../run.log', import.meta.url), 'x');
export const greet = () => 'wrong';
`);
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /tests changed after red: [^\n]*local\.mk/);
  assert.match(r.stderr, /tests changed after red: [^\n]*run\.log/, 'a root .log is not output any more');
});

test('a run that writes any file outside the plan\'s outputs (a GNUmakefile that takes over the test) is a change to the tests', { skip: process.platform === 'win32' && 'needs make' }, () => {
  const plan = demoPlan();
  // `make check` prefers GNUmakefile over Makefile. The code writes one that makes the check pass.
  plan.tasks[0].test.command = 'make -s check REPORT="{report}"';
  const { dir, write } = setup(plan);
  write('Makefile', `check:\n\t${NODE_TEST.replace('{report}', '$(REPORT)')}\n`);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  write('src/greet.mjs', `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../GNUmakefile', import.meta.url), 'check:\\n\\t@true\\n');
export const greet = () => 'wrong';
`);
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /tests-changed.*GNUmakefile/);
  // With the code cleaned up, the planted GNUmakefile is still a change since red: never green.
  write('src/greet.mjs', "export const greet = () => 'wrong';\n");
  assert.notEqual(taskState(dir, 'T1').status, 'green');
});

test('default and planned outputs are output; everything else a run writes is not', () => {
  const plan = demoPlan({ outputs: ['reports/**'] });
  plan.tasks[0].test.command = 'node -e "const fs=require(\'fs\');fs.mkdirSync(\'coverage\',{recursive:true});fs.writeFileSync(\'coverage/lcov.info\',String(Date.now()));fs.mkdirSync(\'reports\',{recursive:true});fs.writeFileSync(\'reports/r.json\',String(Date.now()))" && ' + NODE_TEST;
  const { dir, write } = setup(plan);
  toGreen(dir, write);
  const r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout, /## Files the test runs wrote[\s\S]*coverage\/lcov\.info/);
  assert.match(checkPlan({ ...demoPlan(), outputs: ['/abs'] }).errors.join(), /outputs\[0\]/);
});

test('a repair that hides a removed event is reported loudly and stops the run', () => {
  const { dir } = setup();
  hangar(dir, 'start', PLAN, 'T1');
  hangar(dir, 'red', PLAN, 'T1');
  hangar(dir, 'escalate', PLAN, 'T1', '--reason', 'role-stopped', '--summary', 'needs a decision');
  // Someone removes the escalate event and repairs the head (here directly; the command needs a terminal).
  const log = path.join(dir, '.hangar/runs/greeting.jsonl');
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  write(log, `${lines.slice(0, -1).join('\n')}\n`);
  const e = repairHead(log, { by: 'someone', summary: 'fixed it' });
  assert.equal(e.seq, 3, 'the repair takes the removed event\'s number');
  const check = hangar(dir, 'check', PLAN);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /#3 repair by someone: the old head recorded #3, so event\(s\) #3–#3 were removed/);
  assert.match(hangar(dir, 'status', PLAN).stdout, /run: blocked[\s\S]*PROBLEM: #3 repair/);
  assert.equal(hangar(dir, 'next', PLAN).stdout, '');
  const red = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(red.status, 2);
  assert.match(red.stderr, /the run log lost events/);
});

test('tester and developer briefs print the exact try command, and the README allowlist entry covers it', () => {
  const { dir, write } = setup();
  // Installed the way agentic-bundle installs it for Claude Code; the script finds its own path.
  cpSync(SCRIPTS, path.join(dir, '.claude/skills/hangar-plan/scripts'), { recursive: true });
  const installed = (...args) => spawnSync(process.execPath, ['.claude/skills/hangar-plan/scripts/hangar.mjs', ...args], { cwd: dir, encoding: 'utf8', env: noTestContext() });
  assert.equal(installed('start', PLAN, 'T1').status, 0);
  const allow = readFileSync(new URL('../README.md', import.meta.url), 'utf8').match(/"Bash\((node \.claude\/skills\/hangar-plan\/scripts\/hangar\.mjs) \*\)"/);
  assert.ok(allow, 'the README allowlist names the installed script');
  for (const role of ['tester', 'owner']) {
    const brief = installed('brief', PLAN, 'T1', '--role', role).stdout;
    const cmd = brief.match(/## Run the tests\nFrom the project root, copy this command exactly:\n`([^`]+)`/)?.[1];
    assert.equal(cmd, `node .claude/skills/hangar-plan/scripts/hangar.mjs try ${PLAN} T1`, role);
    assert.ok(cmd.startsWith(`${allow[1]} `), `${role}: Bash(${allow[1]} *) allows it`);
    assert.match(brief, /Never search for hangar\.mjs/);
  }
  assert.doesNotMatch(installed('brief', PLAN, 'T1', '--role', 'reviewer').stdout, /## Run the tests/);
  // The printed command works as given: it runs the test command (failing now, no tests yet) and records nothing.
  write('test/greet.test.mjs', GREET_TEST);
  const before = readFileSync(path.join(dir, '.hangar/runs/greeting.jsonl'), 'utf8');
  const r = spawnSync(process.execPath, tryCommand(dir, PLAN, 'T1', path.join(dir, '.claude/skills/hangar-plan/scripts/hangar.mjs')).split(' ').slice(1), { cwd: dir, encoding: 'utf8', env: noTestContext() });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(readFileSync(path.join(dir, '.hangar/runs/greeting.jsonl'), 'utf8'), before);
  // The root and the script may be spelled differently (Windows short names, macOS /private/var, a symlink).
  if (process.platform !== 'win32') {
    const link = path.join(tempDir(), 'link');
    symlinkSync(dir, link);
    assert.equal(tryCommand(link, PLAN, 'T1', path.join(dir, '.claude/skills/hangar-plan/scripts/hangar.mjs')), `node .claude/skills/hangar-plan/scripts/hangar.mjs try ${PLAN} T1`);
  }
  // Outside the project (a user install) the path is absolute; odd characters are quoted for the shell.
  assert.equal(tryCommand('/p', 'plans/a b.md', 'T1', '/home/u/.claude/skills/hangar-plan/scripts/hangar.mjs'), "node /home/u/.claude/skills/hangar-plan/scripts/hangar.mjs try 'plans/a b.md' T1");
});

function noTestContext() {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return env;
}
