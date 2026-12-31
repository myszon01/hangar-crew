import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkPlan } from '../packs/crew-core/skills/hangar-plan/scripts/plan.mjs';
import { REPORT_LIMITS, caseId, parseJUnit, readReports } from '../packs/crew-core/skills/hangar-plan/scripts/report.mjs';
import { GREET_TEST, NODE_TEST, REPORT, approved, cleanup, demoPlan, hangar, planMarkdown, repo } from './helpers.js';

after(cleanup);
const PLAN = '.hangar/plans/greeting.md';
const readLog = (dir) => readFileSync(path.join(dir, '.hangar/runs/greeting.jsonl'), 'utf8');
const lastEvent = (dir, type) => readLog(dir).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === type).at(-1);

// ---------------------------------------------------------------- fixtures, as each runner writes them

const SUREFIRE = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" name="ex.GreeterTest" time="0.04" tests="2" errors="0" skipped="0" failures="1">
  <properties><property name="java.version" value="21"/></properties>
  <testcase name="greetsByName" classname="ex.GreeterTest" time="0.02">
    <failure message="expected: &lt;Hello, Ada&gt; but was: &lt;wrong&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: <testcase name="fake"/>]]></failure>
    <system-out><![CDATA[]]></system-out>
  </testcase>
  <testcase name="greetsNobody" classname="ex.GreeterTest$Nested" time="0.001"/>
</testsuite>`;

const GRADLE = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="ex.GreeterTest" tests="2" skipped="1" failures="0" errors="0" timestamp="2026-12-30T21:00:00" hostname="vm" time="0.02">
  <properties/>
  <testcase name="greetsByName()" classname="ex.GreeterTest" time="0.01"/>
  <testcase name="later()" classname="ex.GreeterTest" time="0.0"><skipped/></testcase>
  <system-out><![CDATA[]]></system-out>
</testsuite>`;

const JEST_JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="jest tests" tests="2" failures="0" errors="1" time="1.2">
  <testsuite name="csv" errors="1" failures="0" skipped="0" timestamp="2026-12-30T21:00:00" time="1.1" tests="2">
    <testcase classname="csv quotes commas" name="csv quotes commas" time="0.003" file="src/export/csv.test.ts"/>
    <testcase classname="csv empty table" name="csv empty table" time="0.001" file="src/export/csv.test.ts">
      <error message="TypeError: toCsv is not a function"/>
    </testcase>
  </testsuite>
</testsuites>`;

const VITEST = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="1" failures="1" errors="0" time="0.5">
    <testsuite name="src/export/csv.test.ts" timestamp="2026-12-30T21:00:00" hostname="vm" tests="1" failures="1" errors="0" skipped="0" time="0.01">
        <testcase classname="src/export/csv.test.ts" name="toCsv &gt; T1.A1 quotes commas" time="0.004">
            <failure message="expected 'a,b' to be '&quot;a,b&quot;'" type="AssertionError">AssertionError: expected</failure>
        </testcase>
    </testsuite>
</testsuites>`;

const NODE = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="T1.A1 greets by name" time="0.001" classname="test" failure="x">
		<failure type="testCodeFailure" message="x">boom</failure>
	</testcase>
	<testsuite name="grp" time="0.001" disabled="0" errors="0" tests="1" failures="0" skipped="0" hostname="vm">
		<testcase name="inner" time="0.0008" classname="test"/>
	</testsuite>
	<!-- tests 2 -->
</testsuites>`;

// Node 24 and later name the file on every case, and on the case for a whole file that could not load.
const NODE24 = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="T1.A1 greets by name" time="0.001" classname="test" file="ROOT/test/greet.test.mjs"><failure/></testcase>
	<testcase name="other" time="0.001" classname="test" file="ROOT/test/other.test.mjs"/>
</testsuites>`;
const NODE24_FILE = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="test/greet.test.mjs" time="0.03" classname="test" file="ROOT/test/greet.test.mjs" failure="test failed"><failure/></testcase>
</testsuites>`;

const NODE_NOTHING_RAN = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="test/greet.test.mjs" time="0.03" classname="test"/>
	<!-- tests 1 -->
</testsuites>`;

function reportDir(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hangar-report-'));
  for (const [name, xml] of Object.entries(files)) writeFileSync(path.join(dir, name), xml);
  return dir;
}

