// The plan file: parsing, validation, digests and roles (hangar-plan/1). No dependencies.
// Spec: references/plan-format.md (docs/plan-format.md in the hangar-crew repository). Where they disagree,
// the spec is right.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { commandShape, isInfraPlan } from './infra-guard.mjs';
import { matches, projectRoot } from './worktree.mjs';

export const FORMAT = 'hangar-plan/1';
export const MAX_REVIEW_ROUNDS = 3;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const PLAN_STATUS = ['draft', 'approved', 'abandoned'];
export const FILLS = ['planner', 'tester', 'owner', 'reviewer'];

/** Folders a test or check run may create files in without that counting as a change. */
export const DEFAULT_OUTPUTS = ['coverage/**', 'junit/**'];

/** The folder an output glob lives in: its first path segment, which must be literal. */
export const outputFolder = (glob) => glob.split('/')[0];

const probe = (glob) => glob.replace(/\*\*|\*|\?/g, 'x');
/** Glob match that ignores case, as macOS and Windows file systems do. */
export const matchesNoCase = (file, globs) => matches(file.toLowerCase(), globs.map((g) => g.toLowerCase()));

/**
 * Errors for plan `outputs` that could hide a change. Output lives only in folders of its own: every entry starts
 * with a literal folder (no wildcard in its first segment, nothing at the root), and that folder may not overlap
 * any task's files or testFiles, ignoring case. That the folder does not exist yet is checked when the run starts.
 */
function checkOutputs(plan, errors) {
  if (!Array.isArray(plan.outputs) || !Array.isArray(plan.tasks)) return;
  const own = plan.tasks.flatMap((t) => [...(Array.isArray(t?.files) ? t.files : []), ...(Array.isArray(t?.testFiles) ? t.testFiles : [])]).filter(isStr);
  plan.outputs.forEach((g, j) => {
    if (!isStr(g)) return;
    const where = `outputs[${j}]: "${g}"`;
    const folder = outputFolder(g);
    if (!g.includes('/') || !/^[A-Za-z0-9_.-]+$/.test(folder) || folder === '.' || folder === '..') {
      return errors.push(`${where} must start with a literal folder of its own, such as "out/**" or "reports/junit/*.xml"; output is never at the root or under a wildcard`);
    }
    const inside = `${folder}/${probe(g.slice(folder.length + 1))}`;
    const overlap = own.find((f) => outputFolder(f).toLowerCase() === folder.toLowerCase()
      || matchesNoCase(inside, [f]) || matchesNoCase(probe(f), [g]));
    if (overlap) errors.push(`${where} overlaps a task's files or testFiles ("${overlap}"): output needs a folder of its own`);
  });
}

/** crew-core's roles; equal to "hangar.roles" in packs/crew-core/bundle.json (a test checks it). */
export const CREW_CORE = {
  name: 'crew-core',
  roles: [
    { name: 'planner', fills: 'planner' },
    { name: 'tester', fills: 'tester' },
    { name: 'developer', fills: 'owner' },
    { name: 'reviewer', fills: 'reviewer' },
  ],
};

/** The prefix of a pack's role names: its name without a leading "crew-" (crew-typescript: typescript-developer). */
export const rolePrefix = (pack) => String(pack).replace(/^crew-/, '');

const PLAN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROLE = PLAN_ID;
const TASK_ID = /^T[0-9]+$/;
const DECISION_ID = /^D[0-9]+$/;
const ACCEPTANCE_ID = /^T[0-9]+\.A[0-9]+$/;
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KINDS = ['code', 'change', 'plan'];

const PLAN_FIELDS = ['format', 'id', 'title', 'status', 'revision', 'goal', 'nonGoals', 'packs', 'decisions',
  'checks', 'limits', 'outputs', 'approval', 'history', 'tasks'];
const TASK_FIELDS = ['id', 'title', 'kind', 'owner', 'tester', 'reviewer', 'description', 'files', 'testFiles',
  'dependsOn', 'acceptance', 'test', 'plan', 'splitFrom'];
const CHECK_FIELDS = ['command', 'cwd', 'name', 'timeoutSeconds'];

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const isInt = (v) => Number.isInteger(v);

// ---------------------------------------------------------------- fenced blocks

