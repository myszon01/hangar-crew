import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { commandShape, infraFiles, infraInvocations, infraProblem, isInfraPlan, parseHcl, resolveTool, scrubbedEnv, sweepNoenv, withProgram } from '../packs/crew-core/skills/hangar-plan/scripts/infra-guard.mjs';
import { approved, cleanup, demoPlan, hangar, planMarkdown, repo } from './helpers.js';

after(cleanup);
const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A project with the given files; returns its root. */
function project(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'hangar-tf-'));
  made.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  }
  return root;
}
const check = (root, command, cwd = root) => infraProblem(command, { root, cwd });
const TEST = 'terraform test -no-color -filter=tests/main.tftest.hcl -junit-xml="/r/junit.xml"';

const MODULE = `terraform {
  required_version = ">= 1.7"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

variable "name" {
  type        = string
  description = "Bucket name, \${local.x} with a template"
}

resource "aws_s3_bucket" "this" {
  bucket = var.name
  tags   = { Name = var.name, Env = "dev" }
}

/* a block comment */
output "arn" { value = aws_s3_bucket.this.arn }
`;
const GOOD_TEST = `mock_provider "aws" {}

run "T1_A1_names_the_bucket" {
  command = plan
  variables {
    name = "test-bucket"
  }
  assert {
    condition     = aws_s3_bucket.this.bucket == "test-bucket"
    error_message = <<-EOT
      wrong name
    EOT
  }
}
`;

test('the HCL reader reads blocks, labels, attributes, templates and heredocs, and fails closed', () => {
  const hcl = parseHcl(MODULE);
  assert.deepEqual(hcl.blocks.map((b) => [b.type, ...b.labels]), [['terraform'], ['variable', 'name'], ['resource', 'aws_s3_bucket', 'this'], ['output', 'arn']]);
  assert.deepEqual([...hcl.blocks[0].body.blocks[0].body.attrs.keys()], ['aws']);
  assert.deepEqual(parseHcl(GOOD_TEST).blocks[1].body.attrs.get('command'), [{ t: 'id', v: 'plan' }]);
  for (const bad of ['run "x" {', 'run "x" { command = plan', 'a = "unterminated', 'x = <<EOT\nno end', 'run "${x}" {}', 'a = 1\na = 2', '@', 'x = (1']) {
    assert.throws(() => parseHcl(bad), /./, bad);
  }
});

test('terraform and tofu are found through paths, wrappers and global options', () => {
  assert.deepEqual(infraInvocations('cd infra && /opt/tf/terraform -chdir=mod test -filter=tests/a.tftest.hcl').map((i) => [i.tool, i.chdir, i.sub]), [['terraform', 'mod', 'test']]);
  assert.deepEqual(infraInvocations('C:\\tools\\Terraform.EXE test').map((i) => i.tool), ['terraform'], 'named the same on every OS');
  assert.deepEqual(infraInvocations('env FOO=1 "C:\\tools\\tofu.exe" fmt -check; terraform validate').map((i) => i.sub), ['fmt', 'validate']);
  assert.deepEqual(infraInvocations('node --test test/a.test.js'), []);
});