test('JUnit reports from Surefire, Gradle, jest-junit, vitest and node:test are read the same way', () => {
  const s = parseJUnit(SUREFIRE);
  assert.deepEqual(s.map((c) => [c.classname, c.name, c.status]), [['ex.GreeterTest', 'greetsByName', 'failed'], ['ex.GreeterTest$Nested', 'greetsNobody', 'passed']],
    'CDATA that looks like a <testcase> is not one');
  assert.deepEqual(parseJUnit(GRADLE).map((c) => c.status), ['passed', 'skipped']);
  assert.deepEqual(parseJUnit(JEST_JUNIT).map((c) => [c.file, c.status]), [['src/export/csv.test.ts', 'passed'], ['src/export/csv.test.ts', 'error']]);
  const v = parseJUnit(VITEST);
  assert.equal(v[0].name, 'toCsv > T1.A1 quotes commas', 'entities are decoded');
  assert.equal(caseId(v[0]), 'src/export/csv.test.ts › src/export/csv.test.ts › toCsv > T1.A1 quotes commas');
  assert.deepEqual(parseJUnit(NODE).map(caseId), ['test › T1.A1 greets by name', 'grp › test › inner']);
  assert.throws(() => parseJUnit('<html/>'), /not a JUnit report/);
});

test('test cases map to testFiles by file, suite name or Java class; node:test has no locations', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hangar-root-'));
  try {
    const java = readReports(reportDir({ 'TEST-ex.GreeterTest.xml': SUREFIRE }), { root, testFiles: ['src/test/java/ex/GreeterTest.java'] });
    assert.equal(java.located, true);
    assert.deepEqual(java.summary, { tests: 2, passed: 1, failed: 1, errors: 0, skipped: 0, testFilesPassed: 1, testFilesFailed: 1 });
    assert.match(java.sha256, /^sha256:[0-9a-f]{64}$/);
    const other = readReports(reportDir({ 'a.xml': SUREFIRE }), { root, testFiles: ['src/test/java/ex/OtherTest.java'] });
    assert.equal(other.summary.testFilesFailed, 0, 'a class that is not in testFiles does not map');
    const ts = readReports(reportDir({ 'j.xml': JEST_JUNIT, 'v.xml': VITEST }), { root, testFiles: ['src/export/csv.test.ts'] });
    assert.deepEqual([ts.summary.testFilesPassed, ts.summary.testFilesFailed], [1, 2]);
    const cwd = readReports(reportDir({ 'v.xml': VITEST.replaceAll('src/export/', '') }), { root, cwd: path.join(root, 'src/export'), testFiles: ['src/export/csv.test.ts'] });
    assert.equal(cwd.summary.testFilesFailed, 1, 'paths are relative to the task cwd');
    const node = readReports(reportDir({ 'junit.xml': NODE }), { root, testFiles: ['test/greet.test.mjs'] });
    assert.equal(node.located, false);
    assert.deepEqual([node.summary.tests, node.summary.failed, node.summary.passed], [2, 1, 1]);
    const nothing = readReports(reportDir({ 'junit.xml': NODE_NOTHING_RAN }), { root, testFiles: ['test/greet.test.mjs'] });
    assert.deepEqual([nothing.summary.tests, nothing.summary.passed, nothing.cases[0].fileLevel], [0, 0, true],
      'a whole file reported as one case is no test');
    const n24 = readReports(reportDir({ 'j.xml': NODE24.replaceAll('ROOT', root) }), { root, testFiles: ['test/greet.test.mjs'] });
    assert.equal(n24.located, true, 'Node 24 names the file');
    assert.deepEqual([n24.summary.testFilesFailed, n24.summary.testFilesPassed], [1, 0], 'other.test.mjs is not in testFiles');
    const n24file = readReports(reportDir({ 'j.xml': NODE24_FILE.replaceAll('ROOT', root) }), { root, testFiles: ['test/greet.test.mjs'] });
    assert.deepEqual([n24file.cases[0].fileLevel, n24file.summary.tests, n24file.summary.testFilesFailed], [true, 0, 1],
      'a whole file that failed to load is a failure from testFiles, but no test');
    const empty = readReports(reportDir({}), { root, testFiles: [] });
    assert.deepEqual([empty.files, empty.sha256], [[], null]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- end to end

function setup(plan) {
  const r = repo();
  r.write(PLAN, planMarkdown(approved(plan)));
  return r;
}

test('vacuous green: a filter that matches nothing passes, and is not green', () => {
  // The tester's test fails at red (greet does not exist yet). The developer cannot touch the command, but a
  // plan can carry a filter that matches no test: node:test then exits 0 having run nothing.
  const plan = demoPlan();
  plan.tasks[0].test.command = NODE_TEST.replace('--test ', '--test --test-name-pattern="nothing matches this" ');
  const { dir, write } = setup(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', GREET_TEST);
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastEvent(dir, 'red').redKind, 'assertion', 'the file could not load: a file-level failure from testFiles');
  write('src/greet.mjs', "export const greet = () => 'wrong';\n");
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /green NOT proven: the report shows no test (from testFiles )?that ran and passed \(0 test\(s\), 0 skipped\): the command ran nothing/);
  const green = lastEvent(dir, 'green');
  assert.equal(green.exitCode, 0, 'the command itself passed');
  assert.equal(green.report.tests, 0);
});

// A fake test runner, so a test controls exactly what the report says. It reads the cases from the test file
// (the tester's) and, once it exists, from the source file (the developer's), and exits as they say.
const RUNNER = `const fs = require('fs');
const dir = process.argv[2];
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').split('//')[1]); } catch { return null; } };
const spec = read('src/greet.mjs') ?? read('test/greet.test.mjs') ?? { exit: 1, cases: [] };
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const where = spec.nofile ? 'classname="test"' : 'classname="t" file="test/greet.test.mjs"';
const body = spec.cases.map((c) => '<testcase ' + where + ' name="' + esc(c.name) + '">'
  + (c.status === 'failed' ? '<failure/>' : c.status === 'skipped' ? '<skipped/>' : '') + '</testcase>').join('');
if (spec.report !== false) fs.writeFileSync(dir + '/junit.xml', '<testsuites><testsuite name="s">' + body + '</testsuite></testsuites>');
for (let i = 0; i < (spec.many ?? 0); i++) fs.writeFileSync(dir + '/extra-' + i + '.xml', '<testsuite/>');
process.exit(spec.exit);
`;
const spec = (exit, cases, extra = {}) => `// ${JSON.stringify({ exit, cases, ...extra })}\n`;

function fakePlan(files = ['src/greet.mjs']) {
  const plan = demoPlan({ limits: { maxAttempts: 5 } });
  plan.tasks[0].files = files;
  plan.tasks[0].test = { command: 'node runner.cjs "{report}"', report: REPORT };
  return plan;
}

function fakeRepo(plan = fakePlan()) {
  const r = setup(plan);
  r.write('runner.cjs', RUNNER);
  r.git('add', 'runner.cjs');
  r.git('commit', '-qm', 'runner');
  return r;
}

test('green needs every test that failed at red to run and pass, none failing, and one from testFiles', () => {
  const { dir, write } = fakeRepo();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }, { name: 'b', status: 'failed' }]));
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lastEvent(dir, 'red').failedTests, ['s › t › a', 's › t › b']);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }]));
  assert.match(hangar(dir, 'green', PLAN, 'T1').stderr, /test\(s\) that failed at red did not run and pass: s › t › b/);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }, { name: 'b', status: 'skipped' }]));
  assert.match(hangar(dir, 'green', PLAN, 'T1').stderr, /did not run and pass: s › t › b/, 'a skipped test did not pass');
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }, { name: 'b', status: 'passed' }, { name: 'c', status: 'failed' }]));
  assert.match(hangar(dir, 'green', PLAN, 'T1').stderr, /the report shows 1 failing test\(s\) although the command passed/);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }, { name: 'b', status: 'passed' }]));
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
});

