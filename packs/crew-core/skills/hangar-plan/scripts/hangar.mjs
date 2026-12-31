#!/usr/bin/env node
// hangar.mjs — check and run Hangar plans (hangar-plan/1). No dependencies; Node 24 or later.
// Run `node hangar.mjs help` for the commands. Exit codes: 0 done or proven, 1 not proven or rejected,
// 2 usage or plan error (nothing recorded), 3 the task was escalated to a person.

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { couldNotRun, runCommand } from './exec.mjs';
import { LEAK_MESSAGE, commandShape, infraFiles, infraFolders, infraInvocations, infraProblem, isInfraPlan, leakedState, resolveTool, scrubbedEnv, sweepNoenv, withProgram } from './infra-guard.mjs';
import { caseId, readReports } from './report.mjs';
import {
  DEFAULT_OUTPUTS, checkPlanFile, extractBlock, isStr, limits, matchesNoCase, outputFolder, installedPacks, planDigest, readPack, taskDigest,
  writePlanFile,
} from './plan.mjs';
import {
  ACTIONS, BLOCKING, REASONS, appendEvent, checkOverrides, checkResponse, checkVerdict, numberFindings, readEvents,
  readyTasks, reduce, repairHead, runDir, runLogPath, runStatus,
} from './runlog.mjs';
import {
  changedFiles, diff, git, inside, isIgnored, matches, outside, listFiles, outsideLinks, pinTree, projectRoot, relToRoot, snapshot, treeFiles, unpinPlan,
} from './worktree.mjs';

const HELP = `hangar.mjs — check and run Hangar plans (hangar-plan/1)

Reading (any time)
  check <plan> [--pack <dir>]...    check the plan, its child plans and its run log
  status <plan> [--json]            every task's state, and the ready tasks
  next <plan>                       print the next ready task id (nothing if none)
  brief <plan> <task> --role tester|owner|reviewer
                                    the self-contained brief to give that role
  diff <plan> <task>                what the task changed since it started
  verdict <file|->                  check a reviewer reply's hangar-verdict block

Running (the runner only; approved plans only; each call appends to .hangar/runs/<plan-id>.jsonl)
  start <plan> <task> [--assign role=agent[:model]]... [--worktree <path> --branch <name>]
  try <plan> <task>                 run the task's test command as red and green would, and record nothing
  red <plan> <task>                 run the task's test command; proven by a non-zero exit code
  green <plan> <task> [--response <file|->]
                                    run it again; proven by exit code 0
  review <plan> <task> <reply-file|->
                                    record the reviewer's verdict for the tree that was proven green
  escalate <plan> <task> --reason <reason> --summary <text> [--question <text>]
  child <plan> <task>               settle a kind "plan" task from its child plan
  checks <plan>                     run the plan-level checks once every task is done or skipped
  release <plan> [--by <name>]      drop the plan's pinned snapshots (refs/hangar/<plan-id>/) once it is done or
                                    abandoned with the abandon command (a person, at a terminal, for any other)

People only (refused without an interactive terminal)
  approve <plan> --by <name>
  repair-head <plan> --by <name>    rewrite a lost run-log head from the (intact) log and record it
  abandon <plan> --by <name> [--note <text>]
                                    stop a plan for good (recorded in the run log)
  intervene <plan> <task> --by <name> --action <action> [--note <text>] [--grant <n>]
            [--override <finding,...>] [--reassign role=agent[:model]] [--split <T5,T6>]

Reasons: ${REASONS.join(', ')}
Actions: ${ACTIONS.join(', ')}`;

class Usage extends Error {}

function parse(argv) {
  const pos = [];
  const opts = { pack: [], assign: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || a === '-') { pos.push(a); continue; }
    const key = a.slice(2);
    if (key === 'json') { opts.json = true; continue; }
    if (i + 1 >= argv.length) throw new Usage(`--${key} needs a value`);
    const value = argv[++i];
    if (key === 'pack' || key === 'assign') opts[key].push(value);
    else opts[key] = value;
  }
  return { pos, opts };
}

const readInput = (file) => readFileSync(file === '-' ? 0 : file, 'utf8');
const out = (s) => process.stdout.write(`${s}\n`);
const note = (s) => process.stderr.write(`${s}\n`);

function load(planFile, opts = {}) {
  if (!planFile) throw new Usage('give the plan file');
  // --pack <dir> (a pack's source) overrides what agentic-bundle installed in the project.
  const packs = opts.pack?.length ? opts.pack.map(readPack) : installedPacks(projectRoot(path.dirname(path.resolve(planFile))));
  const { plan, errors, warnings } = checkPlanFile(planFile, { packs });
  if (errors.length) {
    warnings.forEach((w) => note(`warning: ${w}`));
    errors.forEach((e) => note(`error: ${e}`));
    throw new Usage(`${planFile}: ${errors.length} error(s)`);
  }
  const root = projectRoot(path.dirname(path.resolve(planFile)));
  const planRel = relToRoot(root, planFile);
  const log = runLogPath(root, plan.id);
  const events = readEvents(log);
  const state = reduce(plan, events);
  const exclude = planRel.startsWith('.hangar/') ? [] : [planRel];
  return { plan, warnings, root, planFile, planRel, log, events, state, snap: () => snapshot(root, { exclude }) };
}

function forRun(ctx, taskId) {
  if (ctx.state.abandoned) throw new Usage(`${ctx.plan.id} was abandoned by ${ctx.state.abandoned.by} (#${ctx.state.abandoned.seq}); it never runs again`);
  const [cut] = ctx.state.removed;
  if (cut) throw new Usage(`the run log lost events: repair #${cut.seq} by ${cut.by} replaced a head that recorded #${cut.headSeq}. Nothing runs until a person decides (replan, or start the run again)`);
  if (ctx.plan.status !== 'approved') throw new Usage(`the plan is "${ctx.plan.status}"; only an approved plan runs (a person approves it)`);
  const task = ctx.plan.tasks.find((t) => t.id === taskId);
  if (!task) throw new Usage(`no task "${taskId}" in ${ctx.planFile}`);
  return { task, s: ctx.state.tasks.get(taskId), kind: task.kind ?? 'code' };
}

function record(ctx, task, event) {
  const full = appendEvent(ctx.log, { ...event, task: task.id, taskDigest: taskDigest(task), revision: ctx.plan.revision, digest: ctx.plan.approval.digest });
  if (full.tree) pinTree(ctx.root, ctx.plan.id, String(full.seq), full.tree);
  if (full.after) pinTree(ctx.root, ctx.plan.id, `${full.seq}-after`, full.after);
  return full;
}

function escalate(ctx, task, reason, summary, question) {
  record(ctx, task, { type: 'escalate', by: 'runner', reason, summary, ...(question && { question }) });
  note(`${task.id} escalated (${reason}): ${summary}`);
  return 3;
}

const logFile = (ctx, task, phase) => path.join(runDir(ctx.root), ctx.plan.id, `${task.id}-${phase}-${ctx.events.length + 1}.log`);