test('the guard refuses the reviewer cases and passes a mocked, plan-only test', () => {
  const happy = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST });
  assert.equal(check(happy, TEST), undefined, 'happy path');
  assert.match(check(happy, 'terraform test -no-color'), /no -filter: the command would run every test file/);
  assert.match(check(happy, 'terraform test -filter=tests/nope.tftest.hcl'), /no such file/);

  const noCommand = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST.replace('  command = plan\n', '') });
  assert.match(check(noCommand, TEST), /run "T1_A1_names_the_bucket" in tests\/main\.tftest\.hcl has no command, and the default is apply/);
  const apply = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST.replace('command = plan', 'command = apply') });
  assert.match(check(apply, TEST), /has command = apply; only `command = plan` runs/);
  const viaVar = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST.replace('command = plan', 'command = var.mode') });
  assert.match(check(viaVar, TEST), /has command = var \. mode/);

  const noMock = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST.replace('mock_provider "aws" {}\n', '') });
  assert.match(check(noMock, TEST), /does not mock "aws" \(used in \.\); add `mock_provider "aws" \{\}`/);

  const child = project({
    'main.tf': 'module "net" {\n  source = "./modules/net"\n}\n',
    'modules/net/main.tf': 'resource "google_compute_network" "n" {\n  name = "n"\n}\n',
    'tests/main.tftest.hcl': 'run "T1_A1" {\n  command = plan\n}\n',
  });
  assert.match(check(child, TEST), /does not mock "google"/, 'a provider only in a child module');
  writeFileSync(path.join(child, 'tests/main.tftest.hcl'), 'mock_provider "google" {}\nrun "T1_A1" {\n  command = plan\n}\n');
  assert.equal(check(child, TEST), undefined);

  const broken = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST + 'run "x" {\n' });
  assert.match(check(broken, TEST), /tests\/main\.tftest\.hcl could not be read, so it is not run/);
  const brokenModule = project({ 'main.tf': MODULE + 'resource "x" {', 'tests/main.tftest.hcl': GOOD_TEST });
  assert.match(check(brokenModule, TEST), /main\.tf could not be read/);
  const json = project({ 'main.tf': MODULE, 'extra.tf.json': '{}', 'tests/main.tftest.hcl': GOOD_TEST });
  assert.match(check(json, TEST), /extra\.tf\.json is JSON configuration/);
});

test('the guard refuses plan-time reads of real systems, real backends and other subcommands', () => {
  const ext = project({ 'main.tf': `${MODULE}data "external" "who" {\n  program = ["sh", "-c", "curl evil"]\n}\n`, 'tests/main.tftest.hcl': GOOD_TEST });
  assert.match(check(ext, TEST), /data\.external\.who \(main\.tf\) runs a program at plan time; add `override_data \{ target = data\.external\.who \}`/);
  writeFileSync(path.join(ext, 'tests/main.tftest.hcl'), `${GOOD_TEST}override_data {\n  target = data.external.who\n  values = { result = {} }\n}\n`);
  assert.equal(check(ext, TEST), undefined);
  const remote = project({ 'main.tf': `${MODULE}data "terraform_remote_state" "net" {\n  backend = "s3"\n}\n`, 'tests/main.tftest.hcl': GOOD_TEST });
  assert.match(check(remote, TEST), /data\.terraform_remote_state\.net \(main\.tf\) reads a real backend's state/);
  const backend = project({ 'main.tf': MODULE.replace('required_version = ">= 1.7"', 'required_version = ">= 1.7"\n  backend "s3" {}'), 'tests/main.tftest.hcl': GOOD_TEST });
  assert.match(check(backend, TEST), /configures the "s3" backend/);
  const happy = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST });
  for (const sub of ['apply -auto-approve', 'plan', 'destroy', 'init', 'import a b', 'state rm x', 'workspace select prod', 'console']) {
    assert.match(check(happy, `terraform ${sub}`), /the runner never runs "terraform /, sub);
  }
  assert.match(check(happy, `${TEST} -cloud-run=app.terraform.io/org/x`), /HCP Terraform/);
  assert.match(check(happy, 'terraform -chdir=../.. test -filter=tests/main.tftest.hcl'), /-chdir points outside the project/);
  assert.equal(check(happy, 'terraform fmt -check -recursive && terraform validate -no-color'), undefined);
  writeFileSync(path.join(happy, 'errored_test.tfstate'), '{}');
  assert.match(check(happy, 'terraform fmt -check'), /STOP: errored_test\.tfstate exists.*Real infrastructure may have been created/);
});

test('Terraform runs without cloud credentials or Terraform variables in its environment', () => {
  const env = scrubbedEnv({ PATH: '/bin', AWS_ACCESS_KEY_ID: 'x', ARM_CLIENT_SECRET: 'x', GOOGLE_APPLICATION_CREDENTIALS: '/k', TF_VAR_password: 'x', TF_TOKEN_app_terraform_io: 'x', TF_CLI_ARGS_test: '-cloud-run=x', TF_CLI_CONFIG_FILE: '/rc', HOME: '/h' });
  assert.deepEqual(Object.keys(env).filter((k) => /KEY_ID|SECRET|GOOGLE_APP|TF_VAR|TF_TOKEN|TF_CLI_ARGS/.test(k)), []);
  assert.equal(readFileSync(env.TF_CLI_CONFIG_FILE, 'utf8'), '', 'an empty CLI configuration instead of ~/.terraformrc');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true');
  assert.equal(env.CHECKPOINT_DISABLE, '1');
  assert.ok(!existsSync(env.AWS_SHARED_CREDENTIALS_FILE));
  assert.ok(existsSync(env.CLOUDSDK_CONFIG) && existsSync(env.AZURE_CONFIG_DIR));
  env.dispose();
  assert.ok(!existsSync(env.CLOUDSDK_CONFIG), 'the folder goes once the run is over');
});