test('red needs a failing test from testFiles, or a compile-only failure for a brand-new file', () => {
  // Failing for another reason: the command fails, but every test passed.
  let { dir, write } = fakeRepo();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'passed' }]));
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the report shows no failing test from testFiles: the command failed for another reason/);
  // No test ran and no report, but the task creates src/greet.mjs: a compile-only red, recorded as such.
  write('test/greet.test.mjs', spec(1, [], { report: false }));
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /recorded as a compile-only red/);
  assert.equal(lastEvent(dir, 'red').redKind, 'compile');
  // The same run for a task whose files all exist already proves nothing.
  ({ dir, write } = fakeRepo(fakePlan(['README.md'])));
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [], { report: false }));
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the run wrote no JUnit report, and the task creates no new file/);
});

test('green without a report is not proven; the reviewer sees the counts of both runs', () => {
  const { dir, write } = fakeRepo();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }], { report: false }));
  let r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the run wrote no JUnit report, so nothing shows the tests ran\. Configure the test command/);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }, { name: 'later', status: 'skipped' }]));
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  const { report } = lastEvent(dir, 'green');
  assert.deepEqual({ ...report, sha256: undefined }, { files: 1, sha256: undefined, located: true, tests: 2, passed: 1, failed: 0, errors: 0, skipped: 1, testFilesPassed: 1, testFilesFailed: 0 });
  const brief = hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout;
  assert.match(brief, /## Red run \(exit code 1; report: 1 test\(s\) ran: 0 passed, 1 failed, 0 skipped\)/);
  assert.match(brief, /## Green run \(exit code 0, by the runner; report: 2 test\(s\) ran: 1 passed, 0 failed, 1 skipped\)/);
});