/**
 * Find the single fenced block whose info string is `json <tag>` and parse it. Fences are ``` or ~~~ (three or
 * more), indented by up to three spaces, as in CommonMark; a fence inside a longer fence is part of its content.
 */
export function extractBlock(markdown, tag) {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open || (open[1][0] === '`' && open[2].includes('`'))) continue;
    const [fence, info] = [open[1], open[2].trim()];
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
    let end = i + 1;
    while (end < lines.length && !close.test(lines[end])) end++;
    if (info.split(/\s+/).join(' ') === `json ${tag}`) blocks.push({ start: i, end, line: i + 1 });
    i = end;
  }
  if (blocks.length === 0) return { error: `no \`\`\`json ${tag} block found` };
  if (blocks.length > 1) return { error: `found ${blocks.length} \`\`\`json ${tag} blocks (lines ${blocks.map((b) => b.line).join(', ')}); exactly one is allowed` };
  const [b] = blocks;
  const text = lines.slice(b.start + 1, b.end).join('\n');
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { error: `the ${tag} block at line ${b.line} is not valid JSON: ${e.message}` };
  }
  // JSON.parse keeps the last of two equal keys, so a reader could approve a value the runner never uses.
  const dup = duplicateKey(text);
  if (dup) return { error: `the ${tag} block at line ${b.line} has the key ${dup} twice; every key must be unique` };
  return { value, line: b.line, lines, start: b.start, end: b.end };
}

/** The path of the first key that appears twice in one object of a valid JSON text, or null. */
export function duplicateKey(text) {
  let i = 0;
  const ws = () => { while (/\s/.test(text[i] ?? '')) i++; };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = (where) => {
    ws();
    if (text[i] === '{') {
      i++;
      const keys = new Set();
      for (ws(); text[i] !== '}'; ws()) {
        if (text[i] === ',') { i++; ws(); }
        const key = string();
        const at = `${where}${where ? '.' : ''}${key}`;
        if (keys.has(key)) return JSON.stringify(at);
        keys.add(key);
        ws();
        i++; // ':'
        const found = value(at);
        if (found) return found;
      }
      i++;
      return null;
    }
    if (text[i] === '[') {
      i++;
      for (let n = 0; ; n++) {
        ws();
        if (text[i] === ']') { i++; return null; }
        if (text[i] === ',') i++;
        const found = value(`${where}[${n}]`);
        if (found) return found;
      }
    }
    if (text[i] === '"') { string(); return null; }
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
    return null;
  };
  return value('');
}

// ---------------------------------------------------------------- digests

/** JSON with object keys sorted, so equal values always give equal text. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const sha256 = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** What an approval covers: the whole plan except its status and the approval itself. */
export function planDigest(plan) {
  const { status, approval, ...rest } = plan;
  return sha256(canonical(rest));
}
export const taskDigest = (task) => sha256(canonical(task));

// ---------------------------------------------------------------- roles

/** Read the "hangar" manifest of a pack folder (its bundle.json). */
export function readPack(dir) {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  return { name: manifest.name, requires: manifest.hangar?.requires ?? [], roles: manifest.hangar?.roles ?? [] };
}

/**
 * The packs installed in a project, read from agentic-bundle's install records (.agentic-bundle/*.json): each
 * language pack ships its Hangar declaration as hangar-pack.json next to its skill. Lets `check` verify pack
 * roles without --pack. Only files the records list, inside the project, are read; anything unreadable is
 * skipped, so a missing pack shows up as "not checked", never as a pass.
 */
