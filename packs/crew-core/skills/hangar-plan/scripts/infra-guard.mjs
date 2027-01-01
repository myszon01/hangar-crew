// The runner's guard for infrastructure tools. A test or check command that runs Terraform or OpenTofu could
// create, change or destroy real infrastructure with the credentials of the machine it runs on, and red runs
// before any review, so prompts alone cannot stop it. Before such a command runs, the runner reads the test
// files and modules it would use and refuses unless every run is a plan against mocked providers. A small HCL
// reader does that; it fails closed: anything it cannot read is refused. Zero dependencies.
//
// Wrappers would hide Terraform from it (a script, `make test`, `sh -c`, a renamed binary, `env` or a variable
// assignment in front), so in a plan that changes Terraform code every command must be one direct terraform or
// tofu call, and in any plan a command that mentions terraform or tofu must be one.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ------------------------------------------------------------------------------------------- HCL reader

class HclError extends Error {}

/** The tokens of an HCL file: { t: 'id'|'str'|'num'|'op'|'nl', v } . Strings with templates have v null. */
function tokenize(src) {
  const out = [];
  let i = 0;
  const fail = (what) => { throw new HclError(`${what} at line ${src.slice(0, i).split('\n').length}`); };
  // A template's ${…} or %{…}: skip to its closing brace, minding nested strings and braces.
  const skipTemplate = () => {
    let depth = 1;
    while (depth) {
      if (i >= src.length) fail('unterminated template');
      const c = src[i];
      if (c === '"') { i++; skipString(); continue; }
      if (c === '{') depth++;
      if (c === '}') depth--;
      i++;
    }
  };
  // After the opening quote: returns the literal text, or null when the string holds a template.
  function skipString() {
    let text = '';
    let literal = true;
    for (;;) {
      if (i >= src.length || src[i] === '\n') fail('unterminated string');
      const c = src[i];
      if (c === '"') { i++; return literal ? text : null; }
      if (c === '\\') { text += src[i + 1]; i += 2; continue; }
      if ((c === '$' || c === '%') && src[i + 1] === '{') { i += 2; literal = false; skipTemplate(); continue; }
      if ((c === '$' || c === '%') && src[i + 1] === c && src[i + 2] === '{') { text += `${c}{`; i += 3; continue; }
      text += c; i++;
    }
  }
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { out.push({ t: 'nl' }); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '#' || (c === '/' && src[i + 1] === '/')) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2);
      if (j < 0) fail('unterminated comment');
      out.push(...Array.from({ length: src.slice(i, j).split('\n').length - 1 }, () => ({ t: 'nl' })));
      i = j + 2; continue;
    }
    if (c === '"') { i++; out.push({ t: 'str', v: skipString() }); continue; }
    if (c === '<' && src[i + 1] === '<') {
      const m = /^<<-?([A-Za-z_][\w-]*)[ \t]*\r?\n/.exec(src.slice(i));
      if (!m) fail('heredoc');
      i += m[0].length;
      for (;;) {
        if (i >= src.length) fail(`unterminated heredoc ${m[1]}`);
        const end = src.indexOf('\n', i);
        const line = src.slice(i, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end;
        if (line.trim() === m[1]) break;
        i++;
      }
      out.push({ t: 'str', v: null });
      continue;
    }
    const id = /^[A-Za-z_][\w-]*/.exec(src.slice(i, i + 256));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    const num = /^\d[\d.]*(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 64));
    if (num) { out.push({ t: 'num', v: num[0] }); i += num[0].length; continue; }
    const op = ['==', '!=', '<=', '>=', '&&', '||', '=>', '...', '::'].find((o) => src.startsWith(o, i))
      ?? ('{}[]()=,.:?!<>+-*/%&|'.includes(c) ? c : null);
    if (!op) fail(`unexpected character ${JSON.stringify(c)}`);
    out.push({ t: 'op', v: op }); i += op.length;
  }
  return out;
}

