#!/usr/bin/env node
// Reference checker for the Hangar plan format (hangar-plan/1). No dependencies.
//
//   node check-plan.mjs <plan.md>            check a plan; exit 1 on errors
//   node check-plan.mjs <plan.md> --ready    also print the ids of ready tasks, one per line
//   node check-plan.mjs <plan.md> --json     print the plan's JSON (after checking it)
//   node check-plan.mjs --verdict <file|->   check a reviewer reply's hangar-verdict block
//
// The spec is docs/plan-format.md in the hangar-crew repository (references/plan-format.md in this skill).
// Where the two disagree, the spec is right.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORMAT = 'hangar-plan/1';
export const MAX_REVIEW_ROUNDS = 3;

const PLAN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROLE = PLAN_ID;
const TASK_ID = /^T[0-9]+$/;
const DECISION_ID = /^D[0-9]+$/;
const ACCEPTANCE_ID = /^T[0-9]+\.A[0-9]+$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export const PLAN_STATUS = ['draft', 'approved', 'in-progress', 'done', 'abandoned'];
export const TASK_STATUS = ['pending', 'red', 'green', 'review', 'rework', 'done', 'escalated', 'skipped'];
const KINDS = ['code', 'change', 'plan'];
const PHASES = ['red', 'green', 'review', 'check', 'escalation'];
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];

const PLAN_FIELDS = ['format', 'id', 'title', 'status', 'revision', 'goal', 'nonGoals', 'packs', 'decisions',
  'checks', 'limits', 'approval', 'history', 'tasks'];
const TASK_FIELDS = ['id', 'title', 'kind', 'owner', 'tester', 'reviewer', 'description', 'files', 'dependsOn',
  'acceptance', 'test', 'plan', 'status', 'rounds', 'evidence'];
const CHECK_FIELDS = ['command', 'cwd', 'name', 'timeoutSeconds'];
const EVIDENCE_FIELDS = ['phase', 'at', 'by', 'command', 'exitCode', 'tree', 'round', 'verdict', 'summary', 'log'];

