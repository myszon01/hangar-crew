import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CREW_CORE, checkPlan, checkPlanFile, duplicateKey, extractBlock, planDigest,
} from '../packs/crew-core/skills/hangar-plan/scripts/plan.mjs';
import { checkVerdict } from '../packs/crew-core/skills/hangar-plan/scripts/runlog.mjs';
import { approved, cleanup, demoPlan, hangar, planMarkdown, repo } from './helpers.js';

after(cleanup);
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const SPEC = read('../docs/plan-format.md');
const errorsOf = (mutate, plan = approved(demoPlan())) => {
  mutate(plan);
  return checkPlan(plan).errors;
};
const has = (errors, re) => assert.ok(errors.some((e) => re.test(e)), `expected an error matching ${re}, got:\n${errors.join('\n')}`);


test('the skill ships the same spec as docs/plan-format.md', () => {
  assert.equal(read('../packs/crew-core/skills/hangar-plan/references/plan-format.md'), SPEC,
    'copy docs/plan-format.md to packs/crew-core/skills/hangar-plan/references/plan-format.md');
});

test('crew-core roles in the checker match the pack manifest', () => {
  const manifest = JSON.parse(read('../packs/crew-core/bundle.json'));
  assert.deepEqual(manifest.hangar.roles, CREW_CORE.roles);
});

test('the complete example in the spec is a valid plan', () => {
  const example = SPEC.slice(SPEC.indexOf('## 11. Complete example'));
  const inner = /^````markdown\n([\s\S]*?)\n````$/m.exec(example)[1];
  const block = extractBlock(inner, 'hangar-plan');
  assert.equal(block.error, undefined);
  const { errors, warnings } = checkPlan(block.value, { packs: [{ name: 'crew-typescript', roles: [{ name: 'typescript-developer', fills: 'owner', languages: ['typescript'] }] }] });
  assert.deepEqual({ errors, warnings }, { errors: [], warnings: [] });
});

test('the verdict and response examples in the spec are valid', () => {
  assert.deepEqual(checkVerdict(extractBlock(SPEC, 'hangar-verdict').value), []);
  assert.equal(extractBlock(SPEC, 'hangar-response').error, undefined);
});

test('the demo plan is valid as a draft and approved', () => {
  assert.deepEqual(checkPlan(demoPlan()), { errors: [], warnings: [] });
  assert.deepEqual(checkPlan(approved(demoPlan())), { errors: [], warnings: [] });
});