/** An HCL body: { attrs: Map<name, tokens>, blocks: [{ type, labels, body }] }. Throws HclError. */
export function parseHcl(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const is = (t, v) => toks[p]?.t === t && (v === undefined || toks[p].v === v);
  const fail = (what) => { throw new HclError(`${what} (token ${p + 1}: ${JSON.stringify(toks[p] ?? 'end of file')})`); };
  function body(inBlock) {
    const attrs = new Map();
    const blocks = [];
    for (;;) {
      while (is('nl')) p++;
      if (!peek()) { if (inBlock) fail('unclosed block'); return { attrs, blocks }; }
      if (is('op', '}')) { if (!inBlock) fail('unexpected }'); p++; return { attrs, blocks }; }
      if (!is('id')) fail('expected an attribute or block name');
      const name = toks[p++].v;
      if (is('op', '=')) {
        p++;
        const expr = [];
        let depth = 0;
        while (peek() && !(depth === 0 && (is('nl') || is('op', '}')))) {
          const t = toks[p++];
          if (t.t === 'op' && '([{'.includes(t.v)) depth++;
          if (t.t === 'op' && ')]}'.includes(t.v)) depth--;
          if (depth < 0) fail('unbalanced expression');
          if (t.t !== 'nl') expr.push(t);
        }
        if (depth !== 0) fail('unbalanced expression');
        if (!expr.length) fail(`attribute ${name} has no value`);
        if (attrs.has(name)) fail(`attribute ${name} is set twice`);
        attrs.set(name, expr);
        continue;
      }
      const labels = [];
      while (is('str') || is('id')) {
        if (is('str') && toks[p].v === null) fail('a block label must be a plain string');
        labels.push(toks[p++].v);
      }
      if (!is('op', '{')) fail(`expected { after block ${name}`);
      p++;
      blocks.push({ type: name, labels, body: body(true) });
      if (peek() && !is('nl') && !is('op', '}')) fail(`expected a new line after block ${name}`);
    }
  }
  return body(false);
}

// ------------------------------------------------------------------------------------------- the command

const SAFE_SUBCOMMANDS = new Set(['test', 'fmt', 'validate', 'version']);
const OPERATORS = /^(?:&&|\|\||[;&|()]|\r?\n)$/;