/** Run a command, and find the files it wrote by snapshotting the tree before and after. */
async function runAndWatch(ctx, command, { cwd = '.', timeoutSeconds = 600, log, planned = command }) {
  const tree = ctx.snap(); // before the run: the code that is tested, not what the run writes
  const abs = path.join(ctx.root, cwd);
  // Terraform and OpenTofu run only as plan-only tests against mocked providers, with cloud credentials
  // removed from the environment; anything else is refused before it starts.
  // In a plan that changes Terraform code, every run gets the cleaned environment, and every command must be one
  // direct terraform or tofu call (checked on the command as the plan wrote it, before {report} is filled in).
  // The project is scanned again before every run: a .tf file written after approval makes it infrastructure.
  const infraPlan = isInfraPlan(ctx.plan);
  const files = infraPlan ? [] : infraFiles(ctx.root);
  const calls = infraInvocations(command).length > 0;
  const infra = infraPlan || files.length > 0 || calls;
  let refused = commandShape(planned, { infra: infraPlan, files })
    ?? (calls ? infraProblem(command, { root: ctx.root, cwd: abs }) : undefined);
  let program;
  if (!refused && calls) {
    const tool = resolveTool(command, { root: ctx.root, cwd: abs });
    if (tool.error) refused = tool.error;
    else program = tool.program;
  }
  if (refused) note(refused);
  let env;
  let r;
  try {
    if (infra && !refused) { sweepNoenv(); env = scrubbedEnv(); }
    r = refused
      ? { exitCode: null, timedOut: false, durationMs: 0, error: refused }
      : await runCommand(program ? withProgram(command, program) : command, { cwd: abs, timeoutSeconds, log, ...(env && { env }) });
  } finally {
    env?.dispose();
  }
  if (infraInvocations(command).length && !refused) {
    const leaked = infraFolders(command, abs).flatMap((d) => leakedState(ctx.root, d));
    if (leaked.length) { r.error = LEAK_MESSAGE(leaked); note(r.error); }
  }
  const after = ctx.snap();
  const wrote = changedFiles(ctx.root, tree, after);
  if (wrote.length) {
    note(`the run wrote ${wrote.join(', ')}. Only new files in output folders (${DEFAULT_OUTPUTS.join(', ')} and the plan's "outputs") count as output; anything else is a change to the tests. Put real output in .gitignore or in an output folder.`);
  }
  return { tree, run: {
    command, cwd, ...(program && { program }), exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs, log: refused ? null : relToRoot(ctx.root, log),
    ...(r.error && { error: r.error }), ...(r.notFound && { notFound: true }), wrote, after,
  } };
}

/** Files a runner leaves next to its XML in its own report folder (Surefire's .txt, Gradle's binary/). */
const RUNNER_LEFTOVERS = (name, isDir) => (isDir ? name === 'binary' : /\.(xml|txt)$/.test(name));

/**
 * Why a folder may not hold reports, or undefined. It must be a folder inside the project, reached without a
 * symbolic link, and not the root, .git, .hangar or a dot-folder (where a person keeps .env, .venv, config).
 */
function unsafeReportDir(root, rel, { ownedByRunner = false } = {}) {
  const parts = rel.split('/');
  if (!ownedByRunner && (rel === '' || rel === '.' || parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.')))) {
    return `"${rel}" must name a folder inside the project, not the project itself, .git, .hangar or any dot-folder`;
  }
  let at = root;
  for (const [i, p] of parts.entries()) {
    at = path.join(at, p);
    const shown = parts.slice(0, i + 1).join('/');
    let st;
    try { st = lstatSync(at); } catch { break; } // the rest does not exist yet: it will be created
    if (st.isSymbolicLink()) return `"${rel}" goes through a symbolic link (${shown}): the runner never deletes through links`;
    if (!st.isDirectory()) return `"${rel}" is not a folder (${shown} is a file)`;
  }
  const real = existsSync(at) ? realpathSync.native(at) : null;
  if (real && (real === root || !real.startsWith(root + path.sep))) return `"${rel}" resolves outside the project or to its root`;
  return undefined;
}

/**
 * The folder a task's run writes its JUnit report to. With `{report}` it is a new folder under
 * .hangar/runs/<plan>/reports/ with a random name, which only the runner uses. With `test.report.path` it is the
 * runner's own report folder in the project (target/surefire-reports, build/test-results/test): it must be
 * ignored by git, hold no tracked file and nothing but report files (*.xml, *.txt, Gradle's binary/), and the
 * runner deletes only the *.xml files directly in it, never the folder or anything else.
 * Returns `{ dir }`, or `{ error }` when the folder cannot be used.
 */
function prepareReport(ctx, task, phase) {
  const r = task.test?.report;
  if (!r) return {};
  if (r.path) {
    const unsafe = unsafeReportDir(ctx.root, r.path);
    if (unsafe) return { error: `test.report.path ${unsafe}` };
    if (git(['ls-files', '--', r.path], { cwd: ctx.root }).trim()) return { error: `test.report.path ${r.path} holds tracked files; name the folder your test runner writes its reports to, which git ignores` };
    if (!isIgnored(ctx.root, `${r.path}/hangar-probe.xml`)) return { error: `test.report.path ${r.path} is not ignored by git: the report would count as a change. Add it to .gitignore, or use {report} in the command` };
    const dir = path.join(ctx.root, r.path);
    if (existsSync(dir)) {
      // Check the folder again right before reading and deleting, and each file right before it goes: a
      // process left over from an earlier run could swap either for a link in between.
      const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
      const plainDir = () => { const st = lstatSync(dir); return st.isDirectory() && !st.isSymbolicLink() ? st : null; };
      const before = plainDir();
      if (!before) return { error: `test.report.path ${r.path} changed into something other than a folder` };
      const entries = readdirSync(dir, { withFileTypes: true });
      const after = plainDir();
      if (!after || !same(before, after)) return { error: `test.report.path ${r.path} was replaced while the runner read it; nothing was deleted` };
      const other = entries.filter((e) => !RUNNER_LEFTOVERS(e.name, e.isDirectory()) || e.isSymbolicLink());
      if (other.length) {
        return { error: `test.report.path ${r.path} holds ${other.slice(0, 3).map((e) => e.name).join(', ')}${other.length > 3 ? ', …' : ''}, which are not test reports; the runner only ever deletes *.xml in that folder, so name your test runner's own report folder (such as target/surefire-reports or build/test-results/test)` };
      }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.xml')) continue;
        const now = plainDir();
        if (!now || !same(before, now)) return { error: `test.report.path ${r.path} was replaced while the runner emptied it; it stopped deleting` };
        const file = path.join(dir, e.name);
        let st; try { st = lstatSync(file); } catch { continue; }
        if (st.isFile()) unlinkSync(file);
      }
    } else {
      mkdirSync(dir, { recursive: true });
    }
    return { dir };
  }
  const reports = path.join(runDir(ctx.root), ctx.plan.id, 'reports');
  const unsafe = unsafeReportDir(ctx.root, relToRootLoose(ctx.root, reports), { ownedByRunner: true });
  if (unsafe) return { error: `the report folder ${unsafe}` };
  // A random name per run: code under test cannot know it in advance.
  const dir = path.join(reports, `${task.id}-${phase}-${ctx.events.length + 1}-${randomBytes(8).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  return { dir };
}

const relToRootLoose = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

async function runTest(ctx, task, phase) {
  const report = prepareReport(ctx, task, phase);
  const command = report.dir ? task.test.command.replaceAll('{report}', report.dir) : task.test.command;
  const out = report.error
    ? { tree: ctx.snap(), run: { command: task.test.command, cwd: task.test.cwd ?? '.', exitCode: null, timedOut: false, durationMs: 0, error: report.error, wrote: [], log: null } }
    : await runAndWatch(ctx, command, { cwd: task.test.cwd, timeoutSeconds: task.test.timeoutSeconds ?? 600, log: logFile(ctx, task, phase), planned: task.test.command });
  out.run.command = task.test.command; // as the plan says it, so a person can compare
  if (out.run.after === undefined) out.run.after = out.tree;
  if (!task.test.report || report.error) return { ...out, report: null };
  const testFiles = treeFiles(ctx.root, out.run.after).filter((f) => matches(f, task.testFiles ?? []));
  const read = readReports(report.dir, { root: ctx.root, cwd: path.join(ctx.root, task.test.cwd ?? '.'), testFiles });
  read.unreadable.forEach((u) => note(`warning: report ${u}`));
  if (read.cases.length && !read.located) note('warning: the report names no file or class (node:test before Node 24 does this), so its tests cannot be traced to testFiles and are matched to red\'s by name only');
  out.run.report = read.limit ? { files: read.files.length, refused: read.limit }
    : read.files.length ? { files: read.files.length, sha256: read.sha256, located: read.located, ...read.summary }
      : { files: 0 };
  return { ...out, report: read };
}

/**
 * Why a green run's report does not show the tests passing, or undefined: the run must have executed at least
 * one test from testFiles (a real test, not a whole file), none may have failed, and every test that failed at
 * red must have run and passed. An exit code 0 with nothing run is the "vacuous green" this catches.
 */
function greenReportProblem(ctx, task, report) {
  if (report?.limit) return `${report.limit}, so it shows nothing`;
  if (!report?.files.length) return `the run wrote no JUnit report, so nothing shows the tests ran. ${REPORT_HELP}`;
  const s = report.summary;
  if (s.failed + s.errors) return `the report shows ${s.failed + s.errors} failing test(s) although the command passed`;
  const ran = report.located ? s.testFilesPassed : s.passed;
  if (!ran) return `the report shows no test${report.located ? ' from testFiles' : ''} that ran and passed (${s.tests} test(s), ${s.skipped} skipped): the command ran nothing`;
  if (task.kind && task.kind !== 'code') return undefined;
  const red = ctx.events.filter((e) => e.task === task.id && e.type === 'red' && e.proven).at(-1);
  const passed = new Set(report.cases.filter((c) => c.status === 'passed' && !c.fileLevel).map(caseId));
  const fileLevel = new Set(report.cases.filter((c) => c.fileLevel).map(caseId));
  const expected = (red?.failedTests ?? []).filter((id) => !fileLevel.has(id) && !isFileLevelId(ctx, task, id));
  const missing = expected.filter((id) => !passed.has(id));
  // With no file or class in the report, only red's own failing tests show this run tested the task.
  if (!report.located && expected.length && missing.length === expected.length) {
    return `the report names no file or class, so tests are matched by name only, and none of the tests that failed at red passed: ${expected.slice(0, 5).join('; ')}`;
  }
  // Nothing failed at red by name (a compile-only red, or a whole file that could not load), and the report
  // cannot say which file a test is in: only a test named for one of the task's acceptance criteria shows that
  // the task's own tests ran, not other files'.
  if (!report.located && !expected.length) {
    const ids = (task.acceptance ?? []).map((a) => a.id);
    const named = report.cases.filter((c) => c.status === 'passed' && !c.fileLevel && ids.some((id) => c.name.includes(id)));
    if (!named.length) return `the report names no file or class, and no passing test is named for an acceptance criterion (${ids.join(', ')}), so nothing shows the task's own tests ran; name each test after its acceptance id`;
  }
  if (missing.length) return `test(s) that failed at red did not run and pass: ${missing.slice(0, 5).join('; ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}`;
  return undefined;
}