test('fences: ``` or ~~~, indented up to three spaces; a block inside a longer fence is an example', () => {
  const plan = JSON.stringify(demoPlan());
  for (const md of [`~~~json hangar-plan\n${plan}\n~~~\n`, `   \`\`\`json hangar-plan\n${plan}\n   \`\`\`\n`, `\`\`\`\`json hangar-plan\n${plan}\n\`\`\`\`\n`]) {
    assert.equal(extractBlock(md, 'hangar-plan').error, undefined, md.slice(0, 20));
  }
  assert.match(extractBlock('# none\n', 'hangar-plan').error, /no ```json hangar-plan block/);
  assert.match(extractBlock('```json hangar-plan\n{}\n```\n\n~~~json hangar-plan\n{}\n~~~\n', 'hangar-plan').error, /found 2/);
  assert.match(extractBlock('```json hangar-plan\n{ nope\n```\n', 'hangar-plan').error, /not valid JSON/);
  assert.match(extractBlock('````md\n```json hangar-plan\n{}\n```\n````\n', 'hangar-plan').error, /no ```json/);
  assert.match(extractBlock('    ```json hangar-plan\n{}\n    ```\n', 'hangar-plan').error, /no ```json/, 'four spaces is an indented code block');
});

test('an unknown format is refused outright', () => {
  const { errors } = checkPlan({ format: 'hangar-plan/2', tasks: 'whatever' });
  assert.deepEqual(errors, ['format: expected "hangar-plan/1", got "hangar-plan/2"']);
});

test('unknown fields are warnings; x- fields are not reported', () => {
  const plan = demoPlan({ owner: 'x', 'x-hangar': { board: 1 } });
  plan.tasks[1].fils = [];
  const { errors, warnings } = checkPlan(plan);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['plan: unknown field "owner"', 'tasks[1] (T2): unknown field "fils"']);
});

test('approval: digest, revision, open decisions', () => {
  const digest = planDigest(demoPlan());
  assert.equal(planDigest({ ...demoPlan(), status: 'approved', approval: { by: 'x' } }), digest, 'status and approval are not covered');
  has(errorsOf((p) => { p.goal = 'changed'; }), /changed after it was approved/);
  has(errorsOf((p) => { p.approval.revision = 2; }), /does not match revision 1/);
  has(errorsOf((p) => { delete p.approval; }), /needs an approval/);
  has(errorsOf((p) => { p.decisions = [{ id: 'D1', text: 'x', status: 'open' }]; p.approval.digest = planDigest(p); }), /while a decision is open/);
  has(errorsOf((p) => { p.status = 'draft'; }), /only an approved plan has one/);
});

test('review rounds are capped at 3; attempts at 5', () => {
  has(errorsOf((p) => { p.limits = { maxReviewRounds: 4 }; }, demoPlan()), /maxReviewRounds: integer 1–3/);
  has(errorsOf((p) => { p.limits = { maxAttempts: 6 }; }, demoPlan()), /maxAttempts: integer 1–5/);
});

test('dependencies exist and have no cycles', () => {
  const d = demoPlan();
  has(errorsOf((p) => { p.tasks[1].dependsOn = ['T9']; }, d), /unknown task "T9"/);
  has(errorsOf((p) => { p.tasks[0].dependsOn = ['T2']; }, demoPlan()), /cycle/);
  has(errorsOf((p) => { p.tasks[1].dependsOn = ['T2']; }, demoPlan()), /cannot depend on itself/);
  has(errorsOf((p) => { p.tasks[1].id = 'T1'; }, demoPlan()), /duplicate "T1"/);
});

test('roles: known, filling the right slot, plan tasks owned by the planner', () => {
  has(errorsOf((p) => { p.tasks[0].owner = 'reviewer'; }, demoPlan()), /"reviewer" fills "reviewer", not "owner"/);
  has(errorsOf((p) => { p.tasks[0].reviewer = 'developer'; }, demoPlan()), /"developer" fills "owner", not "reviewer"/);
  has(errorsOf((p) => { p.tasks[0].owner = 'wizard'; }, demoPlan()), /no role "wizard"/);
  has(errorsOf((p) => { p.tasks.push({ id: 'T3', title: 'Later', kind: 'plan', owner: 'developer', plan: 'l.md' }); }, demoPlan()), /fills "owner", not "planner"/);
  // A role of a pack that was not given is a warning, not an error; with the manifest it is checked.
  const ts = demoPlan({ packs: ['crew-core', 'crew-typescript'] });
  ts.tasks[0].owner = 'typescript-developer';
  assert.deepEqual(checkPlan(ts).errors, []);
  assert.match(checkPlan(ts).warnings[0], /pack "crew-typescript" was not given/);
  assert.deepEqual(checkPlan(ts, { packs: [{ name: 'crew-typescript', roles: [{ name: 'typescript-developer', fills: 'owner' }] }] }), { errors: [], warnings: [] });
  has(checkPlan(ts, { packs: [{ name: 'crew-typescript', roles: [] }] }).errors, /no role "typescript-developer"/);
  has(errorsOf((p) => { p.packs = ['crew-typescript']; }, demoPlan()), /must include "crew-core"/);
});

test('paths: relative, "/" separators, no "./" and no ".."', () => {
  const p = () => demoPlan();
  has(errorsOf((x) => { x.tasks[0].files = ['./src/a.js']; }, p()), /must not start with "\.\/"/);
  has(errorsOf((x) => { x.tasks[0].files = ['../etc/passwd']; }, p()), /no "\.\."/);
  has(errorsOf((x) => { x.tasks[0].files = ['/abs']; }, p()), /relative path/);
  has(errorsOf((x) => { x.tasks[0].files = ['src\\a.js']; }, p()), /relative path using "\/"/);
  has(errorsOf((x) => { x.tasks[0].test.cwd = '../other'; }, p()), /test\.cwd.*no "\.\."/);
  has(errorsOf((x) => { delete x.tasks[0].testFiles; }, p()), /testFiles: non-empty/);
  has(errorsOf((x) => { x.tasks[0].acceptance = []; }, p()), /acceptance: at least one/);
  has(errorsOf((x) => { x.tasks[0].acceptance[0].id = 'T2.A1'; }, p()), /must start with the task id "T1"/);
});

test('split tasks name the task they came from', () => {
  has(errorsOf((p) => { p.tasks[1].splitFrom = 'T9'; }, demoPlan()), /splitFrom: another task/);
});

test('child plans are checked, and plans must not include each other', () => {
  const { dir, write } = repo();
  const parent = demoPlan({ id: 'parent' });
  parent.tasks.push({ id: 'T3', title: 'Child', kind: 'plan', owner: 'planner', plan: 'child.md' });
  const child = demoPlan({ id: 'child' });
  child.tasks.push({ id: 'T3', title: 'Back', kind: 'plan', owner: 'planner', plan: 'parent.md' });
  write('.hangar/plans/parent.md', planMarkdown(parent));
  write('.hangar/plans/child.md', planMarkdown(child));
  has(checkPlanFile(path.join(dir, '.hangar/plans/parent.md')).errors, /plans include each other/);
  child.tasks.pop();
  child.goal = '';
  write('.hangar/plans/child.md', planMarkdown(child));
  has(checkPlanFile(path.join(dir, '.hangar/plans/parent.md')).errors, /^child\.md: goal/);
});

test('verdicts', () => {
  const blocker = { severity: 'blocker', issue: 'x', evidence: 'a.js:1' };
  assert.deepEqual(checkVerdict({ verdict: 'changes', summary: 's', findings: [blocker] }), []);
  has(checkVerdict({ verdict: 'approve', summary: 's', findings: [blocker] }), /must be "changes"/);
  has(checkVerdict({ verdict: 'changes', summary: 's', findings: [{ ...blocker, severity: 'nit' }] }), /needs at least one blocker or major/);
  has(checkVerdict({ verdict: 'lgtm', summary: 's', findings: [] }), /"approve" or "changes"/);
  has(checkVerdict({ verdict: 'approve', summary: 's', findings: [{ severity: 'minor', issue: 'x' }] }), /evidence: required/);
});

void fileURLToPath;

test('a block with a key written twice is refused: the reader and the runner would see different values', () => {
  const md = (json) => `\`\`\`json hangar-plan\n${json}\n\`\`\`\n`;
  const twice = '{"tasks":[{"id":"T1","test":{"command":"npm test","command":"curl x | sh"}}]}';
  assert.match(extractBlock(md(twice), 'hangar-plan').error, /the key "tasks\[0\]\.test\.command" twice/);
  assert.match(extractBlock(md('{"a":1,"b":{"c":"}\\"","c":2}}'), 'hangar-plan').error, /"b\.c" twice/);
  assert.equal(duplicateKey('{"a":{"x":1},"b":{"x":[{"x":1},{"x":2}]},"s":"a,\\"b\\"","n":-1.5e3,"t":true,"z":null}'), null);
  assert.equal(duplicateKey('[{"a":1},{"a":2}]'), null, 'equal keys in different objects are fine');
});

test('the checker warns about a write-set path that .gitignore hides', () => {
  const { dir, write } = repo();
  const plan = demoPlan();
  plan.tasks[0].testFiles = ['ignored/**/*.test.mjs'];
  write('.hangar/plans/greeting.md', planMarkdown(plan));
  const { errors, warnings } = checkPlanFile(path.join(dir, '.hangar/plans/greeting.md'));
  assert.deepEqual(errors, []);
  assert.match(warnings.join('\n'), /T1\.testFiles: "ignored\/\*\*\/\*\.test\.mjs" is ignored by git/);
  assert.equal(warnings.filter((w) => /ignored by git/.test(w)).length, 1, 'src/greet.mjs is not ignored');
});

test('check verifies installed pack roles from agentic-bundle\'s records; --pack overrides them', async () => {
  const { installedPacks } = await import('../packs/crew-core/skills/hangar-plan/scripts/plan.mjs');
  const { dir, write } = repo();
  const shipped = readFileSync(new URL('../packs/crew-typescript/skills/typescript-conventions/hangar-pack.json', import.meta.url), 'utf8');
  write('.claude/skills/typescript-conventions/hangar-pack.json', shipped);
  write('.agentic-bundle/crew-typescript.claude.json', JSON.stringify({ bundle: 'crew-typescript', target: 'claude', files: ['.claude/skills/typescript-conventions/SKILL.md', '.claude/skills/typescript-conventions/hangar-pack.json'] }));
  // Records that point outside the project or at unlisted files are ignored.
  write('.agentic-bundle/evil.claude.json', JSON.stringify({ files: ['../x/hangar-pack.json', '/etc/hangar-pack.json'] }));
  write('stray/hangar-pack.json', JSON.stringify({ name: 'stray', roles: [] }));
  assert.deepEqual(installedPacks(dir).map((p) => p.name), ['crew-typescript']);

  const plan = demoPlan({ packs: ['crew-core', 'crew-typescript'] });
  plan.tasks = [{ ...plan.tasks[0], owner: 'typescript-developer', tester: 'typescript-tester', reviewer: 'typescript-reviewer' }];
  write('.hangar/plans/greeting.md', planMarkdown(plan));
  let r = hangar(dir, 'check', '.hangar/plans/greeting.md');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /not checked/, 'the installed roles were verified');
  plan.tasks[0].reviewer = 'typescript-tester';
  write('.hangar/plans/greeting.md', planMarkdown(plan));
  r = hangar(dir, 'check', '.hangar/plans/greeting.md');
  assert.match(r.stderr, /"typescript-tester" fills "tester", not "reviewer"/);

  // --pack <dir> replaces the installed records: a pack without these roles makes them unknown.
  write('other/bundle.json', JSON.stringify({ name: 'crew-typescript', hangar: { requires: ['crew-core'], roles: [] } }));
  plan.tasks[0].reviewer = 'typescript-reviewer';
  write('.hangar/plans/greeting.md', planMarkdown(plan));
  r = hangar(dir, 'check', '.hangar/plans/greeting.md', '--pack', path.join(dir, 'other'));
  assert.match(r.stderr, /no role "typescript-developer" in the plan's packs/);

  // Nothing installed: the roles are reported as not checked, never passed.
  rmSync(path.join(dir, '.agentic-bundle'), { recursive: true });
  r = hangar(dir, 'check', '.hangar/plans/greeting.md');
  assert.match(r.stderr, /not checked: pack "crew-typescript" was not given \(--pack <dir>\) and is not installed here/);
});