test('report.path must be ignored by git and hold no tracked file; old XML in it is removed before each run', () => {
  const plan = fakePlan();
  plan.tasks[0].test = { command: 'node runner.cjs ignored/reports', report: { format: 'junit', path: 'ignored/reports' } };
  let { dir, write, git } = fakeRepo(plan);
  hangar(dir, 'start', PLAN, 'T1');
  write('ignored/reports/old.xml', '<testsuite><testcase classname="t" name="stale" file="test/greet.test.mjs"><failure/></testcase></testsuite>');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  assert.deepEqual(lastEvent(dir, 'red').failedTests, ['s › t › a'], 'the stale report from before the run was removed');
  const other = fakePlan();
  other.tasks[0].test = { command: 'node runner.cjs reports', report: { format: 'junit', path: 'reports' } };
  ({ dir, write, git } = fakeRepo(other));
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /test\.report\.path reports is not ignored by git/);
  write('reports/keep.xml', '<testsuite/>');
  git('add', '-f', 'reports/keep.xml');
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.match(r.stderr, /test\.report\.path reports holds tracked files/);
});

test('the plan checker requires a report for code tasks, with {report} or a path', () => {
  const errs = (test) => {
    const plan = demoPlan();
    plan.tasks[0].test = test;
    return checkPlan(plan).errors.join('\n');
  };
  assert.match(errs({ command: 'node --test x' }), /T1.*\.test\.report: required for kind "code"/);
  assert.match(errs({ command: 'node --test x', report: REPORT }), /must write its report into "\{report\}"/);
  assert.match(errs({ command: 'x "{report}"', report: { format: 'xunit' } }), /report\.format: "junit"/);
  assert.match(errs({ command: 'x "{report}"', report: { format: 'junit', path: 'build/r' } }), /either "\{report\}" in the command or report\.path/);
  assert.match(errs({ command: 'x', report: { format: 'junit', path: '../r' } }), /must stay inside the project/);
  assert.equal(errs({ command: 'x "{report}"', report: REPORT }), '');
  assert.equal(errs({ command: 'gradle test', report: { format: 'junit', path: 'build/test-results/test' } }), '');
});

test('a skipped test counts as skipped, even with a failure in it (a failing node:test todo)', () => {
  const [todo] = parseJUnit('<testsuites><testcase classname="test" name="later" file="/p/t.mjs"><skipped type="todo"/><failure message="x"/></testcase></testsuites>');
  assert.equal(todo.status, 'skipped');
  const [err] = parseJUnit('<testsuite><testcase classname="a.B" name="x"><failure/><error/></testcase></testsuite>');
  assert.equal(err.status, 'error');
});

test('reports past the size or file limits prove nothing; CDATA and comments are read in linear time', () => {
  const dir = reportDir({ 'a.xml': SUREFIRE, 'b.xml': SUREFIRE });
  assert.match(readReports(dir, { root: dir, testFiles: [], limits: { ...REPORT_LIMITS, files: 1 } }).limit, /2 report files, more than the 1/);
  assert.match(readReports(dir, { root: dir, testFiles: [], limits: { ...REPORT_LIMITS, bytes: 100 } }).limit, /bytes of reports, more than the 100/);
  assert.equal(readReports(dir, { root: dir, testFiles: [] }).limit, undefined);
  const hostile = '<testsuite>' + '<![CDATA[<!--'.repeat(200000) + '<testcase name="x"/>';
  const t = performance.now();
  assert.deepEqual(parseJUnit(hostile), [], 'an unclosed CDATA section runs to the end');
  assert.ok(performance.now() - t < 1000, `took ${performance.now() - t} ms`);

  const { dir: repoDir, write } = fakeRepo();
  hangar(repoDir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }], { many: REPORT_LIMITS.files }));
  const r = hangar(repoDir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the run wrote 1001 report files, more than the 1000 the runner reads, so it shows nothing/);
});