/** A red failure that named a whole test file (node:test, when the file could not load), not one test. */
const isFileLevelId = (ctx, task, id) => {
  const last = id.split(' › ').at(-1);
  return matches(last.split(path.sep).join('/'), task.testFiles ?? []) || matches(relToRoot(ctx.root, path.resolve(ctx.root, task.test.cwd ?? '.', last)), task.testFiles ?? []);
};

const REPORT_HELP = 'Configure the test command to write a JUnit XML report into {report} (or test.report.path); the hangar-plan skill shows the flags for each runner.';

/** Ids of the test cases a report says failed. */
const failedIds = (report) => report.cases.filter((c) => c.status === 'failed' || c.status === 'error').map(caseId);

/** Literal files of a task that did not exist before it started: a brand-new module or class. */
const newFiles = (ctx, task, base) => {
  const before = new Set(base ? treeFiles(ctx.root, base) : []);
  return task.files.filter((f) => !/[*?[]/.test(f) && !before.has(f));
};

/** The output globs of a plan: the defaults plus the plan's own `outputs`. */
const outputGlobs = (plan) => [...DEFAULT_OUTPUTS, ...(plan.outputs ?? [])];

/** Files in the tree from before the plan's first step: a run that overwrites one changed it, output or not. */
function startFiles(ctx) {
  if (!ctx.startFilesSet) {
    const first = ctx.events.find((e) => e.type === 'start' && e.tree)?.tree;
    ctx.startFilesSet = new Set(first ? treeFiles(ctx.root, first) : []);
  }
  return ctx.startFilesSet;
}

/** Output globs whose folder did not exist before the plan's first step (ignoring case): only those count. */
function liveOutputs(ctx) {
  if (!ctx.liveOutputs) {
    const existing = new Set([...startFiles(ctx)].map((f) => outputFolder(f).toLowerCase()));
    ctx.liveOutputs = outputGlobs(ctx.plan).filter((g) => !existing.has(outputFolder(g).toLowerCase()));
  }
  return ctx.liveOutputs;
}

/**
 * Output: a file the runs created in an output folder that did not exist before the plan's first step, matching
 * an output glob and neither the task's files nor its testFiles.
 */
const isOutput = (ctx, task, f) => matches(f, liveOutputs(ctx)) && !matchesNoCase(f, [...task.files, ...(task.testFiles ?? [])])
  && !startFiles(ctx).has(f);

/**
 * Run output of a task: output files its own runs wrote since it last started. Only these are left out of the
 * scope checks. Anything else a run writes (a GNUmakefile, a conftest.py, a test) has changed what the tests
 * do, so it counts as a change to the tests. Ignored files are never seen at all.
 */
function runOutput(ctx, task) {
  const starts = ctx.events.filter((e) => e.type === 'start' && e.task === task.id);
  const since = starts.at(-1)?.seq ?? Infinity;
  const wrote = ctx.events.filter((e) => e.task === task.id && e.seq > since).flatMap((e) => e.wrote ?? []);
  return [...new Set(wrote)].filter((f) => isOutput(ctx, task, f)).sort();
}

/** What a run wrote that is not output: a change to how the tests run. */
const runChanged = (ctx, task, run) => run.wrote.filter((f) => !isOutput(ctx, task, f));

/** Changed files that count: all but the task's run output. */
const changedByRoles = (ctx, task, from, to) => {
  const output = runOutput(ctx, task);
  return changedFiles(ctx.root, from, to).filter((f) => !output.includes(f));
};

// ---------------------------------------------------------------- commands

const commands = {
  help() { out(HELP); return 0; },

  check({ pos: [file], opts }) {
    const ctx = load(file, opts);
    ctx.warnings.forEach((w) => note(`warning: ${w}`));
    for (const link of outsideLinks(ctx.root)) note(`warning: ${link} is a link that leads outside the project: changes made through it are not seen`);
    if (ctx.events.partial) note('warning: the run log ends in an unfinished line (a stopped run); the next step drops it');
    for (const e of ctx.events.filter((x) => x.type === 'repair' && !x.previousHead)) {
      note(`warning: #${e.seq} repair by ${e.by} had no previous head, so removed events cannot be ruled out`);
    }
    const errors = [...ctx.state.problems];
    const files = isInfraPlan(ctx.plan) ? [] : infraFiles(ctx.root);
    const refusals = files.length ? infraRefusals(ctx.plan, files) : [];
    for (const n of refusals) note(`error: ${n}: the project holds Terraform code (${files.join(', ')}), so every command must be one direct terraform or tofu call`);
    if (runStatus(ctx.plan, ctx.state) === 'not-started') {
      const present = new Set(listFiles(ctx.root).map((f) => outputFolder(f).toLowerCase()));
      for (const g of ctx.plan.outputs ?? []) {
        if (present.has(outputFolder(g).toLowerCase())) errors.push(`outputs: the folder ${outputFolder(g)}/ of "${g}" already exists; output needs a folder the runs create`);
      }
      for (const g of DEFAULT_OUTPUTS) if (present.has(outputFolder(g).toLowerCase())) note(`warning: ${outputFolder(g)}/ already exists, so runs that write there are not output`);
    }
    for (const t of ctx.plan.tasks) {
      const s = ctx.state.tasks.get(t.id);
      const lastDigest = ctx.events.filter((e) => e.task === t.id).at(-1)?.taskDigest;
      if (s.status === 'done' && lastDigest && lastDigest !== taskDigest(t)) errors.push(`${t.id} is done; a replan must not change it`);
    }
    errors.forEach((e) => note(`error: run log: ${e}`));
    if (errors.length || refusals.length) return 1;
    note(`✓ ${file}: ${ctx.plan.id} revision ${ctx.plan.revision}, ${ctx.plan.status}, ${ctx.plan.tasks.length} task(s), run ${runStatus(ctx.plan, ctx.state)}`);
    return 0;
  },

  status({ pos: [file], opts }) {
    const ctx = load(file, opts);
    const tasks = ctx.plan.tasks.map((t) => {
      const s = ctx.state.tasks.get(t.id);
      return { ...s, title: t.title, rounds: s.rounds, roundsAllowed: limits(ctx.plan).maxReviewRounds + s.grantedRounds };
    });
    const status = { plan: ctx.plan.id, revision: ctx.plan.revision, planStatus: ctx.plan.status,
      run: runStatus(ctx.plan, ctx.state), ready: readyTasks(ctx.plan, ctx.state.tasks), tasks,
      checks: Object.fromEntries(ctx.state.checks), problems: ctx.state.problems };
    if (opts.json) out(JSON.stringify(status, null, 2));
    else {
      out(`${ctx.plan.id} r${ctx.plan.revision} (${ctx.plan.status}), run: ${status.run}, ready: ${status.ready.join(' ') || '—'}`);
      for (const p of ctx.state.problems) out(`  PROBLEM: ${p}`);
      for (const t of tasks) out(`  ${t.id.padEnd(4)} ${t.status.padEnd(10)} rounds ${t.rounds}/${t.roundsAllowed}  ${t.title}${t.escalation ? `  [${t.escalation.reason}]` : ''}`);
    }
    return 0;
  },

  next({ pos: [file], opts }) {
    const ctx = load(file, opts);
    if (ctx.plan.status !== 'approved') {
      note(`the plan is "${ctx.plan.status}": no task runs until a person approves it`);
      return 0;
    }
    if (ctx.state.removed.length) {
      note('the run log lost events (see check); no task runs until a person decides');
      return 0;
    }
    const [id] = readyTasks(ctx.plan, ctx.state.tasks);
    if (id) out(id);
    return 0;
  },

  verdict({ pos: [file] }) {
    if (!file) throw new Usage('give the reply file, or - for stdin');
    const block = extractBlock(readInput(file), 'hangar-verdict');
    const errors = block.error ? [block.error] : checkVerdict(block.value);
    errors.forEach((e) => note(`error: ${e}`));
    if (errors.length) return 1;
    out(JSON.stringify(block.value));
    return 0;
  },

  diff({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const s = ctx.state.tasks.get(id);
    if (!s?.base) throw new Usage(`task "${id}" has not started`);
    process.stdout.write(diff(ctx.root, s.base, ctx.snap()));
    return 0;
  },

  brief({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const task = ctx.plan.tasks.find((t) => t.id === id);
    if (!task) throw new Usage(`no task "${id}"`);
    if (!['tester', 'owner', 'reviewer'].includes(opts.role)) throw new Usage('--role tester, owner or reviewer');
    out(brief(ctx, task, ctx.state.tasks.get(id), opts.role));
    return 0;
  },

  start({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task, s, kind } = forRun(ctx, id);
    if (s.status !== 'pending') throw new Usage(`${id} is ${s.status}; only a pending task starts`);
    const blocked = (task.dependsOn ?? []).filter((d) => ctx.state.tasks.get(d).status !== 'done');
    if (blocked.length) throw new Usage(`${id} waits for ${blocked.join(', ')}`);
    const assignees = {};
    for (const a of opts.assign) {
      const m = /^(tester|owner|reviewer)=([^:]+)(?::(.+))?$/.exec(a);
      if (!m) throw new Usage(`--assign role=agent[:model], got "${a}"`);
      assignees[m[1]] = { agent: m[2], ...(m[3] && { model: m[3] }) };
    }
    const worktree = opts.worktree ? { path: opts.worktree, ...(opts.branch && { branch: opts.branch }) } : undefined;
    const tree = kind === 'plan' ? null : ctx.snap();
    record(ctx, task, { type: 'start', by: 'runner', tree, ...(Object.keys(assignees).length && { assignees }), ...(worktree && { worktree: { ...worktree, base: tree } }) });
    note(`${id} started${tree ? ` at tree ${tree.slice(0, 12)}` : ''}`);
    return 0;
  },

  // Run a task's test command the way red and green do (the same guards, environment and report folder),
  // and record nothing: for the tester and developer to check their work.
  async try({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task } = forRun(ctx, id);
    if (!task.test) throw new Usage(`${id} has no test command`);
    const { run, report } = await runTest(ctx, task, 'try');
    const s = report?.summary;
    note(`${id} try: ${run.error ?? `exit code ${run.exitCode}`}${s ? `; report: ${s.tests} test(s): ${s.passed} passed, ${s.failed + s.errors} failed, ${s.skipped} skipped` : ''} (not recorded)`);
    return run.exitCode === 0 && !run.error ? 0 : 1;
  },

  async red({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task, s, kind } = forRun(ctx, id);
    if (kind !== 'code') throw new Usage(`${id} is a ${kind} task; it has no red step`);
    if (!['started', 'rework'].includes(s.status)) throw new Usage(`${id} is ${s.status}; red runs after start, or in rework`);
    const ref = (s.status === 'rework' && (s.greenTree ?? s.redTree)) || s.base;
    const out = await runTest(ctx, task, 'red');
    const { tree, run } = out;
    const changed = changedByRoles(ctx, task, ref, tree);
    const outOfScope = outside(changed, task.testFiles);
    const testFilesChanged = inside(changed, task.testFiles).length > 0;
    const runWroteTests = runChanged(ctx, task, run);
    const exit = run.exitCode;
    const notRun = couldNotRun(run);
    const failed = Number.isInteger(exit) && exit !== 0 && !notRun;
    // In rework the tester answers review findings, and a test for behaviour that already works passes at
    // once: there red is the tests changing, and nothing else, whatever the exit code.
    const clean = testFilesChanged && outOfScope.length === 0 && runWroteTests.length === 0;
    const reworkTests = s.status === 'rework' && Number.isInteger(exit) && !notRun && clean;
    // The report says what failed. Red is a failing test from testFiles, or, for a brand-new module or class,
    // a run that could not get as far as the tests (a compile or import error), recorded as such.
    const { report } = out;
    let redKind; let reportWhy;
    if (task.test.report && failed && clean && !run.error && report?.limit) {
      reportWhy = `${report.limit}, so it shows nothing`;
    } else if (task.test.report && failed && clean && !run.error) {
      const failing = report?.located ? report.summary.testFilesFailed : (report?.summary.failed ?? 0) + (report?.summary.errors ?? 0);
      const fresh = newFiles(ctx, task, s.base);
      if (failing > 0) redKind = 'assertion';
      else if (!report?.cases.filter((c) => !c.fileLevel).length && fresh.length) redKind = 'compile';
      else reportWhy = !report?.files.length
        ? `the run wrote no JUnit report, and the task creates no new file, so nothing shows a test failed. ${REPORT_HELP}`
        : 'the report shows no failing test from testFiles: the command failed for another reason';
    }
    const proven = (failed && clean && !reportWhy && !run.error) || reworkTests;
    const why = proven ? undefined
      : run.error && !notRun ? run.error
      : reportWhy ?? (runWroteTests.length ? `the test run itself wrote ${runWroteTests.join(', ')}, which is not output`
      : outOfScope.length ? `files outside testFiles changed: ${outOfScope.join(', ')}`
        : !testFilesChanged ? 'no file in testFiles changed: there are no new tests'
          : run.timedOut ? 'the command timed out' : notRun ? `${run.notFound ? run.error : `exit code ${exit}`}: the command could not run` : 'the command passed');
    const attempt = s.attempts.red + 1;
    record(ctx, task, { type: 'red', by: 'runner', attempt, tree, ...run, changed, outOfScope, testFilesChanged, proven,
      ...(proven && redKind && { redKind }), ...(proven && report && { failedTests: failedIds(report).slice(0, 200) }),
      ...(reworkTests && { rework: true }), ...(why && { summary: why }) });
    if (proven && redKind === 'compile') note(`red: no test ran (the run failed before the tests, on ${newFiles(ctx, task, s.base).join(', ')} not existing yet); recorded as a compile-only red`);
    const how = reworkTests && !failed ? 'accepted for rework: only the tests changed, and they pass already' : 'proven';
    note(`red ${proven ? how : `NOT proven: ${why}`} (exit code ${exit ?? 'none'}; log ${run.log})`);
    if (proven) return 0;
    if (attempt >= limits(ctx.plan).maxAttempts) return escalate(ctx, task, outOfScope.length ? 'out-of-scope' : 'red-unproven', why);
    return 1;
  },

  async green({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task, s, kind } = forRun(ctx, id);
    const from = kind === 'code' ? ['red', 'green', 'rework'] : ['started', 'green', 'rework'];
    if (!from.includes(s.status)) throw new Usage(`${id} is ${s.status}; green runs after ${kind === 'code' ? 'red' : 'start'} or in rework`);
    let response;
    if (s.openFindings.length && !s.responded) {
      if (!opts.response) throw new Usage(`${id} has open findings (${s.openFindings.join(', ')}): pass the developer's reply with --response`);
      const block = extractBlock(readInput(opts.response), 'hangar-response');
      const errors = block.error ? [block.error] : checkResponse(block.value, s.openFindings);
      if (errors.length) {
        errors.forEach((e) => note(`error: ${e}`));
        throw new Usage('the developer must answer every blocker and major finding');
      }
      response = block.value;
    }
    const out = await runTest(ctx, task, 'green');
    const { tree, run, report } = out;
    const changed = changedByRoles(ctx, task, s.base, tree);
    const allowed = kind === 'code' ? [...task.files, ...task.testFiles] : task.files;
    const outOfScope = outside(changed, allowed);
    // Tests changed since red, by a role or by the run itself (code that rewrites its own tests).
    const testsChanged = kind === 'code'
      ? [...new Set([...inside(changedByRoles(ctx, task, s.redTree, tree), task.testFiles), ...runChanged(ctx, task, run)])]
      : [];
    const reportWhy = task.test?.report && run.exitCode === 0 && !run.error ? greenReportProblem(ctx, task, report) : undefined;
    const proven = run.exitCode === 0 && !run.error && !reportWhy && outOfScope.length === 0 && testsChanged.length === 0;
    const why = proven ? undefined
      : testsChanged.length ? `the tests changed after red: ${testsChanged.join(', ')}`
        : outOfScope.length ? `files outside the write set changed: ${outOfScope.join(', ')}`
          : run.error && run.exitCode === null && !run.timedOut ? run.error
            : reportWhy ?? (run.timedOut ? 'the command timed out' : `exit code ${run.exitCode ?? 'none'}`);
    const attempt = s.attempts.green + 1;
    record(ctx, task, { type: 'green', by: 'runner', attempt, tree, ...run, changed, outOfScope, testsChanged, proven,
      ...(response && { response }), ...(why && { summary: why }) });
    note(`green ${proven ? 'proven' : `NOT proven: ${why}`} (exit code ${run.exitCode ?? 'none'}; log ${run.log})`);
    if (proven) return 0;
    if (testsChanged.length) return escalate(ctx, task, 'tests-changed', why);
    if (attempt >= limits(ctx.plan).maxAttempts) return escalate(ctx, task, outOfScope.length ? 'out-of-scope' : 'green-unproven', why);
    return 1;
  },

  review({ pos: [file, id, reply], opts }) {
    const ctx = load(file, opts);
    const { task, s, kind } = forRun(ctx, id);
    if (kind === 'plan') throw new Usage(`${id} is a plan task; use child`);
    if (s.status !== 'green') throw new Usage(`${id} is ${s.status}; a review needs green first`);
    if (!reply) throw new Usage('give the reviewer\'s reply file, or - for stdin');
    const since = changedByRoles(ctx, task, s.greenTree, ctx.snap());
    if (since.length) throw new Usage(`files changed since green (${since.join(', ')}); run green again before the review. Keep replies out of the checkout: pass them on stdin (-) or save them under .hangar/`);
    const tree = s.greenTree;
    const block = extractBlock(readInput(reply), 'hangar-verdict');
    const errors = block.error ? [block.error] : checkVerdict(block.value);
    if (errors.length) {
      errors.forEach((e) => note(`error: ${e}`));
      throw new Usage('ask the reviewer once to fix its verdict block');
    }
    const round = s.rounds + 1;
    const verdict = numberFindings(block.value, id, round);
    record(ctx, task, { type: 'review', by: 'reviewer', round, tree, verdict });
    const allowedRounds = limits(ctx.plan).maxReviewRounds + s.grantedRounds;
    note(`review round ${round}/${allowedRounds}: ${verdict.verdict}`);
    if (verdict.verdict === 'approve') return 0;
    if (round >= allowedRounds) {
      const open = verdict.findings.filter((f) => BLOCKING.includes(f.severity)).map((f) => f.id);
      return escalate(ctx, task, 'rounds-exhausted', `${round} review rounds used; open findings ${open.join(', ')}`);
    }
    return 1;
  },

  escalate({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task, s } = forRun(ctx, id);
    if (!REASONS.includes(opts.reason)) throw new Usage(`--reason one of ${REASONS.join(', ')}`);
    if (!isStr(opts.summary)) throw new Usage('--summary is required');
    if (['done', 'skipped', 'escalated'].includes(s.status)) throw new Usage(`${id} is ${s.status}`);
    return escalate(ctx, task, opts.reason, opts.summary, opts.question);
  },

  child({ pos: [file, id], opts }) {
    const ctx = load(file, opts);
    const { task, s, kind } = forRun(ctx, id);
    if (kind !== 'plan') throw new Usage(`${id} is not a plan task`);
    if (!['pending', 'started'].includes(s.status)) throw new Usage(`${id} is ${s.status}`);
    const child = load(path.resolve(path.dirname(ctx.planFile), task.plan), opts);
    if (child.plan.status !== 'approved') {
      if (s.status === 'pending') record(ctx, task, { type: 'start', by: 'runner', tree: null });
      return escalate(ctx, task, 'child-unapproved', `${task.plan} is ${child.plan.status}`);
    }
    const run = runStatus(child.plan, child.state);
    if (run !== 'done') {
      note(`${task.plan} is ${run}; build it first`);
      return 1;
    }
    if (s.status === 'pending') record(ctx, task, { type: 'start', by: 'runner', tree: null });
    record(ctx, task, { type: 'child', by: 'runner', plan: task.plan, childDigest: child.plan.approval.digest, run });
    note(`${id} done: ${task.plan} is done`);
    return 0;
  },

  async checks({ pos: [file], opts }) {
    const ctx = load(file, opts);
    if (ctx.plan.status !== 'approved') throw new Usage('only an approved plan runs');
    const open = [...ctx.state.tasks.values()].filter((s) => !['done', 'skipped'].includes(s.status));
    if (open.length) throw new Usage(`tasks not finished: ${open.map((s) => `${s.id} (${s.status})`).join(', ')}`);
    let failed = 0;
    for (const [i, c] of (ctx.plan.checks ?? []).entries()) {
      const name = c.name ?? `checks[${i}]`;
      const log = path.join(runDir(ctx.root), ctx.plan.id, `check-${i + 1}-${ctx.events.length + 1 + i}.log`);
      const { tree, run } = await runAndWatch(ctx, c.command, { cwd: c.cwd ?? '.', timeoutSeconds: c.timeoutSeconds ?? 600, log });
      const proven = run.exitCode === 0;
      if (!proven) failed++;
      const full = appendEvent(ctx.log, { type: 'check', by: 'runner', revision: ctx.plan.revision, digest: ctx.plan.approval.digest, name,
        ...run, tree, proven, ...(!proven && { reason: 'check-failed' }) });
      pinTree(ctx.root, ctx.plan.id, String(full.seq), tree);
      pinTree(ctx.root, ctx.plan.id, `${full.seq}-after`, run.after);
      note(`check ${name}: ${proven ? 'passed' : `FAILED (exit code ${run.exitCode ?? 'none'})`}`);
    }
    if (failed) return 1;
    note(`${ctx.plan.id} is done; released ${unpinPlan(ctx.root, ctx.plan.id)} pinned snapshot(s)`);
    return 0;
  },

  async release({ pos: [file], opts }) {
    const ctx = load(file, opts);
    const run = runStatus(ctx.plan, ctx.state);
    // Releasing a plan that may still run breaks its diffs once git gc runs: a person decides that. A plan
    // counts as abandoned only when the log says so (hangar.mjs abandon), not because its file says so.
    let by = 'runner';
    if (!ctx.state.abandoned && run !== 'done') {
      requireTerminal(`release on a plan that is ${run} and not abandoned`);
      if (!isStr(opts.by)) throw new Usage('--by <your name>');
      if (!(await confirm(`${ctx.plan.id} is ${run}; its diffs break once git gc runs. Type the plan id to release anyway: `, ctx.plan.id))) return 1;
      by = opts.by;
    }
    const n = unpinPlan(ctx.root, ctx.plan.id);
    appendEvent(ctx.log, { type: 'release', by, run, refs: n });
    note(`${ctx.plan.id}: released ${n} pinned snapshot(s)`);
    return 0;
  },

  async abandon({ pos: [file], opts }) {
    requireTerminal('abandon');
    if (!isStr(opts.by)) throw new Usage('--by <your name>');
    const ctx = load(file, opts);
    if (ctx.state.abandoned) throw new Usage(`${ctx.plan.id} is already abandoned (#${ctx.state.abandoned.seq})`);
    note(`${ctx.plan.title}: ${ctx.plan.id} revision ${ctx.plan.revision}, run ${runStatus(ctx.plan, ctx.state)}.`);
    note('An abandoned plan never runs again, even if its file is edited back; a new plan id starts over.');
    if (!(await confirm(`Type the plan id (${ctx.plan.id}) to abandon it as ${opts.by}: `, ctx.plan.id))) return 1;
    const { approval, ...rest } = ctx.plan;
    writePlanFile(ctx.planFile, { ...rest, status: 'abandoned' });
    appendEvent(ctx.log, { type: 'abandon', by: opts.by, revision: ctx.plan.revision, ...(opts.note && { summary: opts.note }) });
    note(`abandoned: ${file}. Run release to drop its pinned snapshots.`);
    return 0;
  },

  async 'repair-head'({ pos: [file], opts }) {
    requireTerminal('repair-head');
    if (!isStr(opts.by)) throw new Usage('--by <your name>');
    if (!file) throw new Usage('give the plan file');
    const { plan, errors } = checkPlanFile(file);
    if (errors.length) throw new Usage(`${file}: ${errors.length} error(s); run check`);
    const log = runLogPath(projectRoot(path.dirname(path.resolve(file))), plan.id);
    try {
      readEvents(log);
      throw new Usage(`${log} and its head agree; nothing to repair`);
    } catch (e) {
      if (e instanceof Usage) throw e;
      note(`${e.message}`);
    }
    const events = readEvents(log, { checkHead: false }); // still refuses a broken chain
    const last = events.at(-1);
    note(`The log has ${events.length} event(s); the last is #${last?.seq} ${last?.type} ${last?.task ?? ''} at ${last?.at}.`);
    note('Repair only if you know no event after it was removed: the head is what shows a removed last event.');
    if (!(await confirm(`Type the plan id (${plan.id}) to rewrite the head as ${opts.by}: `, plan.id))) return 1;
    const e = repairHead(log, { by: opts.by, summary: opts.note ?? 'head rewritten from the log' });
    note(`repaired: recorded #${e.seq} repair`);
    return 0;
  },

  async approve({ pos: [file], opts }) {
    requireTerminal('approve');
    if (!isStr(opts.by)) throw new Usage('--by <your name>');
    const ctx = load(file, opts);
    if (ctx.plan.status !== 'draft') throw new Usage(`the plan is "${ctx.plan.status}"; only a draft is approved`);
    const open = (ctx.plan.decisions ?? []).filter((d) => d.status === 'open');
    if (open.length) throw new Usage(`answer the open decisions first: ${open.map((d) => d.id).join(', ')}`);
    const digest = planDigest(ctx.plan);
    const files = infraFiles(ctx.root);
    note(approvalSummary(ctx.plan, digest, { files, root: ctx.root }));
    const refused = infraRefusals(ctx.plan, files);
    if (refused.length) {
      note(`not approved: the runner would refuse ${refused.join('; ')}. Change these commands first`);
      return 1;
    }
    if (!(await confirm(`Type the plan id (${ctx.plan.id}) to approve it as ${opts.by}: `, ctx.plan.id))) return 1;
    const approved = { ...ctx.plan, status: 'approved', approval: { by: opts.by, at: now(), revision: ctx.plan.revision, digest } };
    writePlanFile(ctx.planFile, approved);
    note(`approved: ${file}`);
    return 0;
  },

  async intervene({ pos: [file, id], opts }) {
    requireTerminal('intervene');
    const ctx = load(file, opts);
    const { task, s } = forRun(ctx, id);
    if (s.status !== 'escalated') throw new Usage(`${id} is ${s.status}; a person intervenes on an escalated task`);
    if (!isStr(opts.by)) throw new Usage('--by <your name>');
    if (!ACTIONS.includes(opts.action)) throw new Usage(`--action one of ${ACTIONS.join(', ')}`);
    const grantRounds = opts.grant === undefined ? 0 : Number(opts.grant);
    if (!(Number.isInteger(grantRounds) && grantRounds >= 0 && grantRounds <= 3)) throw new Usage('--grant 0–3');
    const iv = { id: `${id}.I${s.interventions.length + 1}`, at: now(), by: opts.by, action: opts.action,
      ...(opts.note && { note: opts.note }), ...(grantRounds && { grantRounds }) };
    if (opts.override) {
      iv.overrides = opts.override.split(',').filter(Boolean);
      const errors = checkOverrides(ctx.events, id, iv.overrides);
      if (errors.length) throw new Usage(errors.join('; '));
    }
    if (opts.action === 'accept-owner' && !s.greenTree) throw new Usage('accept-owner needs a green run to accept');
    if (opts.action === 'reassign') {
      const m = /^(tester|owner|reviewer)=([^:]+)(?::(.+))?$/.exec(opts.reassign ?? '');
      if (!m) throw new Usage('--reassign role=agent[:model]');
      iv.reassign = { [m[1]]: { agent: m[2], ...(m[3] && { model: m[3] }) } };
    }
    if (opts.action === 'split') {
      const into = (opts.split ?? '').split(',').filter(Boolean);
      const bad = into.filter((t) => ctx.plan.tasks.find((x) => x.id === t)?.splitFrom !== id);
      if (!into.length || bad.length) throw new Usage(`--split names tasks whose splitFrom is ${id} (replan first)${bad.length ? `; not: ${bad.join(', ')}` : ''}`);
      iv.splitInto = into;
    }
    const rework = ['side-with-reviewer', 'guidance', 'reassign'].includes(opts.action) && s.rounds > 0;
    if (rework && s.rounds >= limits(ctx.plan).maxReviewRounds + s.grantedRounds + grantRounds) {
      throw new Usage(`no review rounds left (${s.rounds} used): add --grant 1 or more`);
    }
    if (!(await confirm(`Record "${opts.action}" on ${id} as ${opts.by}? Type yes: `, 'yes'))) return 1;
    record(ctx, task, { type: 'intervene', by: opts.by, intervention: iv });
    note(`${id}: ${opts.action} recorded`);
    return 0;
  },
};

// ---------------------------------------------------------------- helpers

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

/** What a person authorizes by approving: above all, every command the runner will execute. */
/** The commands of a plan that the runner's direct-call rule would refuse, for a project with these Terraform files. */
export function infraRefusals(plan, files = []) {
  const infra = isInfraPlan(plan);
  const all = [...plan.tasks.filter((t) => t.test).map((t) => [`${t.id} test`, t.test.command]), ...(plan.checks ?? []).map((c, i) => [`check ${c.name ?? i}`, c.command])];
  return all.filter(([, c]) => commandShape(c, { infra, files })).map(([n]) => n);
}

export function approvalSummary(plan, digest, { files = [], root } = {}) {
  const cmd = (c) => `${c.command}${c.cwd ? `   (in ${c.cwd})` : ''}`;
  const infra = isInfraPlan(plan) || files.length > 0;
  // In an infrastructure plan, say for each command what the runner will do with it.
  const guard = (c) => {
    if (!infra && !infraInvocations(c.command).length) return '';
    const shape = commandShape(c.command, { infra: isInfraPlan(plan), files });
    if (shape) return `\n      REFUSED by the runner: ${shape}`;
    const subs = infraInvocations(c.command).map((i) => i.sub);
    const tool = root ? resolveTool(c.command, { root, cwd: path.join(root, c.cwd ?? '.') }) : {};
    const where = tool.program ? `\n      runs ${tool.program}` : tool.error ? `\n      REFUSED by the runner: ${tool.error}` : '';
    return where + (subs.includes('test')
      ? '\n      guarded: runs only if its test files are plan-only with every provider mocked (checked before each run), without cloud credentials'
      : `\n      guarded: ${subs.join(', ')} only, without cloud credentials`);
  };
  const lines = [`${plan.title}`, `  ${plan.id} revision ${plan.revision}, ${plan.tasks.length} task(s), ${digest}`, '',
    ...(infra ? [`INFRASTRUCTURE PLAN: ${files.length && !isInfraPlan(plan) ? `the project holds Terraform code (${files.join(', ')}).` : 'it changes Terraform code.'}`, 'The runner runs only direct, guarded terraform or tofu',
      'commands, never apply, and runs every command without cloud credentials. It cannot stop a test that a person', 'later runs by hand.', ''] : []),
    'Approving lets the runner execute these commands in this checkout:'];
  for (const t of plan.tasks) {
    if (t.test) lines.push(`  ${t.id} test:  ${cmd(t.test)}${guard(t.test)}`);
    if (t.kind === 'plan') lines.push(`  ${t.id} child plan: ${t.plan} (approved on its own)`);
  }
  for (const [i, c] of (plan.checks ?? []).entries()) lines.push(`  check ${c.name ?? `checks[${i}]`}:  ${cmd(c)}${guard(c)}`);
  const writes = plan.tasks.filter((t) => t.files).map((t) => `  ${t.id} (${t.owner}): ${[...t.files, ...(t.testFiles ?? [])].join(', ')}`);
  const outputs = [...DEFAULT_OUTPUTS, ...(plan.outputs ?? []).map((g) => `${g} (this plan)`)];
  const warn = plan.outputs?.length
    ? ['', `CHECK: this plan adds output folders (${plan.outputs.map((g) => g.split('/')[0] + '/').join(', ')}). Files a run writes there`,
      'are not seen as changes, so none of them may be a folder the build or test runner loads files from',
      '(a Makefile include, jest roots, vitest include or setupFiles, pytest rootdir, tsconfig include).']
    : [];
  return [...lines, '', 'and lets the roles change:', ...writes, '',
    'Files the runs may create without that counting as a change (output):', ...outputs.map((g) => `  ${g}`), ...warn].join('\n');
}

function requireTerminal(command) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Usage(`${command} is for a person at an interactive terminal; an agent must not run it. Ask the person to run it, or to use Agent Hangar.`);
  }
}

async function confirm(question, expected) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await rl.question(question)).trim();
  rl.close();
  if (answer !== expected) note('not confirmed; nothing changed');
  return answer === expected;
}