/** Find the single fenced block with the given tag (`json <tag>`) and parse it. */
export function extractBlock(markdown, tag) {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,})(.*)$/.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const info = open[2].trim();
    let end = i + 1;
    while (end < lines.length && !(lines[end].startsWith(fence) && lines[end].slice(fence.length).trim() === ''
      && !/^`/.test(lines[end].slice(fence.length)))) end++;
    if (info.split(/\s+/).join(' ') === `json ${tag}`) blocks.push({ line: i + 1, text: lines.slice(i + 1, end).join('\n') });
    i = end;
  }
  if (blocks.length === 0) return { error: `no \`\`\`json ${tag} block found` };
  if (blocks.length > 1) return { error: `found ${blocks.length} \`\`\`json ${tag} blocks (lines ${blocks.map((b) => b.line).join(', ')}); exactly one is allowed` };
  try {
    return { value: JSON.parse(blocks[0].text), line: blocks[0].line };
  } catch (e) {
    return { error: `the ${tag} block at line ${blocks[0].line} is not valid JSON: ${e.message}` };
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const isInt = (v) => Number.isInteger(v);

function unknownFields(obj, known, where, warnings) {
  for (const key of Object.keys(obj)) {
    if (!known.includes(key) && !key.startsWith('x-')) warnings.push(`${where}: unknown field "${key}"`);
  }
}

function checkCheck(c, where, errors, warnings) {
  if (!isObj(c)) return errors.push(`${where}: must be an object with a "command"`);
  unknownFields(c, CHECK_FIELDS, where, warnings);
  if (!isStr(c.command)) errors.push(`${where}.command: required string`);
  if (c.cwd !== undefined && (typeof c.cwd !== 'string' || path.isAbsolute(c.cwd))) errors.push(`${where}.cwd: must be a relative path`);
  if (c.timeoutSeconds !== undefined && !(isInt(c.timeoutSeconds) && c.timeoutSeconds >= 1)) errors.push(`${where}.timeoutSeconds: integer ≥ 1`);
}

/** Check a verdict object; returns a list of errors. */
export function checkVerdict(v, where = 'verdict') {
  const errors = [];
  if (!isObj(v)) return [`${where}: must be an object`];
  if (!['approve', 'changes'].includes(v.verdict)) errors.push(`${where}.verdict: "approve" or "changes"`);
  if (!isStr(v.summary)) errors.push(`${where}.summary: required string`);
  if (!Array.isArray(v.findings)) {
    errors.push(`${where}.findings: required array (may be empty)`);
    return errors;
  }
  v.findings.forEach((f, i) => {
    const w = `${where}.findings[${i}]`;
    if (!isObj(f)) return errors.push(`${w}: must be an object`);
    if (!SEVERITIES.includes(f.severity)) errors.push(`${w}.severity: one of ${SEVERITIES.join(', ')}`);
    if (!isStr(f.issue)) errors.push(`${w}.issue: required string`);
    if (!isStr(f.evidence)) errors.push(`${w}.evidence: required string`);
    if (f.line !== undefined && !(isInt(f.line) && f.line >= 1)) errors.push(`${w}.line: positive integer`);
  });
  const blocking = v.findings.some((f) => isObj(f) && ['blocker', 'major'].includes(f.severity));
  if (v.verdict === 'approve' && blocking) errors.push(`${where}: "approve" with a blocker or major finding; the verdict must be "changes"`);
  if (v.verdict === 'changes' && !blocking) errors.push(`${where}: "changes" needs at least one blocker or major finding`);
  return errors;
}

/** Check a parsed plan object. Returns { errors, warnings }. */
export function checkPlan(plan) {
  const errors = [];
  const warnings = [];
  if (!isObj(plan)) return { errors: ['the plan must be a JSON object'], warnings };
  unknownFields(plan, PLAN_FIELDS, 'plan', warnings);

  if (plan.format !== FORMAT) {
    errors.push(`format: expected "${FORMAT}", got ${JSON.stringify(plan.format)}`);
    return { errors, warnings }; // an unknown format must be refused, not half-read
  }
  if (!(typeof plan.id === 'string' && PLAN_ID.test(plan.id) && plan.id.length <= 64)) errors.push('id: kebab-case, at most 64 characters');
  if (!isStr(plan.title)) errors.push('title: required string');
  if (!PLAN_STATUS.includes(plan.status)) errors.push(`status: one of ${PLAN_STATUS.join(', ')}`);
  if (!(isInt(plan.revision) && plan.revision >= 1)) errors.push('revision: integer ≥ 1');
  if (!isStr(plan.goal)) errors.push('goal: required string');
  for (const key of ['nonGoals', 'packs']) {
    if (plan[key] !== undefined && !(Array.isArray(plan[key]) && plan[key].every(isStr))) errors.push(`${key}: array of strings`);
  }

  let maxRounds = MAX_REVIEW_ROUNDS;
  if (plan.limits !== undefined) {
    if (!isObj(plan.limits)) errors.push('limits: must be an object');
    else {
      unknownFields(plan.limits, ['maxReviewRounds', 'maxAttempts'], 'limits', warnings);
      const { maxReviewRounds: r, maxAttempts: a } = plan.limits;
      if (r !== undefined) {
        if (!(isInt(r) && r >= 1 && r <= MAX_REVIEW_ROUNDS)) errors.push('limits.maxReviewRounds: integer 1–3');
        else maxRounds = r;
      }
      if (a !== undefined && !(isInt(a) && a >= 1 && a <= 5)) errors.push('limits.maxAttempts: integer 1–5');
    }
  }

  const decisions = plan.decisions ?? [];
  if (!Array.isArray(decisions)) errors.push('decisions: must be an array');
  else {
    const seen = new Set();
    decisions.forEach((d, i) => {
      const w = `decisions[${i}]`;
      if (!isObj(d)) return errors.push(`${w}: must be an object`);
      unknownFields(d, ['id', 'text', 'status', 'by'], w, warnings);
      if (!(typeof d.id === 'string' && DECISION_ID.test(d.id))) errors.push(`${w}.id: D<n>`);
      else if (seen.has(d.id)) errors.push(`${w}.id: duplicate "${d.id}"`);
      else seen.add(d.id);
      if (!isStr(d.text)) errors.push(`${w}.text: required string`);
      if (!['decided', 'assumed', 'open'].includes(d.status)) errors.push(`${w}.status: decided, assumed or open`);
      if (d.by !== undefined && !['human', 'planner'].includes(d.by)) errors.push(`${w}.by: human or planner`);
    });
  }

  if (plan.checks !== undefined) {
    if (!Array.isArray(plan.checks)) errors.push('checks: must be an array');
    else plan.checks.forEach((c, i) => checkCheck(c, `checks[${i}]`, errors, warnings));
  }

  const runnable = ['approved', 'in-progress', 'done'].includes(plan.status);
  if (plan.approval !== undefined) {
    const a = plan.approval;
    if (!isObj(a)) errors.push('approval: must be an object');
    else {
      unknownFields(a, ['by', 'at', 'revision'], 'approval', warnings);
      if (!isStr(a.by)) errors.push('approval.by: required string');
      if (!(typeof a.at === 'string' && TIMESTAMP.test(a.at))) errors.push('approval.at: RFC 3339 timestamp with offset');
      if (!isInt(a.revision)) errors.push('approval.revision: integer');
      else if (runnable && a.revision !== plan.revision) errors.push(`approval.revision ${a.revision} does not match revision ${plan.revision}; the plan needs a new approval`);
    }
  } else if (runnable) {
    errors.push(`status "${plan.status}" needs an approval`);
  }
  if (runnable && Array.isArray(decisions) && decisions.some((d) => d?.status === 'open')) {
    errors.push(`status "${plan.status}" is not allowed while a decision is open`);
  }

  if (plan.history !== undefined) {
    if (!Array.isArray(plan.history)) errors.push('history: must be an array');
    else plan.history.forEach((h, i) => {
      const w = `history[${i}]`;
      if (!isObj(h)) return errors.push(`${w}: must be an object`);
      if (!isInt(h.revision)) errors.push(`${w}.revision: integer`);
      if (!(typeof h.at === 'string' && TIMESTAMP.test(h.at))) errors.push(`${w}.at: RFC 3339 timestamp with offset`);
      if (!isStr(h.by)) errors.push(`${w}.by: required string`);
      if (!isStr(h.changes)) errors.push(`${w}.changes: required string`);
    });
  }

  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    errors.push('tasks: at least one task');
    return { errors, warnings };
  }

  const ids = new Map();
  plan.tasks.forEach((t, i) => {
    if (isObj(t) && typeof t.id === 'string') {
      if (ids.has(t.id)) errors.push(`tasks[${i}].id: duplicate "${t.id}"`);
      else ids.set(t.id, t);
    }
  });

  plan.tasks.forEach((t, i) => {
    const w = `tasks[${i}]${isObj(t) && typeof t.id === 'string' ? ` (${t.id})` : ''}`;
    if (!isObj(t)) return errors.push(`${w}: must be an object`);
    unknownFields(t, TASK_FIELDS, w, warnings);
    const kind = t.kind ?? 'code';
    if (!(typeof t.id === 'string' && TASK_ID.test(t.id))) errors.push(`${w}.id: T<n>`);
    if (!isStr(t.title)) errors.push(`${w}.title: required string`);
    if (!KINDS.includes(kind)) errors.push(`${w}.kind: one of ${KINDS.join(', ')}`);
    for (const role of ['owner', 'tester', 'reviewer']) {
      if (t[role] !== undefined && !(typeof t[role] === 'string' && ROLE.test(t[role]))) errors.push(`${w}.${role}: role name (kebab-case)`);
    }
    if (t.owner === undefined) errors.push(`${w}.owner: required`);
    const tester = t.tester ?? 'tester';
    const reviewer = t.reviewer ?? 'reviewer';
    if (kind !== 'plan' && (reviewer === t.owner || (kind === 'code' && reviewer === tester))) {
      errors.push(`${w}.reviewer: must differ from the owner and the tester`);
    }
    if (t.tester !== undefined && kind !== 'code') warnings.push(`${w}.tester: only used by code tasks`);
    if (!TASK_STATUS.includes(t.status)) errors.push(`${w}.status: one of ${TASK_STATUS.join(', ')}`);
    if (t.description !== undefined && typeof t.description !== 'string') errors.push(`${w}.description: string`);

    if (kind === 'plan') {
      if (!isStr(t.plan)) errors.push(`${w}.plan: required for kind "plan"`);
      else if (path.isAbsolute(t.plan)) errors.push(`${w}.plan: must be a relative path`);
      for (const k of ['files', 'test', 'acceptance']) if (t[k] !== undefined) warnings.push(`${w}.${k}: not used by kind "plan"`);
      if (['red', 'green', 'review', 'rework'].includes(t.status)) errors.push(`${w}.status: "${t.status}" does not apply to kind "plan"`);
    } else {
      if (!(Array.isArray(t.files) && t.files.length > 0 && t.files.every(isStr))) errors.push(`${w}.files: non-empty array of paths`);
      else for (const f of t.files) {
        if (path.isAbsolute(f) || f.includes('\\') || f.split('/').includes('..')) errors.push(`${w}.files: "${f}" must be relative, use "/" and stay inside the project`);
      }
      if (t.test === undefined) errors.push(`${w}.test: required`);
      else checkCheck(t.test, `${w}.test`, errors, warnings);
      if (t.plan !== undefined) warnings.push(`${w}.plan: only used by kind "plan"`);
      if (kind === 'change' && t.status === 'red') errors.push(`${w}.status: change tasks skip red`);
    }

    if (kind === 'code') {
      if (!(Array.isArray(t.acceptance) && t.acceptance.length > 0)) errors.push(`${w}.acceptance: at least one item for kind "code"`);
    }
    if (t.acceptance !== undefined) {
      if (!Array.isArray(t.acceptance)) errors.push(`${w}.acceptance: must be an array`);
      else {
        const seen = new Set();
        t.acceptance.forEach((a, j) => {
          const aw = `${w}.acceptance[${j}]`;
          if (!isObj(a)) return errors.push(`${aw}: must be an object`);
          unknownFields(a, ['id', 'criterion', 'testRef'], aw, warnings);
          if (!(typeof a.id === 'string' && ACCEPTANCE_ID.test(a.id))) errors.push(`${aw}.id: T<n>.A<n>`);
          else if (a.id.split('.')[0] !== t.id) errors.push(`${aw}.id: "${a.id}" must start with the task id "${t.id}"`);
          else if (seen.has(a.id)) errors.push(`${aw}.id: duplicate "${a.id}"`);
          else seen.add(a.id);
          if (!isStr(a.criterion)) errors.push(`${aw}.criterion: required string`);
          if (a.testRef !== undefined && !isStr(a.testRef)) errors.push(`${aw}.testRef: string`);
        });
      }
    }

    if (t.dependsOn !== undefined) {
      if (!Array.isArray(t.dependsOn)) errors.push(`${w}.dependsOn: array of task ids`);
      else for (const d of t.dependsOn) {
        if (!ids.has(d)) errors.push(`${w}.dependsOn: unknown task "${d}"`);
        if (d === t.id) errors.push(`${w}.dependsOn: a task cannot depend on itself`);
      }
    }

    const rounds = t.rounds ?? 0;
    if (!(isInt(rounds) && rounds >= 0 && rounds <= maxRounds)) errors.push(`${w}.rounds: integer 0–${maxRounds}`);

    const evidence = t.evidence ?? [];
    if (!Array.isArray(evidence)) errors.push(`${w}.evidence: must be an array`);
    else evidence.forEach((e, j) => {
      const ew = `${w}.evidence[${j}]`;
      if (!isObj(e)) return errors.push(`${ew}: must be an object`);
      unknownFields(e, EVIDENCE_FIELDS, ew, warnings);
      if (!PHASES.includes(e.phase)) errors.push(`${ew}.phase: one of ${PHASES.join(', ')}`);
      if (!(typeof e.at === 'string' && TIMESTAMP.test(e.at))) errors.push(`${ew}.at: RFC 3339 timestamp with offset`);
      if (!isStr(e.by)) errors.push(`${ew}.by: required string`);
      if (['red', 'green', 'check'].includes(e.phase)) {
        if (!isStr(e.command)) errors.push(`${ew}.command: required for ${e.phase}`);
        if (!(e.exitCode === null || isInt(e.exitCode))) errors.push(`${ew}.exitCode: integer or null`);
      }
      if (e.phase === 'review') {
        if (!(isInt(e.round) && e.round >= 1)) errors.push(`${ew}.round: integer ≥ 1`);
        errors.push(...checkVerdict(e.verdict, `${ew}.verdict`));
      }
    });

    // Status must be backed by evidence: a model's word is not proof.
    if (Array.isArray(evidence) && TASK_STATUS.includes(t.status)) {
      const last = (phase) => evidence.filter((e) => isObj(e) && e.phase === phase).at(-1);
      const red = last('red');
      const green = last('green');
      const review = last('review');
      if (t.status === 'red' && !(red && isInt(red.exitCode) && red.exitCode !== 0)) {
        errors.push(`${w}: status "red" needs red evidence with a non-zero exit code`);
      }
      if (['green', 'review', 'done'].includes(t.status) && kind !== 'plan' && !(green && green.exitCode === 0)) {
        errors.push(`${w}: status "${t.status}" needs green evidence with exit code 0`);
      }
      if (['green', 'review', 'done'].includes(t.status) && kind === 'code' && !evidence.some((e) => e?.phase === 'red' && isInt(e.exitCode) && e.exitCode !== 0)) {
        errors.push(`${w}: status "${t.status}" needs red evidence with a non-zero exit code first`);
      }
      if (t.status === 'done' && kind !== 'plan' && review?.verdict?.verdict !== 'approve') {
        errors.push(`${w}: status "done" needs a last review with verdict "approve"`);
      }
      const reviews = evidence.filter((e) => isObj(e) && e.phase === 'review').length;
      if (isInt(rounds) && reviews !== rounds) errors.push(`${w}.rounds: ${rounds}, but there are ${reviews} review entries`);
    }
  });

  // Dependency cycles.
  const state = new Map();
  const visit = (id, trail) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'active') {
      errors.push(`dependsOn: cycle ${[...trail.slice(trail.indexOf(id)), id].join(' → ')}`);
      return;
    }
    state.set(id, 'active');
    const deps = ids.get(id)?.dependsOn;
    if (Array.isArray(deps)) for (const d of deps) if (ids.has(d)) visit(d, [...trail, id]);
    state.set(id, 'done');
  };
  for (const id of ids.keys()) visit(id, []);

  if (plan.status === 'done' && plan.tasks.some((t) => isObj(t) && !['done', 'skipped'].includes(t.status))) {
    errors.push('status "done" needs every task done or skipped');
  }
  if (plan.status === 'draft' && plan.tasks.some((t) => isObj(t) && !['pending', 'skipped'].includes(t.status))) {
    warnings.push('a draft plan has tasks that already started; was a replan approved?');
  }
  return { errors, warnings };
}

