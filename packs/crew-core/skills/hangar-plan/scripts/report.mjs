// JUnit XML test reports: what a test run actually executed. Zero dependencies: a small reader for the
// subset every runner writes (Maven Surefire and Failsafe, Gradle, jest-junit, vitest, node:test).

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENTITIES[e] ?? m;
});

function attributes(text) {
  const out = {};
  for (const m of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = unescape(m[2] ?? m[3]);
  return out;
}

/**
 * The test cases of a JUnit XML document: `{ suites, suiteFiles, classname, name, file, status }`, where status
 * is passed, failed, error or skipped. Throws on a document with no <testsuites> or <testsuite> element.
 */
/** `text` without the sections from `open` to `close` (an unclosed one runs to the end), in linear time. */
function strip(text, open, close) {
  let out = ''; let at = 0;
  for (;;) {
    const i = text.indexOf(open, at);
    if (i < 0) return out + text.slice(at);
    out += text.slice(at, i);
    const j = text.indexOf(close, i + open.length);
    if (j < 0) return out;
    at = j + close.length;
  }
}

export function parseJUnit(xml) {
  const text = strip(strip(xml, '<![CDATA[', ']]>'), '<!--', '-->');
  if (!/<testsuites?\b/.test(text)) throw new Error('not a JUnit report: no <testsuites> or <testsuite> element');
  const cases = [];
  const suites = [];
  let current = null;
  for (const m of text.matchAll(/<(\/?)(testsuites|testsuite|testcase|failure|error|skipped)\b([^>]*?)(\/?)>/g)) {
    const [, closing, tag, attrText, selfClosing] = m;
    if (tag === 'testsuite') {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attributes(attrText));
      continue;
    }
    if (tag === 'testcase') {
      if (closing) { current = null; continue; }
      const a = attributes(attrText);
      const c = {
        suites: suites.map((s) => s.name).filter(Boolean),
        suiteFiles: suites.map((s) => s.file ?? s.filepath).filter(Boolean),
        classname: a.classname ?? '', name: a.name ?? '', file: a.file ?? a.filepath ?? '', status: 'passed',
      };
      cases.push(c);
      current = selfClosing ? null : c;
      continue;
    }
    if (current && !closing) {
      // A skipped test did not count, whatever else it reports: node:test writes both <skipped type="todo">
      // and <failure> for a failing todo. Otherwise an error outranks a failure.
      const rank = { passed: 0, failed: 1, error: 2, skipped: 3 };
      const s = tag === 'failure' ? 'failed' : tag === 'error' ? 'error' : 'skipped';
      if (rank[s] > rank[current.status]) current.status = s;
    }
  }
  return cases;
}

/** A test case's id: the same test gets the same id in the red and the green run. */
export const caseId = (c) => [...c.suites, c.classname, c.name].filter(Boolean).join(' › ');

/** Every .xml file under a directory, sorted, relative to it. */
export function reportFiles(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { recursive: true }).map(String).map((f) => f.split(path.sep).join('/'))
    .filter((f) => f.endsWith('.xml') && statSync(path.join(dir, f)).isFile()).sort();
}

const posix = (p) => p.split(path.sep).join('/');
const isClassName = (s) => /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(s) && !/\.(m?[jt]sx?|cjs|cts|mts)$/.test(s);
const looksLikePath = (s) => /[\\/]/.test(s) || /\.(m?[jt]sx?|cjs|cts|mts|java|kt|py|go|rb)$/.test(s);

/**
 * Read a run's reports and say what ran. `testFiles` are the real paths (relative to the project root) of the
 * task's test files; `root` and `cwd` place the paths a report names. A case **maps** to the tests when its
 * file, its suite's file or name, or its class names one of them. A **file-level** case (node:test names a
 * whole file when it could not run its tests) maps to a file but is no test of its own. node:test before
 * Node 24 names no file at all (`classname="test"`); from Node 24 every case has a `file`.
 */
/** The most report files, and bytes in all, a run may write; past either the run proves nothing. */
export const REPORT_LIMITS = { files: 1000, bytes: 64 * 1024 * 1024 };

export function readReports(dir, { root, cwd = root, testFiles, limits = REPORT_LIMITS }) {
  const files = reportFiles(dir);
  const hash = createHash('sha256');
  const cases = [];
  const unreadable = [];
  const bytes = files.reduce((n, f) => n + statSync(path.join(dir, f)).size, 0);
  if (files.length > limits.files || bytes > limits.bytes) {
    const limit = files.length > limits.files
      ? `the run wrote ${files.length} report files, more than the ${limits.files} the runner reads`
      : `the run wrote ${bytes} bytes of reports, more than the ${limits.bytes} the runner reads`;
    return { files, sha256: null, unreadable, located: false, cases, limit, summary: { tests: 0, passed: 0, failed: 0, errors: 0, skipped: 0, testFilesPassed: 0, testFilesFailed: 0 } };
  }
  for (const f of files) {
    const xml = readFileSync(path.join(dir, f), 'utf8');
    hash.update(`${f}\0${xml}\0`);
    try { cases.push(...parseJUnit(xml)); } catch (e) { unreadable.push(`${f}: ${e.message}`); }
  }
  const stems = testFiles.map((f) => ({ f, stem: f.replace(/\.[^./]+$/, '') }));
  const toRel = (p) => {
    const s = p.replace(/^file:\/\//, '');
    if (path.isAbsolute(s)) return posix(path.relative(root, s));
    return [posix(s), posix(path.join(path.relative(root, cwd), s))];
  };
  const pathHit = (p) => [toRel(p)].flat().find((r) => testFiles.includes(r));
  const classHit = (cn) => {
    if (!isClassName(cn)) return undefined;
    const cls = cn.replace(/\$.*/, '').replaceAll('.', '/');
    return stems.find(({ stem }) => stem === cls || stem.endsWith(`/${cls}`))?.f;
  };
  let located = false;
  for (const c of cases) {
    const where = [c.file, ...c.suiteFiles, ...c.suites, c.classname].filter(Boolean);
    if (where.some((w) => looksLikePath(w) || isClassName(w))) located = true;
    c.maps = Boolean(where.map(pathHit).find(Boolean) ?? classHit(c.classname));
    // node:test names a whole file as one case when it could not load it or ran no test in it; from Node 24
    // that case also carries the same file in its `file` attribute.
    const named = pathHit(c.name);
    c.fileLevel = Boolean(named) && (!c.file || pathHit(c.file) === named) && !c.suiteFiles.length;
    if (c.fileLevel) c.maps = true;
  }
  const count = (pred) => cases.filter(pred).length;
  const bad = (c) => c.status === 'failed' || c.status === 'error';
  return {
    files, sha256: files.length ? `sha256:${hash.digest('hex')}` : null, unreadable, located, cases,
    summary: {
      tests: count((c) => !c.fileLevel), passed: count((c) => c.status === 'passed' && !c.fileLevel),
      failed: count((c) => c.status === 'failed'), errors: count((c) => c.status === 'error'),
      skipped: count((c) => c.status === 'skipped'),
      testFilesPassed: count((c) => c.maps && !c.fileLevel && c.status === 'passed'),
      testFilesFailed: count((c) => c.maps && bad(c)),
    },
  };
}