test('with no file or class in the report, green needs the tests that failed at red, and says so', () => {
  const { dir, write } = fakeRepo();
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }], { nofile: true }));
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  write('src/greet.mjs', spec(0, [{ name: 'unrelated', status: 'passed' }], { nofile: true }));
  let r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /tests are matched by name only, and none of the tests that failed at red passed: s › test › a/);
  write('src/greet.mjs', spec(0, [{ name: 'a', status: 'passed' }], { nofile: true }));
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastEvent(dir, 'green').report.located, false);
  const brief = hangar(dir, 'brief', PLAN, 'T1', '--role', 'reviewer').stdout;
  assert.match(brief, /tests matched by name only \(the report names no file or class\)/);
  assert.match(brief, /## The report is written by the run itself\n.*calls process\.exit/);
});

test('report.path never deletes anything but report XML, never through a link, never a dot-folder', () => {
  const withPath = (p) => { const plan = fakePlan(); plan.tasks[0].test = { command: `node runner.cjs ${p}`, report: { format: 'junit', path: p } }; return plan; };
  // The plan checker refuses the project root, dot-folders, ".." and absolute paths outright.
  for (const p of ['.', '..', '.env', '.venv/reports', 'a/../..', '/tmp/reports', 'x//y']) {
    const { errors } = checkPlan(approved(withPath(p)), { root: process.cwd() });
    assert.ok(errors.some((e) => e.includes('report.path')), `${p}: ${errors.join('; ')}`);
  }
  // A folder that holds anything else (here node_modules) is refused, and left as it was.
  let { dir, write } = fakeRepo(withPath('node_modules'));
  write('.gitignore', 'node_modules/\n');
  write('node_modules/left-pad/index.js', 'module.exports = 1;\n');
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  let r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /test\.report\.path node_modules holds left-pad, which are not test reports; the runner only ever deletes \*\.xml/);
  assert.ok(existsSync(path.join(dir, 'node_modules/left-pad/index.js')), 'nothing was deleted');
  // A path through a symbolic link is refused, so a link cannot point the deletion outside the project.
  const outside = mkdtempSync(path.join(tmpdir(), 'hangar-outside-'));
  writeFileSync(path.join(outside, 'precious.xml'), '<keep/>');
  ({ dir, write } = fakeRepo(withPath('build/reports')));
  write('.gitignore', 'build/\n');
  symlinkSync(outside, path.join(dir, 'build'));
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /goes through a symbolic link \(build\)/);
  assert.ok(existsSync(path.join(outside, 'precious.xml')));
  // The runner's own folder: old XML is removed, Surefire's .txt and Gradle's binary/ stay.
  ({ dir, write } = fakeRepo(withPath('target/surefire-reports')));
  write('.gitignore', 'target/\n');
  write('target/surefire-reports/TEST-old.xml', '<testsuite><testcase classname="t" name="stale" file="test/greet.test.mjs"><failure/></testcase></testsuite>');
  write('target/surefire-reports/old.txt', 'summary\n');
  mkdirSync(path.join(dir, 'target/surefire-reports/binary'));
  hangar(dir, 'start', PLAN, 'T1');
  write('test/greet.test.mjs', spec(1, [{ name: 'a', status: 'failed' }]));
  r = hangar(dir, 'red', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lastEvent(dir, 'red').failedTests, ['s › t › a']);
  assert.ok(!existsSync(path.join(dir, 'target/surefire-reports/TEST-old.xml')));
  assert.ok(existsSync(path.join(dir, 'target/surefire-reports/old.txt')));
});

test('with no file or class in the report and no test failing by name at red, green needs a test named for an acceptance id', () => {
  const { dir, write } = fakeRepo();
  hangar(dir, 'start', PLAN, 'T1');
  // A compile-only red: no report, and the task creates src/greet.mjs.
  write('test/greet.test.mjs', spec(1, [], { report: false }));
  assert.equal(hangar(dir, 'red', PLAN, 'T1').status, 0);
  assert.equal(lastEvent(dir, 'red').redKind, 'compile');
  // Other files' tests pass, the new file never loaded: not green.
  write('src/greet.mjs', spec(0, [{ name: 'some other test', status: 'passed' }], { nofile: true }));
  let r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no passing test is named for an acceptance criterion \(T1\.A1\), so nothing shows the task's own tests ran/);
  write('src/greet.mjs', spec(0, [{ name: 'some other test', status: 'passed' }, { name: 'T1.A1 greets by name', status: 'passed' }], { nofile: true }));
  r = hangar(dir, 'green', PLAN, 'T1');
  assert.equal(r.status, 0, r.stderr);
});