/** Shell words, roughly: quotes removed, operators as words of their own. Enough to find a program and its args. */
function words(command) {
  const out = [];
  for (const m of command.matchAll(/(&&|\|\||[;&|()\n])|((?:[^\s;&|()"'`]|"(?:\\.|[^"\\])*"|'[^']*')+)|`/g)) {
    if (m[1]) out.push(m[1]);
    else if (m[2]) out.push(m[2].replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, a, b) => (a === undefined ? b : a.replace(/\\([\\"$`])/g, '$1'))));
    else out.push(';');
  }
  return out;
}

/** A plan that changes Terraform code: it uses the crew-terraform pack, or a task writes Terraform files. */
const INFRA_FILE = /\.(?:tf|tofu)$|\.(?:tftest|tofutest)\.hcl$|\.(?:tf|tofu|tftest)\.json$/i;
export const isInfraPlan = (plan) => (plan.packs ?? []).includes('crew-terraform')
  || (plan.tasks ?? []).some((t) => [...(t.files ?? []), ...(t.testFiles ?? [])].some((f) => typeof f === 'string' && INFRA_FILE.test(f)));

const SCAN_LIMIT = 1000000;

/**
 * Terraform files anywhere in the project (tracked, untracked or ignored), at most a few, or a note when the
 * project is too large to scan, which then counts as Terraform to be safe. Skips only .git and the providers
 * that init downloads (.terraform/providers). Links are not followed: a link to a folder counts as Terraform
 * unless it leads to a folder inside the project that the scan reaches anyway. A tester or developer can create
 * a .tf file after approval, so the runner asks again before every run.
 */
const SKIPPED = (r) => r === '.git' || r.endsWith('/.git') || /(?:^|\/)\.terraform\/providers$/.test(r);
export function infraFiles(root, { limit = SCAN_LIMIT } = {}) {
  const found = [];
  let seen = 0;
  let stop = false;
  const linkProblem = (full, r) => {
    let target;
    try { if (!statSync(full).isDirectory()) return undefined; target = realpathSync.native(full); } catch { return undefined; }
    const realRoot = realpathSync.native(root);
    const relTarget = path.relative(realRoot, target).split(path.sep).join('/');
    if (target !== realRoot && !inside(realRoot, target)) return `${r} (a link to a folder outside the project, so it is treated as holding Terraform code)`;
    if (relTarget.split('/').some((_, i, a) => SKIPPED(a.slice(0, i + 1).join('/')))) return `${r} (a link into ${relTarget}, which is not scanned, so it is treated as holding Terraform code)`;
    return undefined;
  };
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (stop || found.length >= 3) return;
      if (++seen > limit) { found.push(`(more than ${limit} files, so it is treated as holding Terraform code)`); stop = true; return; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        if (INFRA_FILE.test(e.name)) found.push(r);
        else { const why = linkProblem(full, r); if (why) found.push(why); }
      } else if (e.isDirectory()) {
        if (!SKIPPED(r)) walk(full, r);
      } else if (INFRA_FILE.test(e.name)) found.push(r);
    }
  };
  try { walk(root, ''); } catch (e) { found.push(`(the project could not be scanned: ${e.code ?? e.message}, so it is treated as holding Terraform code)`); }
  return found;
}

/** The command names terraform or tofu as a word (not as part of a name like test/terraform.test.js). */
const MENTIONS = /(?:^|[^\w.-])(?:terraform|tofu)(?:\.exe)?(?:[^\w.-]|$)/i;

/**
 * Why a command's shape is refused, or undefined. In a plan that changes Terraform code (`infra`), and in any
 * plan for a command that mentions terraform or tofu, the command must be exactly one direct call of it: no
 * shell operators, redirections, substitutions, variables, assignments or wrappers, which would hide what runs.
 */
export function commandShape(command, { infra, files = [] }) {
  if (typeof command !== 'string') return undefined;
  if (!infra && !files.length && !MENTIONS.test(command)) return undefined;
  const why = directProblem(command);
  if (!why) return undefined;
  if (!infra && files.length) {
    return `the project holds Terraform code (${files.join(', ')}), so every command must be one direct terraform or tofu call, so the runner can check it (${why}). If the Terraform files are new since approval, a person must replan and approve again`;
  }
  return infra
    ? `in a plan that changes Terraform code, every command must be one direct terraform or tofu call, so the runner can check it (${why})`
    : `the command mentions terraform or tofu but is not one direct call of it (${why}); call it directly and alone, so the runner can check it`;
}

function directProblem(command) {
  if (/[;&|<>`$()\n\r%]/.test(command)) return 'no shell operators, pipes, redirections, $( ), backticks or variables';
  const ws = words(command);
  if (!ws.length) return 'it is empty';
  if (/^[A-Za-z_]\w*=/.test(ws[0])) return `no variable assignment (${ws[0].split('=')[0]}=…) in front of it`;
  if (!isTool(ws[0])) return `it starts with "${ws[0]}", not terraform or tofu; wrappers, scripts and renamed binaries are not checked`;
  return undefined;
}

const isTool = (w) => /^(?:terraform|tofu)(?:\.exe)?$/i.test(path.basename(w.replaceAll('\\', '/')));

/** Every Terraform or OpenTofu invocation in a command: { tool, chdir, sub, args }. */
export function infraInvocations(command) {
  const ws = words(command);
  const found = [];
  let start = 0;
  for (let i = 0; i < ws.length; i++) {
    if (OPERATORS.test(ws[i])) { start = i + 1; continue; }
    if (!isTool(ws[i])) continue;
    const prefix = ws.slice(start, i);
    let j = i + 1;
    let chdir;
    while (j < ws.length && ws[j].startsWith('-') && !OPERATORS.test(ws[j])) {
      const m = /^--?chdir=(.*)$/.exec(ws[j]);
      if (m) chdir = m[1];
      j++;
    }
    const sub = j < ws.length && !OPERATORS.test(ws[j]) ? ws[j] : '';
    const args = [];
    for (j++; j < ws.length && !OPERATORS.test(ws[j]); j++) args.push(ws[j]);
    found.push({ tool: path.basename(ws[i].replaceAll('\\', '/')).replace(/\.exe$/i, '').toLowerCase(), chdir, sub, args, prefix });
    i = j - 1;
  }
  return found;
}

// ------------------------------------------------------------------------------------------- the policy

const FIX = 'Each run block needs `command = plan`, and every provider the module uses a `mock_provider` block in the test file (see the terraform-conventions skill).';

const literal = (toks) => (toks?.length === 1 && toks[0].t === 'str' ? toks[0].v : undefined);
const tfFiles = (dir) => readdirSync(dir).filter((f) => /\.(tf|tofu)$/.test(f) || /\.(tf|tofu)\.json$/.test(f)).sort();

/** The providers, data sources and settings a module and its local child modules use. Throws HclError. */
function readModule(root, dir, seen, key = '') {
  const real = path.resolve(dir);
  if (seen.has(real)) return { providers: new Set(), external: [], problems: [] };
  seen.add(real);
  const providers = new Set();
  const external = [];
  const problems = [];
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return { providers, external, problems: [`module folder ${rel(root, dir)} does not exist`] };
  for (const f of tfFiles(dir)) {
    const file = path.join(dir, f);
    if (f.endsWith('.json')) { problems.push(`${rel(root, file)} is JSON configuration, which the runner cannot check`); continue; }
    let hcl;
    try { hcl = parseHcl(readFileSync(file, 'utf8')); } catch (e) { if (e instanceof HclError) { problems.push(`${rel(root, file)} could not be read (${e.message})`); continue; } throw e; }
    for (const b of hcl.blocks) {
      if (b.type === 'terraform') {
        for (const t of b.body.blocks) {
          if (t.type === 'required_providers') t.body.attrs.forEach((_, name) => providers.add(name));
          if (t.type === 'backend' && t.labels[0] !== 'local') problems.push(`${rel(root, file)} configures the "${t.labels[0]}" backend; tests run only with no backend or a local one`);
          if (t.type === 'cloud') problems.push(`${rel(root, file)} configures HCP Terraform (cloud { }); tests run only with no backend or a local one`);
        }
      }
      if (b.type === 'provider' && b.labels[0]) providers.add(b.labels[0]);
      if ((b.type === 'resource' || b.type === 'data' || b.type === 'ephemeral') && b.labels[0]) {
        const type = b.labels[0];
        const prefix = type.split('_')[0];
        if (b.type === 'data' && type === 'terraform_remote_state') external.push({ address: `${key}data.terraform_remote_state.${b.labels[1]}`, kind: 'terraform_remote_state', file: rel(root, file) });
        else if (b.type === 'data' && type === 'external') external.push({ address: `${key}data.external.${b.labels[1]}`, kind: 'external', file: rel(root, file) });
        else if (prefix !== 'terraform') providers.add(prefix);
        const p = literal(b.body.attrs.get('provider')) ?? b.body.attrs.get('provider')?.[0]?.v;
        if (p && p !== 'terraform') providers.add(p);
      }
      if (b.type === 'module') {
        const source = literal(b.body.attrs.get('source'));
        const child = source === undefined ? undefined : localModule(root, dir, source, `${key}${b.labels[0]}`);
        if (!child) { problems.push(`module "${b.labels[0]}" in ${rel(root, file)} has a source the runner cannot find on disk (${source ?? 'not a plain string'}); run a person's terraform init so .terraform/modules lists it, or use a local path`); continue; }
        const m = readModule(root, child, seen, `${key}module.${b.labels[0]}.`);
        m.providers.forEach((x) => providers.add(x));
        external.push(...m.external);
        problems.push(...m.problems);
      }
    }
  }
  return { providers, external, problems };
}

/** The folder of a child module: a local path, or one that init downloaded (listed in .terraform/modules). */
function localModule(root, dir, source, moduleKey) {
  if (source.startsWith('./') || source.startsWith('../')) return path.resolve(dir, source);
  for (let d = dir; d.startsWith(root); d = path.dirname(d)) {
    const list = path.join(d, '.terraform', 'modules', 'modules.json');
    if (existsSync(list)) {
      try {
        const entry = JSON.parse(readFileSync(list, 'utf8')).Modules?.find((m) => m.Key === moduleKey.replace(/^module\./, ''));
        if (entry?.Dir) return path.resolve(d, entry.Dir);
      } catch { return undefined; }
    }
    if (d === root) break;
  }
  return undefined;
}

const rel = (root, p) => path.relative(root, p).split(path.sep).join('/') || '.';

/** The folders a command's Terraform invocations run in. */
export const infraFolders = (command, cwd) => infraInvocations(command).map((inv) => (inv.chdir ? path.resolve(cwd, inv.chdir) : cwd));

const dir = (base, name) => { const d = path.join(base, name); mkdirSync(d, { recursive: true }); return d; };

/** Files that show an earlier test could not destroy what it created. */
export function leakedState(root, dir) {
  const found = [];
  const walk = (d, depth) => {
    if (depth > 4 || !existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory() && !e.isSymbolicLink() && e.name !== '.git' && e.name !== '.terraform' && e.name !== 'node_modules') walk(path.join(d, e.name), depth + 1);
      else if (e.name === 'errored_test.tfstate') found.push(rel(root, path.join(d, e.name)));
    }
  };
  walk(dir, 0);
  return found;
}

export const LEAK_MESSAGE = (files) => `STOP: ${files.join(', ')} exists, which Terraform writes when a test could not destroy what it created. Real infrastructure may have been created and left running. A person must check the cloud account, clean up, and then delete the file; the runner runs no Terraform command until it is gone`;

/**
 * Why a command must not run, or undefined. `root` is the project, `cwd` the command's folder (absolute).
 */
export function infraProblem(command, { root, cwd }) {
  for (const inv of infraInvocations(command)) {
    const where = inv.chdir ? path.resolve(cwd, inv.chdir) : cwd;
    if (inv.prefix.length) return `${inv.tool} must be called directly: "${inv.prefix.join(' ')}" in front of it could change what runs (an assignment such as TF_CLI_ARGS_test=… or a wrapper such as env)`;
    if (!inside(root, where)) return `${inv.tool} -chdir points outside the project`;
    for (const rc of ['.terraformrc', 'terraform.rc']) {
      for (const d of new Set([root, cwd, where])) {
        if (existsSync(path.join(d, rc))) return `${rel(root, path.join(d, rc))} is a Terraform CLI configuration in the project (it can override providers and credentials); remove it, the runner gives Terraform an empty one`;
      }
    }
    const leaked = leakedState(root, where);
    if (leaked.length) return LEAK_MESSAGE(leaked);
    if (!SAFE_SUBCOMMANDS.has(inv.sub)) {
      return `the runner never runs "${inv.tool} ${inv.sub || '(no subcommand)'}": in a plan, ${inv.tool} may only run test (plan-only, mocked), fmt, validate and version. Applying, planning against real providers, init, import and state changes are a person's to run`;
    }
    const flags = (allowed) => {
      for (const a of inv.args) {
        if (!a.startsWith('-')) { if (inv.sub === 'fmt' && inside(root, path.resolve(where, a))) continue; return `"${a}"`; }
        if (!allowed.includes(a.replace(/=(?:true|false)$/, ''))) return a;
      }
      return undefined;
    };
    if (inv.sub === 'fmt') {
      if (!inv.args.includes('-check')) return `${inv.tool} fmt without -check rewrites files; use ${inv.tool} fmt -check (with -diff or -recursive if needed)`;
      const bad = flags(['-check', '-diff', '-recursive', '-no-color', '-list']);
      if (bad) return `${inv.tool} fmt: ${bad} is not an option the runner knows to be safe`;
    }
    if (inv.sub === 'validate') {
      const bad = flags(['-no-color', '-json']);
      if (bad) return `${inv.tool} validate: ${bad} is not an option the runner knows to be safe`;
    }
    if (inv.sub !== 'test') continue;
    const problem = testProblem(inv, { root, dir: where });
    if (problem) return `${inv.tool} test refused: ${problem}`;
  }
  return undefined;
}

function testProblem(inv, { root, dir }) {
  const filters = [];
  let testDir = 'tests';
  for (let k = 0; k < inv.args.length; k++) {
    const a = inv.args[k];
    const opt = /^--?([\w-]+)(?:=(.*))?$/.exec(a);
    if (!opt) return `unexpected argument "${a}"`;
    const value = opt[2] ?? (['filter', 'test-directory', 'var', 'var-file', 'cloud-run', 'junit-xml', 'parallelism', 'state-file'].includes(opt[1]) ? inv.args[++k] : undefined);
    if (opt[1] === 'filter') filters.push(value);
    else if (opt[1] === 'test-directory') testDir = value;
    else if (opt[1] === 'cloud-run') return '-cloud-run runs the tests in HCP Terraform, against real infrastructure';
    else if (!['no-color', 'junit-xml', 'verbose', 'json', 'parallelism', 'var', 'var-file'].includes(opt[1])) return `the option -${opt[1]} is not one the runner knows to be safe`;
  }
  if (!filters.length) return `no -filter: the command would run every test file, including any that apply. Name the task's test files, e.g. -filter=${testDir}/<name>.tftest.hcl`;
  const mod = readModule(root, dir, new Set());
  for (const f of filters) {
    const file = path.resolve(dir, f ?? '');
    if (!f || !inside(root, file) || file === root) return `-filter ${f} must name a test file inside the project`;
    if (!/\.tftest\.hcl$|\.tofutest\.hcl$/.test(f)) return `-filter ${f} must name a .tftest.hcl file (JSON test files cannot be checked)`;
    if (!existsSync(file)) return `-filter ${f}: no such file (relative to ${rel(root, dir)}); a filter that matches nothing runs nothing`;
    let hcl;
    try { hcl = parseHcl(readFileSync(file, 'utf8')); } catch (e) { if (e instanceof HclError) return `${rel(root, file)} could not be read, so it is not run (${e.message})`; throw e; }
    const mocked = new Set();
    const overridden = new Set();
    const runs = [];
    for (const b of hcl.blocks) {
      if (b.type === 'mock_provider') { if (!b.body.attrs.has('alias')) mocked.add(b.labels[0]); }
      else if (b.type === 'provider') return `${rel(root, file)} configures a real provider (provider "${b.labels[0]}"); a test file may only use mock_provider blocks`;
      else if (b.type === 'override_data' || b.type === 'override_resource' || b.type === 'override_module') overridden.add(targetOf(b));
      else if (b.type === 'run') runs.push(b);
      else if (!['variables', 'test'].includes(b.type)) return `${rel(root, file)}: unknown block "${b.type}", which the runner cannot check`;
    }
    if (!runs.length) return `${rel(root, file)} has no run block`;
    const used = new Map([...mod.providers].map((p) => [p, rel(root, dir)]));
    const external = [...mod.external];
    const problems = [...mod.problems];
    for (const r of runs) {
      const name = `run "${r.labels[0]}" in ${rel(root, file)}`;
      const cmd = r.body.attrs.get('command');
      if (!cmd) return `${name} has no command, and the default is apply. Add \`command = plan\`. ${FIX}`;
      if (!(cmd.length === 1 && cmd[0].t === 'id' && cmd[0].v === 'plan')) return `${name} has command = ${cmd.map((t) => t.v).join(' ')}; only \`command = plan\` runs. ${FIX}`;
      const mapping = r.body.attrs.get('providers');
      if (mapping) {
        const bad = providerMapping(mapping, mocked);
        if (bad) return `${name}: providers = { … } ${bad}`;
      }
      for (const nb of r.body.blocks) {
        if (nb.type === 'override_data' || nb.type === 'override_resource' || nb.type === 'override_module') overridden.add(targetOf(nb));
        else if (nb.type === 'module') {
          const source = literal(nb.body.attrs.get('source'));
          if (!source || !(source.startsWith('./') || source.startsWith('../'))) return `${name} tests a module that is not a local path (${source ?? 'not a plain string'})`;
          const m = readModule(root, path.resolve(dir, source), new Set());
          m.providers.forEach((p) => used.set(p, source));
          external.push(...m.external);
          problems.push(...m.problems);
        } else if (!['variables', 'assert', 'plan_options'].includes(nb.type)) return `${name}: unknown block "${nb.type}", which the runner cannot check`;
      }
    }
    if (problems.length) return problems[0];
    for (const e of external) {
      if (e.kind === 'external' && (mocked.has('external') || overridden.has(e.address))) continue;
      if (e.kind === 'terraform_remote_state' && overridden.has(e.address)) continue;
      return e.kind === 'external'
        ? `${e.address} (${e.file}) runs a program at plan time; add \`override_data { target = ${e.address} }\` or \`mock_provider "external" {}\` to ${rel(root, file)}`
        : `${e.address} (${e.file}) reads a real backend's state; add \`override_data { target = ${e.address} … }\` to ${rel(root, file)}`;
    }
    const missing = [...used].filter(([p]) => !mocked.has(p));
    if (missing.length) {
      return `${rel(root, file)} does not mock ${missing.map(([p, m]) => `"${p}" (used in ${m})`).join(', ')}; add ${missing.map(([p]) => `\`mock_provider "${p}" {}\``).join(', ')}. ${FIX}`;
    }
  }
  return undefined;
}

/** Why a run's `providers = { name = config }` does not map only to unaliased mocks, or undefined. */
function providerMapping(toks, mocked) {
  if (toks[0]?.v !== '{' || toks.at(-1)?.v !== '}') return 'must be a plain map';
  const inner = toks.slice(1, -1).filter((t) => !(t.t === 'op' && t.v === ','));
  for (let k = 0; k < inner.length; k += 3) {
    const [name, eq, value] = inner.slice(k, k + 3);
    if (name?.t !== 'id' || eq?.v !== '=' || value?.t !== 'id') return 'must map provider names to mocked providers, such as { aws = aws }';
    if (inner[k + 3]?.v === '.') return `maps ${name.v} to an aliased configuration; only unaliased mock_provider blocks count`;
    if (!mocked.has(value.v)) return `maps ${name.v} to ${value.v}, which is not mocked`;
  }
  return undefined;
}

const targetOf = (b) => (b.body.attrs.get('target') ?? []).map((t) => t.v).join('');

// ------------------------------------------------------------------------------------------- the environment

const DROP = /^(?:AWS_|ARM_|AZURE_|GOOGLE_|GCLOUD_|CLOUDSDK_|DIGITALOCEAN_|HCLOUD_|TF_VAR_|TF_TOKEN_|TF_CLI_ARGS|VAULT_|OCI_|ALICLOUD_|SCW_|LINODE_|CLOUDFLARE_|GITHUB_TOKEN$|GITLAB_TOKEN$|KUBECONFIG$|TF_CLI_CONFIG_FILE$|TERRAFORM_CONFIG$|TF_PLUGIN_CACHE_DIR$|TF_REATTACH_PROVIDERS$)/i;

/**
 * The environment for a command that runs Terraform: cloud credentials and Terraform's own variables and CLI
 * config removed, credential files pointed at nothing. Not a sandbox: the cloud metadata service, other
 * credential files and the network remain, which is why the plan-only check above is the main guard.
 */
const NOENV = 'hangar-noenv-';
/** Removes the empty folders of runs that were killed before they could clean up (older than a day). */
export function sweepNoenv(now = Date.now()) {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(NOENV)) continue;
      const dir = path.join(tmpdir(), name);
      try { if (now - lstatSync(dir).mtimeMs > 86400000) rmSync(dir, { recursive: true, force: true }); } catch { /* another runner's, or gone */ }
    }
  } catch { /* no temp folder to read: nothing to sweep */ }
}

export function scrubbedEnv(env = process.env) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !DROP.test(k)));
  const empty = mkdtempSync(path.join(tmpdir(), NOENV));
  // An empty CLI configuration, so ~/.terraformrc (dev_overrides, credentials, plugin_cache_dir) is not read.
  writeFileSync(path.join(empty, 'terraformrc'), '');
  const cleaned = {
    ...out,
    AWS_SHARED_CREDENTIALS_FILE: path.join(empty, 'none'), AWS_CONFIG_FILE: path.join(empty, 'none'),
    AWS_EC2_METADATA_DISABLED: 'true', CLOUDSDK_CONFIG: dir(empty, 'gcloud'),
    AZURE_CONFIG_DIR: dir(empty, 'azure'), KUBECONFIG: path.join(empty, 'none'),
    TF_CLI_CONFIG_FILE: path.join(empty, 'terraformrc'), CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', TF_INPUT: '0',
  };
  // Not enumerable, so it never reaches the child's environment: the caller removes the folder after the run.
  Object.defineProperty(cleaned, 'dispose', { value: () => rmSync(empty, { recursive: true, force: true }) });
  return cleaned;
}

// ------------------------------------------------------------------------------------------- which binary

const inside = (root, p) => p === root || p.startsWith(root + path.sep);

/**
 * The program a direct terraform or tofu call starts: `{ program }` (absolute, links resolved) or `{ error }`.
 * Found on PATH as the shell would, but refused when PATH has a relative entry or the program is inside the
 * project, where the code under test could have put it.
 */
export function resolveTool(command, { root, cwd, env = process.env }) {
  const word = words(command)[0];
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase())] : [''];
  const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
  let found;
  if (/[\\/]/.test(word)) {
    found = exts.map((e) => path.resolve(cwd, word + e)).find(isFile);
  } else {
    const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter);
    if (dirs.some((d) => !d || !path.isAbsolute(d))) return { error: `PATH has a relative or empty entry, so it is not certain which ${word} would run; remove it from PATH` };
    for (const d of dirs) { found = exts.map((e) => path.join(d, word + e)).find(isFile); if (found) break; }
  }
  if (!found) return { error: `${word} was not found${/[\\/]/.test(word) ? '' : ' on PATH'}` };
  const real = realpathSync.native(found);
  const realRoot = realpathSync.native(root);
  if (inside(realRoot, real) || inside(root, found)) return { error: `${word} resolves to ${real}, inside the project, where the code under test could have put it; install it outside the project` };
  return { program: real };
}

/** The command with its first word replaced by the resolved program, quoted for the platform shell. */
export function withProgram(command, program) {
  const quoted = process.platform === 'win32' ? `"${program}"` : `'${program.replaceAll("'", "'\\''")}'`;
  return command.replace(/^\s*(?:"[^"]*"|'[^']*'|\S+)/, quoted);
}