export function installedPacks(root) {
  const found = new Map();
  let records = [];
  try { records = readdirSync(path.join(root, '.agentic-bundle')).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  for (const r of records) {
    let files = [];
    try { files = JSON.parse(readFileSync(path.join(root, '.agentic-bundle', r), 'utf8')).files ?? []; } catch { continue; }
    for (const f of files) {
      if (typeof f !== 'string' || !f.endsWith('/hangar-pack.json') || path.isAbsolute(f) || f.split('/').includes('..')) continue;
      try {
        const m = JSON.parse(readFileSync(path.join(root, f), 'utf8'));
        if (typeof m.name === 'string' && Array.isArray(m.roles) && !found.has(m.name)) {
          found.set(m.name, { name: m.name, requires: m.requires ?? [], roles: m.roles, from: f });
        }
      } catch { /* not readable: the pack stays unchecked */ }
    }
  }
  return [...found.values()];
}

function roleRegistry(plan, packs) {
  const known = new Map([[CREW_CORE.name, CREW_CORE], ...packs.map((p) => [p.name, p])]);
  const roles = new Map();
  for (const name of plan.packs ?? ['crew-core']) {
    for (const r of known.get(name)?.roles ?? []) roles.set(r.name, { ...r, pack: name });
  }
  const unknownPacks = (plan.packs ?? ['crew-core']).filter((p) => !known.has(p));
  return { roles, unknownPacks };
}

// ---------------------------------------------------------------- validation

function unknownFields(obj, known, where, warnings) {
  for (const key of Object.keys(obj)) {
    if (!known.includes(key) && !key.startsWith('x-')) warnings.push(`${where}: unknown field "${key}"`);
  }
}

function checkPath(p, where, errors) {
  if (!isStr(p)) return errors.push(`${where}: must be a non-empty string`);
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.includes('\\')) errors.push(`${where}: "${p}" must be a relative path using "/"`);
  else if (p.startsWith('./')) errors.push(`${where}: "${p}" must not start with "./"`);
  else if (p.split('/').includes('..')) errors.push(`${where}: "${p}" must stay inside the project (no "..")`);
}

function checkCheck(c, where, errors, warnings, fields = CHECK_FIELDS) {
  if (!isObj(c)) return errors.push(`${where}: must be an object with a "command"`);
  unknownFields(c, fields, where, warnings);
  if (!isStr(c.command)) errors.push(`${where}.command: required string`);
  if (c.cwd !== undefined && c.cwd !== '.') checkPath(c.cwd, `${where}.cwd`, errors);
  if (c.timeoutSeconds !== undefined && !(isInt(c.timeoutSeconds) && c.timeoutSeconds >= 1)) errors.push(`${where}.timeoutSeconds: integer ≥ 1`);
}

/**
 * `test.report`: where the run writes its JUnit XML report, so the runner can see which tests ran. Required for
 * code tasks: red and green are proven from it, not from the exit code alone.
 */
function checkReport(test, kind, where, errors, warnings) {
  const r = test.report;
  if (r === undefined) {
    if (kind === 'code') errors.push(`${where}.report: required for kind "code": { "format": "junit" } and "{report}" in the command, so the runner can see which tests ran (see the runner flags in the hangar-plan skill)`);
    return;
  }
  if (!isObj(r)) return errors.push(`${where}.report: an object such as { "format": "junit" }`);
  unknownFields(r, ['format', 'path'], `${where}.report`, warnings);
  if (r.format !== 'junit') errors.push(`${where}.report.format: "junit"`);
  if (r.path !== undefined) {
    checkPath(r.path, `${where}.report.path`, errors);
    if (isStr(r.path) && r.path.split('/').some((p) => p === '' || p === '.' || p.startsWith('.'))) {
      errors.push(`${where}.report.path: "${r.path}" must name your test runner's report folder, such as target/surefire-reports, not the project root or a dot-folder (.env, .venv, .git, .hangar)`);
    }
    if (isStr(test.command) && test.command.includes('{report}')) errors.push(`${where}: use either "{report}" in the command or report.path, not both`);
  } else if (isStr(test.command) && !test.command.includes('{report}')) {
    errors.push(`${where}.command: must write its report into "{report}" (a fresh folder the runner makes), or set report.path`);
  }
}

export function limits(plan) {
  return {
    maxReviewRounds: plan.limits?.maxReviewRounds ?? MAX_REVIEW_ROUNDS,
    maxAttempts: plan.limits?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };
}