/** Ids of tasks that are pending and whose dependencies are all done, in plan order. */
export function readyTasks(plan) {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  return plan.tasks
    .filter((t) => t.status === 'pending' && (t.dependsOn ?? []).every((d) => byId.get(d)?.status === 'done'))
    .map((t) => t.id);
}

/** Read and check a plan file. Returns { plan, errors, warnings }. */
export function checkPlanFile(file) {
  const block = extractBlock(readFileSync(file, 'utf8'), 'hangar-plan');
  if (block.error) return { errors: [block.error], warnings: [] };
  return { plan: block.value, ...checkPlan(block.value) };
}

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const [file] = argv.filter((a) => !a.startsWith('--'));
  if (!file) {
    console.error('usage: check-plan.mjs <plan.md> [--ready] [--json] | --verdict <file|->');
    return 2;
  }
  if (flags.has('--verdict')) {
    const text = readFileSync(file === '-' ? 0 : file, 'utf8');
    const block = extractBlock(text, 'hangar-verdict');
    const errors = block.error ? [block.error] : checkVerdict(block.value);
    errors.forEach((e) => console.error(`error: ${e}`));
    if (errors.length) return 1;
    console.log(JSON.stringify(block.value));
    return 0;
  }
  const { plan, errors, warnings } = checkPlanFile(file);
  warnings.forEach((w) => console.error(`warning: ${w}`));
  errors.forEach((e) => console.error(`error: ${e}`));
  if (errors.length) {
    console.error(`${file}: ${errors.length} error(s)`);
    return 1;
  }
  if (flags.has('--json')) console.log(JSON.stringify(plan, null, 2));
  else if (flags.has('--ready')) readyTasks(plan).forEach((id) => console.log(id));
  else console.error(`✓ ${file}: ${plan.id} revision ${plan.revision}, ${plan.status}, ${plan.tasks.length} task(s)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
