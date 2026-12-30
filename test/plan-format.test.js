import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkPlan, checkPlanFile, checkVerdict, extractBlock, readyTasks, TASK_STATUS, PLAN_STATUS,
} from '../packs/crew-core/skills/hangar-plan/scripts/check-plan.mjs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const SPEC = read('../docs/plan-format.md');
const fixture = () => extractBlock(read('fixtures/plans/valid.md'), 'hangar-plan').value;
const errorsOf = (mutate) => {
  const plan = fixture();
  mutate(plan);
  return checkPlan(plan).errors;
};
const has = (errors, re) => assert.ok(errors.some((e) => re.test(e)), `expected an error matching ${re}, got:\n${errors.join('\n')}`);

test('the skill ships the same spec as docs/plan-format.md', () => {
  assert.equal(read('../packs/crew-core/skills/hangar-plan/references/plan-format.md'), SPEC,
    'copy docs/plan-format.md to packs/crew-core/skills/hangar-plan/references/plan-format.md');
});

test('the spec names the same statuses as the checker', () => {
  for (const s of [...TASK_STATUS, ...PLAN_STATUS]) assert.match(SPEC, new RegExp(`\\| \`${s}\` \\|`), s);
});

test('the complete example in the spec is a valid plan', () => {
  const example = SPEC.slice(SPEC.indexOf('## 10. Complete example'));
  const inner = /^````markdown\n([\s\S]*?)\n````$/m.exec(example)[1];
  const block = extractBlock(inner, 'hangar-plan');
  assert.equal(block.error, undefined);
  assert.deepEqual(checkPlan(block.value), { errors: [], warnings: [] });
  assert.deepEqual(readyTasks(block.value), ['T1']);
});

test('the verdict example in the spec is valid', () => {
  const block = extractBlock(SPEC, 'hangar-verdict');
  assert.equal(block.error, undefined);
  assert.deepEqual(checkVerdict(block.value), []);
});