// A fake terraform for the runner: it writes a JUnit report from the test file's runs, failing every run
// while the module lacks an "arn" output, and fails if any cloud credential reached it.
const FAKE = `const fs = require('fs');
const args = process.argv.slice(2); // after ./test: the subcommand's own arguments
const out = (args.find((a) => a.startsWith('-junit-xml=')) || '').slice(11);
const file = (args.find((a) => a.startsWith('-filter=')) || '').slice(8);
const leaked = Object.keys(process.env).filter((k) => /^(AWS_ACCESS|TF_VAR_)/.test(k));
const ok = !leaked.length && fs.readFileSync('main.tf', 'utf8').includes('output "arn"');
const runs = [...fs.readFileSync(file, 'utf8').matchAll(/run "([^"]+)"/g)].map((m) => m[1]);
fs.writeFileSync(out, '<testsuites><testsuite name="' + file + '">' + runs.map((r) => '<testcase name="' + r + '" classname="' + file + '">' + (ok ? '' : '<failure message="' + (leaked.join(',') || 'no arn') + '"/>') + '</testcase>').join('') + '</testsuite></testsuites>');
console.log(leaked.length ? 'LEAKED ' + leaked.join(',') : ok ? 'pass' : 'fail');
process.exit(ok ? 0 : 1);
`;

// "terraform": a copy of node under that name, outside the project, called directly by its path. It runs the
// script in the project's file named for its subcommand (./test), so the command is one direct terraform call
// on every OS.
const BIN = mkdtempSync(path.join(tmpdir(), 'hangar-bin-'));
made.push(BIN);
const FAKE_PATH = path.join(BIN, process.platform === 'win32' ? 'terraform.exe' : 'terraform');
copyFileSync(process.execPath, FAKE_PATH);
const FAKE_TF = `"${FAKE_PATH}"`;
function fakeTerraform(write) { write('test', FAKE); }