function tail(root, rel, lines = 40) {
  if (!rel) return '';
  try {
    return readFileSync(path.join(root, rel), 'utf8').split('\n').slice(-lines).join('\n').trim();
  } catch {
    return '';
  }
}

function brief(ctx, task, s, role) {
  const kind = task.kind ?? 'code';
  const lastOf = (type) => ctx.events.filter((e) => e.task === task.id && e.type === type).at(-1);
  const red = lastOf('red');
  const green = lastOf('green');
  const parts = [
    `# ${task.id}: ${task.title} (${role})`,
    `Plan: ${ctx.plan.title} (${ctx.planRel}, revision ${ctx.plan.revision}). Goal: ${ctx.plan.goal}`,
    `Project root: ${ctx.root}`,
    task.description ? `\n${task.description}` : '',
    kind === 'code' ? `\n## Acceptance\n${task.acceptance.map((a) => `- ${a.id}: ${a.criterion}`).join('\n')}` : '',
    `\n## Test command\n\`${task.test.command}\`${task.test.cwd ? ` (in ${task.test.cwd})` : ''}`,
  ];
  if (role === 'tester' || role === 'owner') parts.push(tryText(ctx, task));
  if (role === 'tester') {
    parts.push(`\n## You may change only\n${task.testFiles.map((f) => `- ${f}`).join('\n')}`,
      '\nWrite tests that fail now for the missing behaviour. Do not change any other file. Report each test as `path::name` with its acceptance id.');
    if (s.status === 'rework') parts.push(findingsText(s, 'Review findings about the tests'));
  }
  if (role === 'owner') {
    parts.push(`\n## You may change only\n${task.files.map((f) => `- ${f}`).join('\n')}`);
    if (kind === 'code') parts.push(`\nThese test files are fixed; never change them:\n${task.testFiles.map((f) => `- ${f}`).join('\n')}`);
    if (red) parts.push(`\n## Failing run (red)\n\`\`\`\n${tail(ctx.root, red.log)}\n\`\`\``);
    if (green && !green.proven) parts.push(`\n## Your last run (${green.summary})\n\`\`\`\n${tail(ctx.root, green.log)}\n\`\`\``);
    if (s.lastReview?.verdict === 'changes') {
      parts.push(findingsText(s, 'Review findings to address'),
        '\nEnd your reply with one ```json hangar-response block: {"responses":[{"finding":"<id>","action":"fixed|disputed","note":"…","evidence":"…"}]}, one entry per blocker or major finding.');
    }
  }
  if (role === 'reviewer') {
    parts.push(`\nWrite set: ${task.files.join(', ')}${kind === 'code' ? `; tests: ${task.testFiles.join(', ')}` : ''}`);
    if (red) parts.push(`\n## Red run (exit code ${red.exitCode}${reportText(red)}) — did the tests fail for the right reason?\n\`\`\`\n${tail(ctx.root, red.log)}\n\`\`\``);
    if (green) parts.push(`\n## Green run (exit code ${green.exitCode}, by the runner${reportText(green)})\n\`\`\`\n${tail(ctx.root, green.log, 15)}\n\`\`\``);
    if (green?.response) parts.push(`\n## Developer's response to round ${s.rounds}\n${green.response.responses.map((r) => `- ${r.finding}: ${r.action} — ${r.note}${r.evidence ? ` (${r.evidence})` : ''}`).join('\n')}`);
    const output = runOutput(ctx, task);
    if (s.base && s.greenTree) parts.push(`\n## Diff since the task started\n\`\`\`diff\n${diff(ctx.root, s.base, s.greenTree, { exclude: output })}\`\`\``);
    if (task.test?.report && s.base && s.greenTree) {
      parts.push(`\n## The report is written by the run itself\nRed and green are proven from the JUnit report the test command writes, so code under test could write a fake one. Check that no source file in the diff writes report files${task.test.report.path ? ` or into ${task.test.report.path}` : ''}, calls process.exit (or System.exit, os._exit), or otherwise ends the run early or changes how tests are reported.`);
    }
    if (s.base && s.greenTree && output.length) {
      parts.push(`\n## Files the test runs wrote\nLeft out of the scope checks because only the runs wrote them. Check that they are output and nothing else:\n\`\`\`diff\n${diff(ctx.root, s.base, green?.after ?? s.greenTree, { only: output })}\`\`\``);
    }
    const lastReview = ctx.events.filter((e) => e.task === task.id && e.type === 'review').at(-1);
    if (kind === 'code' && lastReview && s.greenTree && s.greenTree !== lastReview.tree) {
      const tests = diff(ctx.root, lastReview.tree, s.greenTree, { only: task.testFiles });
      if (tests.trim()) parts.push(`\n## Test changes since your last review\nA test change alone proves red in rework, so check that no test got weaker:\n\`\`\`diff\n${tests}\`\`\``);
    }
    parts.push(`\nThis is review round ${s.rounds + 1} of ${limits(ctx.plan).maxReviewRounds + s.grantedRounds}. End your reply with one \`\`\`json hangar-verdict block.`);
  }
  for (const iv of s.interventions.filter((i) => i.note)) parts.push(`\n## Guidance from ${iv.by}\n${iv.note}`);
  return parts.filter(Boolean).join('\n');
}