test('a valid plan passes, and x- fields are not reported', () => {
  const { errors, warnings } = checkPlanFile(new URL('fixtures/plans/valid.md', import.meta.url));
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('ready tasks: pending with every dependency done', () => {
  assert.deepEqual(readyTasks(fixture()), ['T2', 'T4']);
});

test('exactly one hangar-plan block', () => {
  assert.match(extractBlock('# none\n', 'hangar-plan').error, /no ```json hangar-plan block/);
  const two = '```json hangar-plan\n{}\n```\n\n```json hangar-plan\n{}\n```\n';
  assert.match(extractBlock(two, 'hangar-plan').error, /found 2/);
  assert.match(extractBlock('```json hangar-plan\n{ nope\n```\n', 'hangar-plan').error, /not valid JSON/);
  // A block shown inside a longer fence is an example, not the plan.
  assert.match(extractBlock('````md\n```json hangar-plan\n{}\n```\n````\n', 'hangar-plan').error, /no ```json/);
});

test('an unknown format is refused outright', () => {
  const { errors } = checkPlan({ format: 'hangar-plan/2', tasks: 'whatever' });
  assert.equal(errors.length, 1);
  has(errors, /format: expected "hangar-plan\/1"/);
});

test('unknown fields are warnings, not errors', () => {
  const plan = fixture();
  plan.owner = 'x';
  plan.tasks[1].fils = [];
  const { errors, warnings } = checkPlan(plan);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['plan: unknown field "owner"', 'tasks[1] (T2): unknown field "fils"']);
});

test('required plan fields', () => {
  const errors = errorsOf((p) => {
    delete p.goal;
    p.id = 'Not Kebab';
    p.revision = 0;
    p.status = 'running';
  });
  has(errors, /^goal/);
  has(errors, /^id/);
  has(errors, /^revision/);
  has(errors, /^status/);
});

test('approval must match the current revision, and only without open decisions', () => {
  has(errorsOf((p) => { p.revision = 3; }), /approval.revision 2 does not match revision 3/);
  has(errorsOf((p) => { delete p.approval; }), /needs an approval/);
  has(errorsOf((p) => { p.decisions[0].status = 'open'; }), /not allowed while a decision is open/);
  // A draft may have open decisions and no approval.
  assert.deepEqual(errorsOf((p) => {
    p.status = 'draft';
    delete p.approval;
    p.decisions[0].status = 'open';
    p.tasks.forEach((t) => { t.status = 'pending'; delete t.evidence; delete t.rounds; });
  }), []);
});

test('review rounds are capped at 3', () => {
  has(errorsOf((p) => { p.limits.maxReviewRounds = 4; }), /maxReviewRounds: integer 1–3/);
  has(errorsOf((p) => { p.limits.maxReviewRounds = 1; }), /T1.*rounds: integer 0–1/);
});

test('dependencies must exist and have no cycles', () => {
  has(errorsOf((p) => { p.tasks[1].dependsOn = ['T9']; }), /unknown task "T9"/);
  has(errorsOf((p) => { p.tasks[0].dependsOn = ['T3']; }), /cycle T1 → T3 → T2 → T1|cycle T3 → T2 → T1 → T3|cycle T2 → T1 → T3 → T2/);
  has(errorsOf((p) => { p.tasks[1].dependsOn = ['T2']; }), /cannot depend on itself/);
  has(errorsOf((p) => { p.tasks[1].id = 'T1'; }), /duplicate "T1"/);
});

test('the reviewer is independent of the owner and the tester', () => {
  has(errorsOf((p) => { p.tasks[1].reviewer = 'developer'; }), /reviewer: must differ/);
  has(errorsOf((p) => { p.tasks[1].tester = 'qa'; p.tasks[1].reviewer = 'qa'; }), /reviewer: must differ/);
});

test('code tasks need files, acceptance tests and a test command', () => {
  const errors = errorsOf((p) => {
    delete p.tasks[1].files;
    p.tasks[1].acceptance = [];
    delete p.tasks[1].test;
  });
  has(errors, /T2\)\.files/);
  has(errors, /T2\)\.acceptance: at least one/);
  has(errors, /T2\)\.test: required/);
  has(errorsOf((p) => { p.tasks[1].acceptance[0].id = 'T1.A1'; }), /must start with the task id "T2"/);
  has(errorsOf((p) => { p.tasks[1].files = ['../etc/passwd']; }), /stay inside the project/);
  has(errorsOf((p) => { p.tasks[1].files = ['/abs']; }), /must be relative/);
  has(errorsOf((p) => { delete p.tasks[3].plan; }), /T4\)\.plan: required/);
  has(errorsOf((p) => { p.tasks[2].status = 'red'; }), /change tasks skip red/);
});

test('statuses must be backed by evidence', () => {
  has(errorsOf((p) => { p.tasks[0].evidence.splice(4, 1); p.tasks[0].rounds = 1; }), /"done" needs a last review with verdict "approve"/);
  has(errorsOf((p) => { p.tasks[0].evidence[0].exitCode = 0; }), /needs red evidence with a non-zero exit code first/);
  has(errorsOf((p) => { p.tasks[0].evidence[3].exitCode = 1; }), /needs green evidence with exit code 0/);
  has(errorsOf((p) => { p.tasks[0].rounds = 1; }), /rounds: 1, but there are 2 review entries/);
  has(errorsOf((p) => { p.tasks[1].status = 'red'; }), /status "red" needs red evidence/);
  has(errorsOf((p) => { p.status = 'done'; }), /every task done or skipped/);
});

test('verdicts', () => {
  assert.deepEqual(checkVerdict({ verdict: 'approve', summary: 'ok', findings: [] }), []);
  const blocker = { severity: 'blocker', issue: 'x', evidence: 'a.js:1' };
  assert.deepEqual(checkVerdict({ verdict: 'changes', summary: 's', findings: [blocker] }), []);
  has(checkVerdict({ verdict: 'approve', summary: 's', findings: [blocker] }), /must be "changes"/);
  has(checkVerdict({ verdict: 'changes', summary: 's', findings: [{ ...blocker, severity: 'nit' }] }), /needs at least one blocker or major/);
  has(checkVerdict({ verdict: 'lgtm', summary: 's', findings: [] }), /verdict: "approve" or "changes"/);
  has(checkVerdict({ verdict: 'approve', summary: 's', findings: [{ severity: 'minor', issue: 'x' }] }), /evidence: required/);
});