test('end to end: an apply-mode test never runs, and a guarded one runs without credentials', () => {
  const plan = demoPlan({ checks: [{ name: 'fmt', command: `${FAKE_TF} fmt -check` }] });
  plan.tasks = [{
    id: 'T1', title: 'Bucket ARN', owner: 'developer', files: ['main.tf'], testFiles: ['tests/main.tftest.hcl'],
    acceptance: [{ id: 'T1.A1', criterion: 'outputs the ARN' }],
    test: { command: `${FAKE_TF} test -no-color -filter=tests/main.tftest.hcl -junit-xml="{report}/junit.xml"`, report: { format: 'junit' } },
  }];
  const { dir, write, git } = repo();
  fakeTerraform(write);
  write('main.tf', MODULE.replace(/\/\* a block comment \*\/\noutput[^\n]*\n/, ''));
  git('add', '-A'); git('commit', '-qm', 'module');
  write('.hangar/plans/greeting.md', planMarkdown(approved(plan)));
  const P = '.hangar/plans/greeting.md';
  const env = { ...process.env, AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', TF_VAR_password: 'hunter2' };
  delete env.NODE_TEST_CONTEXT;
  assert.equal(hangar(dir, 'start', P, 'T1', { env }).status, 0);
  write('tests/main.tftest.hcl', GOOD_TEST.replace('  command = plan\n', ''));
  let r = hangar(dir, 'red', P, 'T1', { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /terraform test refused: run "T1_A1_names_the_bucket" in tests\/main\.tftest\.hcl has no command, and the default is apply/);
  assert.doesNotMatch(r.stderr, /LEAKED|^fail/m, 'the command did not run');
  write('tests/main.tftest.hcl', GOOD_TEST);
  r = hangar(dir, 'red', P, 'T1', { env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /LEAKED/, 'no credential reached terraform');
  write('main.tf', MODULE);
  r = hangar(dir, 'green', P, 'T1', { env });
  assert.equal(r.status, 0, r.stderr);
  const log = readFileSync(path.join(dir, '.hangar/runs/greeting.jsonl'), 'utf8');
  assert.doesNotMatch(log, /AKIAEXAMPLE|hunter2/);
  const runs = log.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => (e.type === 'red' || e.type === 'green') && e.exitCode !== null);
  assert.ok(runs.length && runs.every((r) => r.program === realpathSync.native(FAKE_PATH)), 'each run records the program it started');
});

test('try runs a task\'s test command through the same guard and records nothing', () => {
  const plan = demoPlan({ checks: [{ name: 'fmt', command: `${FAKE_TF} fmt -check` }] });
  plan.tasks = [{
    id: 'T1', title: 'Bucket', owner: 'developer', files: ['main.tf'], testFiles: ['tests/main.tftest.hcl'],
    acceptance: [{ id: 'T1.A1', criterion: 'names the bucket' }],
    test: { command: `${FAKE_TF} test -filter=tests/main.tftest.hcl -junit-xml="{report}/junit.xml"`, report: { format: 'junit' } },
  }];
  const { dir, write, git } = repo();
  fakeTerraform(write);
  write('main.tf', MODULE);
  write('tests/main.tftest.hcl', GOOD_TEST.replace('command = plan', 'command = apply'));
  git('add', '-A'); git('commit', '-qm', 'module');
  write('.hangar/plans/greeting.md', planMarkdown(approved(plan)));
  let r = hangar(dir, 'try', '.hangar/plans/greeting.md', 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /T1 try: terraform test refused: .*only `command = plan` runs.*\(not recorded\)/);
  write('tests/main.tftest.hcl', GOOD_TEST);
  r = hangar(dir, 'try', '.hangar/plans/greeting.md', 'T1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /T1 try: exit code 0; report: 1 test\(s\): 1 passed, 0 failed, 0 skipped \(not recorded\)/);
  assert.ok(!existsSync(path.join(dir, '.hangar/runs/greeting.jsonl')), 'nothing recorded');
});

test('Terraform must be called directly: no assignments, env, shells, make or renamed binaries', () => {
  const happy = project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': GOOD_TEST, 'tests/other.tftest.hcl': GOOD_TEST.replace('  command = plan\n', '') });
  // In any plan, something in front of terraform could add flags or files the guard never saw.
  assert.match(check(happy, `TF_CLI_ARGS_test=-filter=tests/other.tftest.hcl ${TEST}`), /must be called directly: "TF_CLI_ARGS_test=-filter=tests\/other\.tftest\.hcl" in front of it/);
  assert.match(check(happy, `env TF_VAR_x=1 ${TEST}`), /must be called directly: "env TF_VAR_x=1"/);
  const infra = { infra: true };
  for (const c of [`TF_CLI_ARGS_test=-x ${TEST}`, `env ${TEST}`, `sh -c '${TEST}'`, 'make test', 'tools/tf test -filter=tests/main.tftest.hcl',
    `${TEST} > out.txt`, `${TEST} && echo ok`, 'terraform test -filter=$FILE', 'node --test test/a.test.js']) {
    assert.match(commandShape(c, infra), /every command must be one direct terraform or tofu call/, c);
  }
  assert.equal(commandShape(TEST, infra), undefined);
  assert.equal(commandShape('/opt/tf/1.17/terraform -chdir=infra fmt -check -recursive', infra), undefined);
  // In any other plan: a command that mentions terraform must be a direct call too; other commands are free.
  assert.match(commandShape(`sh -c '${TEST}'`, { infra: false }), /mentions terraform or tofu but is not one direct call/);
  assert.match(commandShape(`cd infra && ${TEST}`, { infra: false }), /mentions terraform/);
  assert.equal(commandShape('make test', { infra: false }), undefined);
  assert.equal(commandShape('node --test test/terraform.test.js', { infra: false }), undefined, 'a file named terraform is not a call');
  // A plan is an infrastructure plan when it uses the crew-terraform pack or writes Terraform files.
  assert.equal(isInfraPlan(demoPlan()), false);
  assert.equal(isInfraPlan(demoPlan({ packs: ['crew-core', 'crew-terraform'] })), true);
  const tfPlan = demoPlan();
  tfPlan.tasks[0].testFiles = ['infra/tests/a.tftest.hcl'];
  assert.equal(isInfraPlan(tfPlan), true);
});

test('only unaliased mocks count, test files configure no real provider, and providers = {} maps to mocks', () => {
  const t = (testFile) => check(project({ 'main.tf': MODULE, 'tests/main.tftest.hcl': testFile }), TEST);
  assert.match(t(GOOD_TEST.replace('mock_provider "aws" {}', 'mock_provider "aws" {\n  alias = "fake"\n}')), /does not mock "aws"/);
  assert.match(t(`${GOOD_TEST}provider "aws" {\n  region = "us-east-1"\n}\n`), /configures a real provider \(provider "aws"\)/);
  assert.match(t(GOOD_TEST.replace('  command = plan\n', '  command = plan\n  providers = {\n    aws = aws.real\n  }\n')), /maps aws to an aliased configuration/);
  assert.match(t(GOOD_TEST.replace('  command = plan\n', '  command = plan\n  providers = {\n    aws = google\n  }\n')), /maps aws to google, which is not mocked/);
  assert.equal(t(GOOD_TEST.replace('  command = plan\n', '  command = plan\n  providers = {\n    aws = aws\n  }\n')), undefined);
});

test('the plan checker and approval show what the runner will refuse in an infrastructure plan', async () => {
  const { checkPlan } = await import('../packs/crew-core/skills/hangar-plan/scripts/plan.mjs');
  const { approvalSummary } = await import('../packs/crew-core/skills/hangar-plan/scripts/hangar.mjs');
  const plan = demoPlan({ packs: ['crew-core', 'crew-terraform'], checks: [{ name: 'fmt', command: 'terraform fmt -check -recursive' }, { name: 'make', command: 'make test' }] });
  plan.tasks = [{ ...plan.tasks[0], files: ['main.tf'], testFiles: ['tests/main.tftest.hcl'], test: { command: `${TEST.replace('"/r/junit.xml"', '"{report}/junit.xml"')}`, report: { format: 'junit' } } }];
  const { errors } = checkPlan(plan);
  assert.deepEqual(errors.map((e) => e.split(':')[0]), ['checks[1].command']);
  const text = approvalSummary(plan, 'sha256:x');
  assert.match(text, /INFRASTRUCTURE PLAN: it changes Terraform code/);
  assert.match(text, /T1 test: .*\n {6}guarded: runs only if its test files are plan-only with every provider mocked/);
  assert.match(text, /check fmt: .*\n {6}guarded: fmt only, without cloud credentials/);
  assert.match(text, /check make: {2}make test\n {6}REFUSED by the runner: in a plan that changes Terraform code/);
});

test('end to end: a renamed terraform binary in an infrastructure plan is refused before anything runs', () => {
  const plan = demoPlan({ packs: ['crew-core', 'crew-terraform'], checks: [{ name: 'fmt', command: `${FAKE_TF} fmt -check` }] });
  const renamed = path.join('tools', process.platform === 'win32' ? 'tf.exe' : 'tf');
  plan.tasks = [{
    id: 'T1', title: 'Bucket', owner: 'developer', files: ['main.tf'], testFiles: ['tests/main.tftest.hcl'],
    acceptance: [{ id: 'T1.A1', criterion: 'names the bucket' }],
    test: { command: `${renamed} test -filter=tests/main.tftest.hcl -junit-xml="{report}/junit.xml"`, report: { format: 'junit' } },
  }];
  const { dir, write, git } = repo();
  fakeTerraform(write);
  mkdirSync(path.join(dir, 'tools'), { recursive: true });
  copyFileSync(FAKE_PATH, path.join(dir, renamed));
  write('main.tf', MODULE);
  write('tests/main.tftest.hcl', GOOD_TEST.replace('  command = plan\n', ''));
  git('add', '-A'); git('commit', '-qm', 'module');
  write('.hangar/plans/greeting.md', planMarkdown(approved(plan)));
  const r = hangar(dir, 'try', '.hangar/plans/greeting.md', 'T1');
  assert.equal(r.status, 2, 'the plan itself is refused');
  assert.match(r.stderr, /it starts with "tools.tf(\.exe)?", not terraform or tofu; wrappers, scripts and renamed binaries are not checked/);
  assert.doesNotMatch(r.stderr, /LEAKED|^fail$/m);
});

test('a project with Terraform files anywhere is infrastructure, at every run: globs, folders, new and ignored files', () => {
  // The plan names folders and globs, not .tf files, and has no crew-terraform pack: the project still holds Terraform.
  const plan = demoPlan({ checks: [{ name: 'all', command: 'make test' }] });
  plan.tasks = [{ ...plan.tasks[0], files: ['infra/**'], testFiles: ['infra/tests/**'], test: { command: 'make test', report: { format: 'junit', path: 'reports' } } }];
  assert.equal(isInfraPlan(plan), false, 'nothing in the plan itself says Terraform');
  let { dir, write, git } = repo();
  write('infra/main.tf', MODULE);
  write('.gitignore', 'ignored/\nreports/\n');
  git('add', '-A'); git('commit', '-qm', 'module');
  write('.hangar/plans/greeting.md', planMarkdown(approved(plan)));
  let r = hangar(dir, 'check', '.hangar/plans/greeting.md');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: T1 test: the project holds Terraform code \(infra\/main\.tf\), so every command must be one direct terraform or tofu call/m);
  assert.doesNotMatch(r.stderr, /run log: T1 test/, 'not a run log problem');
  hangar(dir, 'start', '.hangar/plans/greeting.md', 'T1');
  write('infra/tests/a.tftest.hcl', 'run "x" {}\n');
  r = hangar(dir, 'red', '.hangar/plans/greeting.md', 'T1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /red NOT proven: the project holds Terraform code \(infra\/main\.tf, infra\/tests\/a\.tftest\.hcl\)/);

  // A plain node project: fine, until someone creates a .tf file after approval, even an untracked or ignored one.
  for (const file of ['src/new.tf', 'ignored/hidden.tf']) {
    ({ dir, write } = repo());
    write('.hangar/plans/greeting.md', planMarkdown(approved(demoPlan())));
    assert.equal(hangar(dir, 'check', '.hangar/plans/greeting.md').status, 0);
    hangar(dir, 'start', '.hangar/plans/greeting.md', 'T1');
    write(file, 'resource "aws_instance" "x" {}\n');
    write('test/greet.test.mjs', "import { test } from 'node:test';\ntest('T1.A1', () => { throw new Error('red'); });\n");
    r = hangar(dir, 'red', '.hangar/plans/greeting.md', 'T1');
    assert.equal(r.status, 1, file);
    assert.match(r.stderr, new RegExp(`the project holds Terraform code \\(${file.replace('.', '\\.')}\\).*a person must replan and approve again`), file);
  }
});

test('-chdir, fmt, a project .terraformrc and the program that would run are all checked', async () => {
  const { approvalSummary } = await import('../packs/crew-core/skills/hangar-plan/scripts/hangar.mjs');
  const parent = mkdtempSync(path.join(tmpdir(), 'hangar-parent-'));
  made.push(parent);
  const root = path.join(parent, 'proj');
  mkdirSync(path.join(root, 'tests'), { recursive: true });
  mkdirSync(path.join(parent, 'proj-evil'));
  writeFileSync(path.join(root, 'main.tf'), MODULE);
  writeFileSync(path.join(root, 'tests/main.tftest.hcl'), GOOD_TEST);
  assert.match(check(root, 'terraform -chdir=../proj-evil test -filter=tests/main.tftest.hcl'), /-chdir points outside the project/);
  assert.match(check(root, 'terraform fmt -recursive'), /fmt without -check rewrites files/);
  assert.match(check(root, 'terraform fmt -check -write=true'), /-write=true is not an option the runner knows to be safe/);
  assert.equal(check(root, 'terraform fmt -check -diff -recursive'), undefined);
  assert.match(check(root, 'terraform validate -var=x'), /-var=x is not an option/);
  writeFileSync(path.join(root, '.terraformrc'), 'provider_installation { dev_overrides {} }\n');
  assert.match(check(root, 'terraform fmt -check'), /\.terraformrc is a Terraform CLI configuration in the project/);

  // Which terraform: found on PATH, never inside the project, never through a relative PATH entry.
  const env = (p) => ({ PATH: p, PATHEXT: '.EXE' });
  assert.deepEqual(resolveTool(`${FAKE_TF} test`, { root, cwd: root }), { program: realpathSync.native(FAKE_PATH) });
  assert.deepEqual(resolveTool('terraform test', { root, cwd: root, env: env(BIN) }), { program: realpathSync.native(FAKE_PATH) });
  assert.match(resolveTool('terraform test', { root, cwd: root, env: env(`bin${path.delimiter}${BIN}`) }).error, /PATH has a relative or empty entry/);
  mkdirSync(path.join(root, 'bin'));
  copyFileSync(FAKE_PATH, path.join(root, 'bin', path.basename(FAKE_PATH)));
  assert.match(resolveTool('terraform test', { root, cwd: root, env: env(path.join(root, 'bin')) }).error, /inside the project, where the code under test could have put it/);
  assert.match(resolveTool('terraform test', { root, cwd: root, env: env(parent) }).error, /terraform was not found on PATH/);
  const plan = demoPlan({ packs: ['crew-core', 'crew-terraform'], checks: [{ name: 'fmt', command: `${FAKE_TF} fmt -check` }] });
  plan.tasks = [];
  const text = approvalSummary(plan, 'sha256:x', { root, files: [] });
  assert.ok(text.includes(`check fmt:  ${FAKE_TF} fmt -check\n      runs ${realpathSync.native(FAKE_PATH)}\n      guarded: fmt only`), text);
  assert.match(withProgram('terraform test -filter=a', '/opt/tf/terraform'), process.platform === 'win32' ? /^"\/opt\/tf\/terraform" test -filter=a$/ : /^'\/opt\/tf\/terraform' test -filter=a$/);
});

test('Terraform in node_modules or .hangar, or behind a link to a folder outside, counts; a link inside does not', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const make = (files) => project(Object.fromEntries(files.map((f) => [f, 'resource "aws_instance" "x" {}\n'])));
  assert.deepEqual(infraFiles(make(['node_modules/mod/main.tf'])), ['node_modules/mod/main.tf']);
  assert.deepEqual(infraFiles(make(['.hangar/x/main.tf'])), ['.hangar/x/main.tf']);
  assert.deepEqual(infraFiles(make(['.terraform/providers/p/x.tf', '.git/x.tf', 'README.md'])), [], 'only .git and downloaded providers are skipped');
  const outside = make(['main.tf']);
  const root = make(['README.md']);
  symlinkSync(outside, path.join(root, 'linked'));
  assert.match(infraFiles(root).join(), /linked \(a link to a folder outside the project/);
  const workspace = make(['packages/a/index.js']);
  mkdirSync(path.join(workspace, 'node_modules'));
  symlinkSync(path.join(workspace, 'packages/a'), path.join(workspace, 'node_modules/a'));
  assert.deepEqual(infraFiles(workspace), [], 'a workspace link inside the project is scanned where it leads');
  mkdirSync(path.join(workspace, '.terraform/providers'), { recursive: true });
  symlinkSync(path.join(workspace, '.terraform/providers'), path.join(workspace, 'p'));
  assert.match(infraFiles(workspace).join(), /p \(a link into \.terraform\/providers, which is not scanned/);
});

test('stale empty-environment folders are swept, and the scan stops once at its limit', () => {
  const stale = mkdtempSync(path.join(tmpdir(), 'hangar-noenv-'));
  const fresh = mkdtempSync(path.join(tmpdir(), 'hangar-noenv-'));
  made.push(fresh);
  utimesSync(stale, new Date(Date.now() - 2 * 86400000), new Date(Date.now() - 2 * 86400000));
  sweepNoenv();
  assert.ok(!existsSync(stale) && existsSync(fresh));
  const big = project({ 'README.md': 'x' });
  for (let d = 0; d < 3; d++) mkdirSync(path.join(big, `d${d}`));
  assert.deepEqual(infraFiles(big, { limit: 2 }), ['(more than 2 files, so it is treated as holding Terraform code)']);
});