/**
 * The exact command a tester or developer runs the task's tests with: this script by its path from the project
 * root (what roles start in, and what an allowlist entry such as `Bash(node .claude/skills/hangar-plan/scripts/hangar.mjs *)`
 * names), then the plan file and the task. Absolute only when the script is outside the project (a user install).
 */
export function tryCommand(root, planRel, taskId, script = fileURLToPath(import.meta.url)) {
  // Both resolved the same way: Windows can spell one path short (RUNNER~1) and the other long, macOS /var and
  // /private/var, and a plain relative() would then call the script outside the project.
  const real = (f) => { try { return realpathSync.native(f); } catch { return path.resolve(f); } };
  const rel = path.relative(real(root), real(script));
  const where = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : script;
  const q = (s) => (/^[\w./:@%+=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
  return `node ${q(where)} try ${q(planRel)} ${q(taskId)}`;
}

function tryText(ctx, task) {
  return `\n## Run the tests
From the project root, copy this command exactly:
\`${tryCommand(ctx.root, ctx.planRel, task.id)}\`
It runs the test command above as red and green will (with \`{report}\` inside the project) and records nothing. Never search for hangar.mjs, and do not run the test command another way: it may not be allowed.`;
}

/** What a run's report says, for a brief: how many tests ran and how they ended. */
function reportText(e) {
  const r = e.report;
  if (!r) return '';
  if (r.refused) return `; report refused: ${r.refused}`;
  if (!r.files) return '; no JUnit report';
  const fileLevel = r.failed + r.errors - (r.tests - r.passed - r.skipped);
  const whole = fileLevel > 0 ? `, ${fileLevel} whole test file${fileLevel > 1 ? 's' : ''} failed to load` : '';
  return `; report: ${r.tests} test(s) ran${r.tests ? `: ${r.passed} passed, ${r.failed + r.errors - Math.max(fileLevel, 0)} failed, ${r.skipped} skipped` : ''}${whole}${e.redKind === 'compile' ? '; compile-only red' : ''}${r.located === false && r.tests ? '; tests matched by name only (the report names no file or class)' : ''}`;
}

function findingsText(s, title) {
  const f = s.lastReview?.findings ?? [];
  const overridden = new Map(s.interventions.flatMap((iv) => (iv.overrides ?? []).map((id) => [id, iv.by])));
  return `\n## ${title}\n${f.map((x) => `- ${x.id} [${x.severity}] ${x.issue} — ${x.evidence}${x.fix ? ` Fix: ${x.fix}` : ''}${overridden.has(x.id) ? ` (overridden by ${overridden.get(x.id)}: no answer needed)` : ''}`).join('\n')}`;
}

export async function main(argv) {
  const [cmd = 'help', ...rest] = argv;
  const fn = commands[cmd === '--help' || cmd === '-h' ? 'help' : cmd];
  try {
    if (!fn) throw new Usage(`unknown command "${cmd}"; run help`);
    return await fn(parse(rest));
  } catch (e) {
    note(`hangar: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