/** Check a parsed plan. `packs` are extra pack manifests (from readPack) to check roles against. */
export function checkPlan(plan, { packs = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!isObj(plan)) return { errors: ['the plan must be a JSON object'], warnings };
  unknownFields(plan, PLAN_FIELDS, 'plan', warnings);
  if (plan.format !== FORMAT) {
    errors.push(`format: expected "${FORMAT}", got ${JSON.stringify(plan.format)}`);
    return { errors, warnings }; // an unknown format is refused, not half-read
  }
  if (!(typeof plan.id === 'string' && PLAN_ID.test(plan.id) && plan.id.length <= 64)) errors.push('id: kebab-case, at most 64 characters');
  if (!isStr(plan.title)) errors.push('title: required string');
  if (!PLAN_STATUS.includes(plan.status)) errors.push(`status: one of ${PLAN_STATUS.join(', ')}`);
  if (!(isInt(plan.revision) && plan.revision >= 1)) errors.push('revision: integer ≥ 1');
  if (!isStr(plan.goal)) errors.push('goal: required string');
  for (const key of ['nonGoals', 'packs']) {
    if (plan[key] !== undefined && !(Array.isArray(plan[key]) && plan[key].every(isStr))) errors.push(`${key}: array of strings`);
  }
  if (plan.packs !== undefined && Array.isArray(plan.packs) && !plan.packs.includes('crew-core')) {
    errors.push('packs: must include "crew-core" (it provides the planner, tester and reviewer)');
  }

  if (plan.outputs !== undefined) {
    if (!Array.isArray(plan.outputs)) errors.push('outputs: array of paths or globs');
    else plan.outputs.forEach((f, j) => checkPath(f, `outputs[${j}]`, errors));
  }

  if (plan.limits !== undefined) {
    if (!isObj(plan.limits)) errors.push('limits: must be an object');
    else {
      unknownFields(plan.limits, ['maxReviewRounds', 'maxAttempts'], 'limits', warnings);
      const { maxReviewRounds: r, maxAttempts: a } = plan.limits;
      if (r !== undefined && !(isInt(r) && r >= 1 && r <= MAX_REVIEW_ROUNDS)) errors.push('limits.maxReviewRounds: integer 1–3');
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
    else {
      plan.checks.forEach((c, i) => checkCheck(c, `checks[${i}]`, errors, warnings));
      const names = plan.checks.map((c, i) => c?.name ?? `checks[${i}]`);
      if (new Set(names).size !== names.length) errors.push('checks: names must be unique');
    }
  }

  if (plan.status === 'approved') {
    const a = plan.approval;
    if (!isObj(a)) errors.push('status "approved" needs an approval');
    else {
      unknownFields(a, ['by', 'at', 'revision', 'digest'], 'approval', warnings);
      if (!isStr(a.by)) errors.push('approval.by: required string');
      if (!(typeof a.at === 'string' && TIMESTAMP.test(a.at))) errors.push('approval.at: RFC 3339 timestamp with offset');
      if (a.revision !== plan.revision) errors.push(`approval.revision ${a.revision} does not match revision ${plan.revision}; the plan needs a new approval`);
      if (!(typeof a.digest === 'string' && DIGEST.test(a.digest))) errors.push('approval.digest: "sha256:<64 hex digits>"');
      else if (a.digest !== planDigest(plan)) errors.push('approval.digest does not match the plan: it changed after it was approved; replan and approve again');
    }
    if (Array.isArray(decisions) && decisions.some((d) => d?.status === 'open')) errors.push('status "approved" is not allowed while a decision is open');
  } else if (plan.approval !== undefined) {
    errors.push(`approval: only an approved plan has one (status is "${plan.status}")`);
  }

  if (plan.history !== undefined) {
    if (!Array.isArray(plan.history)) errors.push('history: must be an array');
    else plan.history.forEach((h, i) => {
      const w = `history[${i}]`;
      if (!isObj(h)) return errors.push(`${w}: must be an object`);
      if (!isInt(h.revision) || h.revision >= plan.revision) errors.push(`${w}.revision: an earlier revision`);
      if (!(typeof h.at === 'string' && TIMESTAMP.test(h.at))) errors.push(`${w}.at: RFC 3339 timestamp with offset`);
      if (!isStr(h.by)) errors.push(`${w}.by: required string`);
      if (!isStr(h.changes)) errors.push(`${w}.changes: required string`);
    });
  }

  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    errors.push('tasks: at least one task');
    return { errors, warnings };
  }

  const { roles, unknownPacks } = roleRegistry(plan, packs);
  const checkRole = (name, fills, where) => {
    if (!(typeof name === 'string' && ROLE.test(name))) return errors.push(`${where}: role name (kebab-case)`);
    const role = roles.get(name);
    if (role) {
      if (role.fills !== fills) errors.push(`${where}: "${name}" fills "${role.fills}", not "${fills}"`);
      return;
    }
    const owner = (plan.packs ?? []).find((p) => name.startsWith(`${rolePrefix(p)}-`));
    if (owner && unknownPacks.includes(owner)) warnings.push(`${where}: "${name}" not checked: pack "${owner}" was not given (--pack <dir>) and is not installed here`);
    else errors.push(`${where}: no role "${name}" in the plan's packs (${(plan.packs ?? ['crew-core']).join(', ')})`);
  };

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
    if (t.description !== undefined && typeof t.description !== 'string') errors.push(`${w}.description: string`);

    if (t.owner === undefined) errors.push(`${w}.owner: required`);
    else checkRole(t.owner, kind === 'plan' ? 'planner' : 'owner', `${w}.owner`);
    if (kind === 'code') checkRole(t.tester ?? 'tester', 'tester', `${w}.tester`);
    else if (t.tester !== undefined) warnings.push(`${w}.tester: only used by code tasks`);
    if (kind !== 'plan') {
      checkRole(t.reviewer ?? 'reviewer', 'reviewer', `${w}.reviewer`);
    }

    if (kind === 'plan') {
      if (!isStr(t.plan)) errors.push(`${w}.plan: required for kind "plan"`);
      else checkPath(t.plan, `${w}.plan`, errors);
      for (const k of ['files', 'testFiles', 'test', 'acceptance']) if (t[k] !== undefined) warnings.push(`${w}.${k}: not used by kind "plan"`);
    } else {
      if (!(Array.isArray(t.files) && t.files.length > 0)) errors.push(`${w}.files: non-empty array of paths`);
      else t.files.forEach((f, j) => checkPath(f, `${w}.files[${j}]`, errors));
      if (t.test === undefined) errors.push(`${w}.test: required`);
      else {
        checkCheck(t.test, `${w}.test`, errors, warnings, [...CHECK_FIELDS, 'report']);
        checkReport(t.test, kind, `${w}.test`, errors, warnings);
      }
      if (t.plan !== undefined) warnings.push(`${w}.plan: only used by kind "plan"`);
    }
    if (kind === 'code') {
      if (!(Array.isArray(t.testFiles) && t.testFiles.length > 0)) errors.push(`${w}.testFiles: non-empty array of paths for kind "code"`);
      else t.testFiles.forEach((f, j) => checkPath(f, `${w}.testFiles[${j}]`, errors));
      if (!(Array.isArray(t.acceptance) && t.acceptance.length > 0)) errors.push(`${w}.acceptance: at least one item for kind "code"`);
    } else if (t.testFiles !== undefined) warnings.push(`${w}.testFiles: only used by code tasks`);

    if (t.acceptance !== undefined) {
      if (!Array.isArray(t.acceptance)) errors.push(`${w}.acceptance: must be an array`);
      else {
        const seen = new Set();
        t.acceptance.forEach((a, j) => {
          const aw = `${w}.acceptance[${j}]`;
          if (!isObj(a)) return errors.push(`${aw}: must be an object`);
          unknownFields(a, ['id', 'criterion'], aw, warnings);
          if (!(typeof a.id === 'string' && ACCEPTANCE_ID.test(a.id))) errors.push(`${aw}.id: T<n>.A<n>`);
          else if (a.id.split('.')[0] !== t.id) errors.push(`${aw}.id: "${a.id}" must start with the task id "${t.id}"`);
          else if (seen.has(a.id)) errors.push(`${aw}.id: duplicate "${a.id}"`);
          else seen.add(a.id);
          if (!isStr(a.criterion)) errors.push(`${aw}.criterion: required string`);
        });
      }
    }

    if (t.dependsOn !== undefined) {
      if (!Array.isArray(t.dependsOn)) errors.push(`${w}.dependsOn: array of task ids`);
      else for (const d of t.dependsOn) {
        if (d === t.id) errors.push(`${w}.dependsOn: a task cannot depend on itself`);
        else if (!ids.has(d)) errors.push(`${w}.dependsOn: unknown task "${d}"`);
      }
    }
    if (t.splitFrom !== undefined && !(typeof t.splitFrom === 'string' && ids.has(t.splitFrom) && t.splitFrom !== t.id)) {
      errors.push(`${w}.splitFrom: another task of this plan`);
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
  checkOutputs(plan, errors);
  // Terraform and OpenTofu must be called directly, so the runner can check what runs (§4.9).
  const infra = isInfraPlan(plan);
  (Array.isArray(plan.tasks) ? plan.tasks : []).forEach((t, i) => {
    const why = commandShape(t?.test?.command, { infra });
    if (why) errors.push(`tasks[${i}]${t?.id ? ` (${t.id})` : ''}.test.command: ${why}`);
  });
  (Array.isArray(plan.checks) ? plan.checks : []).forEach((c, i) => {
    const why = commandShape(c?.command, { infra });
    if (why) errors.push(`checks[${i}].command: ${why}`);
  });
  return { errors, warnings };
}

// ---------------------------------------------------------------- files

export function readPlanFile(file) {
  const text = readFileSync(file, 'utf8');
  const block = extractBlock(text, 'hangar-plan');
  return { ...block, text };
}

/**
 * Read and check a plan file, and the plans its `kind: "plan"` tasks point to (cycles between plans are
 * errors). Returns { plan, errors, warnings }.
 */
export function checkPlanFile(file, { packs = [], trail = [] } = {}) {
  const abs = path.resolve(file);
  const block = readPlanFile(abs);
  if (block.error) return { errors: [block.error], warnings: [] };
  const plan = block.value;
  const { errors, warnings } = checkPlan(plan, { packs });
  if (!errors.length) warnings.push(...ignoredPaths(plan, path.dirname(abs)));
  for (const t of Array.isArray(plan.tasks) ? plan.tasks : []) {
    if (t?.kind !== 'plan' || !isStr(t.plan)) continue;
    const child = path.resolve(path.dirname(abs), t.plan);
    if ([...trail, abs].includes(child)) errors.push(`${t.id}.plan: plans include each other (${[...trail, abs, child].map((f) => path.basename(f)).join(' → ')})`);
    else if (!existsSync(child)) warnings.push(`${t.id}.plan: ${t.plan} does not exist yet`);
    else {
      const sub = checkPlanFile(child, { packs, trail: [...trail, abs] });
      errors.push(...sub.errors.map((e) => `${t.plan}: ${e}`));
      warnings.push(...sub.warnings.map((e) => `${t.plan}: ${e}`));
    }
  }
  return { plan, errors, warnings };
}

/**
 * Warnings for write-set paths that .gitignore hides. Snapshots leave ignored files out, so a change there is
 * never seen: a test file there can never prove red, and a source file there is never checked or reviewed.
 */
function ignoredPaths(plan, dir) {
  let root;
  try {
    root = projectRoot(dir);
  } catch {
    return []; // not in a git checkout: hangar.mjs refuses to run there anyway
  }
  const probes = new Map(); // a file name each path or glob would match
  for (const t of plan.tasks) {
    for (const [field, list] of [['files', t.files], ['testFiles', t.testFiles]]) {
      for (const p of list ?? []) probes.set(p.replace(/\*\*|\*|\?/g, 'x'), `${t.id}.${field}: "${p}"`);
    }
  }
  if (!probes.size) return [];
  const r = spawnSync('git', ['check-ignore', '--stdin', '-z'], { cwd: root, input: [...probes.keys()].join('\0'), encoding: 'utf8' });
  return (r.stdout ?? '').split('\0').filter(Boolean).map((p) => `${probes.get(p)} is ignored by git (.gitignore): changes there are invisible to the runner, so it can never be proven or reviewed`);
}

/** Replace the plan block's JSON in its file, keeping everything else. */
export function writePlanFile(file, plan) {
  const block = readPlanFile(file);
  if (block.error) throw new Error(`${file}: ${block.error}`);
  const lines = [...block.lines.slice(0, block.start + 1), JSON.stringify(plan, null, 2), ...block.lines.slice(block.end)];
  writeFileSync(file, lines.join('\n'));
}
