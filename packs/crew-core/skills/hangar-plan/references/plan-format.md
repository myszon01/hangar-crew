# Hangar plan format

**Format id:** `hangar-plan/1` · **Document version:** 1.5 (2026-12-31) · **Status:** draft until the first
Hangar Crew release

This is the one plan and roadmap format used by Hangar Crew's `/plan` and `/build` commands and by Agent
Hangar. A *plan* breaks a piece of work into tasks; a *roadmap* is a plan whose tasks point to other plans.
There is no separate roadmap format.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

- A **writer** creates or changes a plan file: the `planner` role through `/plan`, or a person.
- A **runner** executes an approved plan and is the only thing that writes its **run log**: `hangar.mjs`
  (driven by `/build` inside one agent session) or Agent Hangar's coordinator.
- A **person** approves plans and decides on escalated tasks. An agent never does either.
- A **reader** is anything that parses a plan or a run log.

There are two files per plan, so that what was approved never changes while it is built:

| file | holds | written by |
|------|-------|-----------|
| `.hangar/plans/<plan-id>.md` | the plan: goal, tasks, write sets, tests ([§2](#2-the-plan-file)) | writers; the approval by a person |
| `.hangar/runs/<plan-id>.jsonl` | the run log: every red, green, review, escalation and decision ([§7](#7-the-run-log)) | the runner only, append-only |

Task state (`pending`, `red`, `green`, …) is never stored. Every reader computes it from the run log with the
rules in [§8](#8-task-state).

The reference implementation is `hangar.mjs` in the crew-core pack's `hangar-plan` skill
(`packs/crew-core/skills/hangar-plan/scripts/`). Where this page and the scripts disagree, this page is right
and the scripts have a bug.

## 1. Paths and the project root

The **project root** is the top of the git work tree that contains the plan file. Every path in a plan and a
run log is relative to it, uses `/` as the separator, and MUST NOT start with `/`, `./` or a drive letter, or
contain a `..` segment or a `\`. Writers SHOULD keep plans in `.hangar/plans/`; readers MUST accept a plan
anywhere in the work tree.

A **glob** is a path that may contain `*` (any characters within one path segment), `**` (any number of whole
segments, including none) and `?` (one character within a segment). Nothing else is special.

## 2. The plan file

A plan is one UTF-8 Markdown file with **exactly one** fenced code block whose info string is
`json hangar-plan` (the language `json`, whitespace, the word `hangar-plan`). The block holds the plan, a
single JSON object (RFC 8259). Fences are CommonMark fences: three or more backticks or tildes, indented by at
most three spaces, closed by a fence of the same character that is at least as long. A block inside another,
longer fence is part of that block's content (an example), not a plan.

Every key in a JSON object MUST be unique, here and in the verdict and response blocks ([§4.5](#45-review),
[§4.6](#46-response)). Readers MUST refuse a block with a key written twice: common parsers keep the last
value, so a person reading the Markdown could approve a value the runner never uses.

Everything outside the block is free-form Markdown for people: context, evidence, risks, rollback, open
questions. Readers MUST NOT take any meaning from it, and writers MUST NOT repeat task data there.

````markdown
# Add CSV export

Context, evidence and risks for the reviewer go here, in prose.

```json hangar-plan
{ "format": "hangar-plan/1", "id": "csv-export", … }
```
````

### 2.1 Plan object

| field | type | required | meaning |
|-------|------|----------|---------|
| `format` | string | yes | Exactly `"hangar-plan/1"`. |
| `id` | plan id | yes | Stable. Names the run log. Never changes once approved. |
| `title` | string | yes | One line. |
| `status` | enum | yes | `draft`, `approved` or `abandoned` ([§6](#6-approval)). How far the build has got is in the run log. A plan is abandoned for good only by an `abandon` event ([§7.2](#72-event-types)); a file edited back from `abandoned` is a problem. |
| `revision` | integer ≥ 1 | yes | Starts at 1; goes up by 1 on every replan ([§10](#10-replanning)). |
| `goal` | string | yes | The outcome, in one or two sentences. |
| `nonGoals` | string[] | no | What is deliberately out of scope. |
| `packs` | string[] | no | Packs whose roles the plan uses. MUST include `"crew-core"`. Default `["crew-core"]`. |
| `decisions` | Decision[] | no | Choices and assumptions ([§2.2](#22-decision)). |
| `checks` | Check[] | no | Commands run once every task is done or skipped, e.g. the whole test suite or a linter. Names MUST be unique. |
| `limits` | Limits | no | [§2.3](#23-limits). |
| `outputs` | glob[] | no | Folders the test and check runs may create files in without that counting as a change (reports, caches), besides the defaults in [§4.4](#44-running-a-command). Since 1.1. Since 1.2, each entry MUST start with a literal folder: a first path segment of letters, digits, `_`, `.` and `-` only, not `.` or `..`, followed by `/` (`out/**`, `reports/junit/*.xml`). Nothing at the root and no wildcard in the first segment, so `**`, `*.log` and `**/*.mk` are refused. The folder MUST NOT overlap any task's `files` or `testFiles` and MUST NOT exist before the plan's first step; both are compared ignoring case, as macOS and Windows file systems do. A writer MUST NOT name a folder the build or test runner loads files from (a Makefile include, jest `roots`, vitest `include`, pytest `rootdir`): a checker cannot know what a command loads, so this is the writer's and the approver's job, and `approve` flags every plan with `outputs`. |
| `approval` | Approval | only when `approved` | [§6](#6-approval). |
| `history` | HistoryEntry[] | no | One entry per earlier revision ([§10](#10-replanning)). |
| `tasks` | Task[] | yes | At least one, in the order a person should read them. Run order comes from `dependsOn`. |

A **plan id** matches `^[a-z0-9]+(?:-[a-z0-9]+)*$` and is at most 64 characters. A **timestamp** is an RFC 3339
date-time with a UTC offset, e.g. `2026-12-30T10:15:00Z`.

### 2.2 Decision

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string `^D[0-9]+$` | yes | Unique within the plan. |
| `text` | string | yes | The decision or assumption, stated so it can be checked. |
| `status` | `"decided"` \| `"assumed"` \| `"open"` | yes | `open`: a person must answer before the plan can be approved. |
| `by` | `"human"` \| `"planner"` | no | Who made it. |

### 2.3 Limits

| field | type | default | meaning |
|-------|------|---------|---------|
| `maxReviewRounds` | integer 1–3 | 3 | Review rounds per task before it escalates. Only a person can add rounds, per task ([§9](#9-interventions)). |
| `maxAttempts` | integer 1–5 | 3 | Runs the runner makes to prove red, and separately to prove green, in each round before the task escalates. A proven run, a review and an intervention start the count again. |

## 3. Tasks

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string `^T[0-9]+$` | yes | Unique within the plan; never reused, even after a task is removed. |
| `title` | string | yes | One line, imperative ("Add the CSV serializer"). |
| `kind` | enum | no | `"code"` (default), `"change"` or `"plan"` ([§3.1](#31-kinds)). |
| `owner` | role | yes | Does the work: a role that fills `owner` ([§5](#5-roles-and-packs)); `planner` for `kind: "plan"`. |
| `tester` | role | no | Writes the failing tests (`kind: "code"`). Default `tester`. |
| `reviewer` | role | no | Reviews the change (`code`, `change`). Default `reviewer`. |
| `description` | string | no | What to do and why, so that a role starting cold can do it. |
| `files` | glob[] | `code`, `change` | The owner's **write set**: the only files the owner may change. |
| `testFiles` | glob[] | `code` | The tester's write set: the only files the tester may change, and files the owner MUST NOT change once red is proven. SHOULD NOT overlap `files`. |
| `dependsOn` | task id[] | no | Tasks that must be done first. Same plan only; no cycles. |
| `acceptance` | Acceptance[] | `code` | At least one for `kind: "code"`. |
| `test` | Check | `code`, `change` | The command that proves the task: red before the change, green after it. |
| `plan` | path | `plan` | The child plan's file. Plans MUST NOT include each other, directly or through other plans. |
| `splitFrom` | task id | no | Set on tasks a replan created to replace a task a person split ([§9](#9-interventions)). |

### 3.1 Kinds

- **`code`**: behaviour a test can prove. Runs red → green → review ([§4](#4-the-build-loop)).
- **`change`**: work no failing test can sensibly prove first (documentation, configuration). Skips red: its
  `test` exits 0 once the change is made, then it is reviewed. The `description` MUST say why it is `change`.
- **`plan`**: a roadmap item. Done when its child plan's run is done ([§8.3](#83-plan-tasks)).

### 3.2 Check

| field | type | required | meaning |
|-------|------|----------|---------|
| `command` | string | yes | One command line, run exactly as written ([§4.4](#44-running-a-command)). Non-interactive. |
| `cwd` | path | no | Where to run it. Default: the project root. |
| `name` | string | no | Label; required in effect for plan-level checks, whose results are keyed by it (default `checks[<index>]`). |
| `timeoutSeconds` | integer ≥ 1 | no | Default 600. |
| `report` | object | `code` tasks' `test` | `{ "format": "junit", "path"? }`: where the run writes a JUnit XML report, so the runner sees which tests ran ([§4.8](#48-test-reports)). Since 1.4. |

A task's command SHOULD run only that task's tests (one file or one name pattern), so red is not hidden by
unrelated failures. It SHOULD work in both `sh` and `cmd.exe` (for example `npm test -- <file>` or
`node --test <file>`) if the project is built on Windows.

### 3.3 Acceptance

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string `^T[0-9]+\.A[0-9]+$` | yes | Starts with the task id, e.g. `T3.A1`. |
| `criterion` | string | yes | One observable behaviour a test can check. |

## 4. The build loop

The runner builds one task at a time per checkout, in dependency order. A task is **ready** when its state is
`pending` and every task in its `dependsOn` is `done`. Proof comes only from commands the runner runs itself
and records in the run log; what a role says about its own work is never evidence.

### 4.1 Start

The runner records a `start` event with a **snapshot** ([§7.3](#73-snapshots)) of the working tree: the task's
**base**. Everything the task changes is measured against it.

### 4.2 Red (`kind: "code"` only)

The tester writes tests for every acceptance item, changing only `testFiles`. The runner runs `test.command`
and records a `red` event. **Red is proven** when all of these hold:

1. the exit code is a number other than 0, and the command ran ([§4.4](#44-running-a-command)). A timeout is
   not red;
2. at least one file matching `testFiles` changed since the reference tree (the base; in rework, the last
   green tree);
3. no other file changed since the reference tree;
4. the run's report ([§4.8](#48-test-reports)) shows at least one failing test from `testFiles`
   (`redKind: "assertion"`), or no test ran at all and the task creates a brand-new file: a literal path in
   `files` that did not exist in the base tree (`redKind: "compile"`, for a module or class that does not
   exist yet, so the tests cannot compile or import). Since 1.4.

In `rework`, red is also proven when the command ran and conditions 2 and 3 hold, whatever the exit code: the
reviewer may ask for a test of behaviour that already works, and that test passes at once. The event then has
`rework: true`. Since a weaker test would also pass, the reviewer's brief shows the test changes since its
last review on their own, besides the diff from the task's start.

The task's run output ([§4.4](#44-running-a-command)) is left out of every "changed" condition in this
section, [§4.3](#43-green) and [§4.5](#45-review). A red run that itself rewrites a file matching `testFiles`
proves nothing.

Otherwise the attempt counts. After `maxAttempts` unproven attempts the runner escalates the task
(`red-unproven`, or `out-of-scope` if files outside `testFiles` changed).

### 4.3 Green

The owner changes the code, only in `files`, until the test passes. The runner runs `test.command` and records
a `green` event. **Green is proven** when all of these hold:

1. the exit code is 0;
2. every file changed since the base matches `files` or (for `code` tasks) `testFiles`;
3. for `code` tasks, no file matching `testFiles` changed since the last proven red tree, and the run itself
   wrote none;
4. where the task has a `test.report` (every `code` task), the report shows at least one test from
   `testFiles` that ran and passed, none that failed, and every test that failed in the last proven red run
   ran and passed. Since 1.4: an exit code 0 alone is not enough, because a filter that matches nothing
   (`-Dtest=Class#nope`, `--test-name-pattern=nope`, `-t nope`) runs no test and passes.

A change to the tests after red escalates at once (`tests-changed`): only the tester changes tests, in rework,
and red is then proven again. Other failures count as attempts, up to `maxAttempts` (`green-unproven` or
`out-of-scope`).

After a review that asked for changes, the first green run MUST carry the owner's **response**
([§4.6](#46-response)), answering every `blocker` and `major` finding of that review.

### 4.4 Running a command

The runner passes the command string to the platform shell **once, as one argument**, and never splits,
quotes or joins it again: `/bin/sh -c '<command>'` on POSIX and `cmd.exe /d /s /c "<command>"` on Windows
(what Node.js does with `shell: true`). It runs it from `cwd` with no input, kills the whole process tree when
`timeoutSeconds` runs out (on POSIX also any process the command leaves behind), saves the combined output
to a log file under `.hangar/runs/<plan-id>/`, and records the exact command string in the event. The run
ends at most a short grace period (2 s in `hangar.mjs`) after the command exits or is killed, even when a
process that left its process group still holds the output open; the runner then stops reading it.

A command **did not run** when the program its plain first word names is not installed (checked before the run
with `command -v` on POSIX and `where` on Windows; cmd.exe's own commands count as installed), or its exit code
is 126 or 127 on POSIX, or 9009 on Windows. A command whose first word is not plain (a path, quotes, a variable
or an assignment) is judged by its exit code alone. Output text is never used for this: it depends on the
system's language, and a test may print anything.

The runner takes a snapshot before and after every run. Files that differ are what the run **wrote**: the
event lists them in `wrote`, and the runner tells the person to add them to `.gitignore`. A task's **run
output** is the files its own runs wrote since it last started that match an **output glob**, neither its
`files` nor its `testFiles`, and did not exist before the plan's first step (since 1.2: a run that overwrites
an existing file, such as a tracked `expected.log` fixture, changed it, whatever its name). The output globs
are `coverage/**`, `junit/**` and the plan's `outputs`; a glob counts only while its folder did not exist before
the plan's first step (ignoring case). Output therefore lives only in folders the runs create: a file a run
writes anywhere else, such as a root `run.log` or a `local.mk` a Makefile includes, is a change to the tests.
Files `.gitignore` hides are never seen at all, so ignoring real output works too.

Only run output is left out of the scope conditions. Anything else a run writes changes what the tests do, so
it counts as a change to the tests: a green run that writes it is `tests-changed` at once, and a red run that
writes it proves nothing. This is an allowlist on purpose: a test runner can be taken over by many files (a
`GNUmakefile`, a `conftest.py`, a `TestMain` in a new `*_test.go`, a workspace or config file), and no list of
them is complete. The reviewer always sees the run output, with its content as the last run left it (the
event's `after` tree), in a section of its own.

### 4.5 Review

The reviewer gets the task, the diff from the base to the green tree, the red and green logs and, from round 2
on, the owner's response. It is a different role in a fresh context, with read-only tools, and it changes
nothing. It ends its reply with one block whose info string is `json hangar-verdict`:

```json hangar-verdict
{
  "verdict": "changes",
  "summary": "Export drops the header row for empty tables.",
  "findings": [
    {
      "severity": "blocker",
      "file": "src/export/csv.ts",
      "line": 42,
      "acceptance": "T1.A2",
      "issue": "Returns an empty string when rows is empty.",
      "evidence": "csv.ts:42 returns before writing the header.",
      "fix": "Write the header before the early return."
    }
  ]
}
```

| field | type | required | meaning |
|-------|------|----------|---------|
| `verdict` | `"approve"` \| `"changes"` | yes | `changes` if and only if at least one finding is `blocker` or `major`. |
| `summary` | string | yes | One or two sentences. |
| `findings` | Finding[] | yes | May be empty. |

A **finding** has `severity` (`blocker`, `major`, `minor` or `nit`), `issue` and `evidence` (required), and
`file`, `line`, `acceptance` and `fix` (optional). `minor` and `nit` never block. The runner gives each finding
an `id`, `<task>.R<round>.F<n>` (e.g. `T1.R2.F1`), when it records the review.

The runner records the review only if no file changed since the green tree (apart from files the runs wrote):
a change after green needs a new green run first. The review event carries the green `tree`. Runners keep the
roles' replies out of the checkout: they pass them on standard input or save them under `.hangar/`. Then:

- `approve` → `done`.
- `changes` with rounds left → `rework`: findings about the tests go to the tester first (red is proven again
  for the changed tests), then the owner fixes the rest and answers every blocking finding (back to green).
- `changes` in the last allowed round → the runner escalates (`rounds-exhausted`).

### 4.6 Response

The owner ends its rework reply with one block whose info string is `json hangar-response`. It answers every
open `blocker` and `major` finding except those a person overrode ([§9](#9-interventions)):

```json hangar-response
{
  "responses": [
    { "finding": "T1.R1.F1", "action": "fixed", "note": "Header written before the early return." },
    { "finding": "T1.R1.F2", "action": "disputed", "note": "Not reachable.", "evidence": "csv.ts:10 rejects empty input first." }
  ]
}
```

Every `blocker` and `major` finding of the last review needs exactly one entry; `action` is `fixed` or
`disputed`, `note` is required and `evidence` is required for `disputed`. The reviewer of the next round sees
the responses and decides.

### 4.7 Plan-level checks

When every task is `done` or `skipped`, the runner runs each plan-level check and records a `check` event.
The run is **done** when the latest `check` event of every check passed (exit 0) and was recorded after the
last task event. A failing check needs a person: the plan stays in `checks` until it passes.

### 4.8 Test reports

A `code` task's `test.report` says where its runs write a **JUnit XML** report; the runner reads it after the
run. Before every run the runner gives it an empty folder:

- with no `path`, a new folder under `.hangar/runs/<plan-id>/reports/` with a random part in its name, whose
  absolute path replaces every `{report}` in the command (the command MUST contain `{report}`; quote it, as
  paths can hold spaces);
- with `path`, the test runner's own report folder (relative to the project root), for runners that cannot be
  told where to write, such as Maven (`target/surefire-reports`) and Gradle (`build/test-results/test`). It
  MUST be ignored by git and hold no tracked file, and none of its parts may be empty, `.`, `..` or start with
  `.` (so never the project root, `.git`, `.hangar`, `.env` or `.venv`). The runner MUST NOT delete it or
  anything in it but the `.xml` files directly in it, and MUST refuse the run, deleting nothing, when the
  folder holds anything but report files (`*.xml`, `*.txt`, and Gradle's `binary/`), when it or one of its
  parents is a symbolic link or not a folder, or when it resolves outside the project. It SHOULD check the
  folder again (same device and inode, still no link) right before it reads and deletes, and check each file
  right before deleting it, so that a process left from an earlier run cannot swap either for a link.

Every `.xml` file in the folder is read. A **test case** is a `<testcase>`; it failed with a `<failure>` or
`<error>` child and was skipped with `<skipped>`; a case with `<skipped>` is skipped whatever else it holds
(node:test writes both `<skipped type="todo">` and `<failure>` for a failing todo). Its id is its suite names, `classname` and `name`, joined
with ` › `. A case **maps** to `testFiles` when its `file` attribute, its suite's `file` or `name`, or its
`classname` (as a path, or as a Java class `a.b.C` → `…/a/b/C.<ext>`) names a file that matches `testFiles`.
If no case in a report carries a file or class at all, mapping is not required, and tests are matched by id
between red and green. A case whose `name` is a test file's path, and whose `file` (if any) is that same file,
is **file-level** (node:test reports a whole file that way when it could not
load it, or ran no test in it): it counts as a failing test from `testFiles` at red, but never as a test that
ran at green.

No report, or one with no `<testsuites>`/`<testsuite>`, or one with no test case, proves no red (except
`redKind: "compile"`) and no green, whatever the exit code. Nor does a run that writes more than 1,000 report
files or more than 64 MiB of them: the runner reads none of it. The folder is always emptied or created fresh
before the run, so a report left by an earlier run never counts.

A report that names no file or class at all (node:test before Node 24 writes `classname="test"` and no
`file`; from Node 24 every case has a `file`) cannot be traced to `testFiles`. For such a report the only
guard against a green run that tested nothing is the match of red's failing tests by id: a filter that skips
them leaves them missing at green, and at least one of them MUST have passed. When red has no failing ids (a
compile-only red, or a whole file that could not load), green MUST include a passing test whose name contains
one of the task's acceptance ids (`T1.A1`), as testers name their tests; otherwise nothing shows that the
task's own tests ran rather than other files'. The runner SHOULD warn
when a run's report has no locations, and the command SHOULD run only the task's own test files.

The event records `report`: `{ files, sha256, located, tests, passed, failed, errors, skipped,
testFilesPassed, testFilesFailed }` (`located: false` when tests were matched by name only), or
`{ files, refused }` past the limits; a proven red records `failedTests`, the ids of the cases that failed (at
most 200). The reviewer's brief shows the counts of both runs, and says when tests were matched by name only.

**The report is written by the run itself**, so it is no stronger than the code under test: a source file can
write a passing report and end the process early (`process.exit(0)`, `System.exit(0)`), as it could cheat any
other way while it runs. That shows in the source diff, and the reviewer's brief MUST ask the reviewer to check
that no source file writes reports or ends the run early. The random part of the `{report}` folder's name
keeps code from writing there ahead of the run.

Flags that write a report, for common runners (`{report}` as above):

| runner | report flags |
|--------|--------------|
| node:test | `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="{report}/junit.xml"` |
| vitest | `--reporter=default --reporter=junit --outputFile.junit="{report}/junit.xml"` |
| jest (with `jest-junit` installed) | `--reporters=default --reporters=jest-junit`, with `JEST_JUNIT_OUTPUT_DIR="{report}"` and `JEST_JUNIT_ADD_FILE_ATTRIBUTE=true` set in the command |
| Maven Surefire / Failsafe | none (`-Dsurefire.reportsDirectory` is ignored): `"path": "target/surefire-reports"` / `"target/failsafe-reports"` |
| Gradle | none: `"path": "build/test-results/test"` |
| pytest | `--junitxml="{report}/junit.xml"` |
| go test | through `gotestsum --junitfile "{report}/junit.xml"` |

### 4.9 Infrastructure tools

A test or check command can create, change or destroy real infrastructure with the credentials of the machine
it runs on, and red runs before any review. A plan is an **infrastructure plan** when it uses the
`crew-terraform` pack, a task's `files` or `testFiles` include `*.tf`, `*.tofu` or `*.tftest.hcl` files, or the
project holds such a file (or `*.tofutest.hcl`, `*.tf.json`) anywhere, tracked, untracked or ignored, outside `.git`
and `.terraform/providers`, or a link to a folder outside the project or into those two. The runner looks again before every run, since a role
can add a Terraform file after approval; a project too large to scan counts as one. In an
infrastructure plan, every test and check command MUST be exactly one direct `terraform` or `tofu` call (by
name or path): no shell operators, pipes, redirections, `$`, backticks, variable assignments or wrappers
(`env`, `sh -c`, `make`, a script, a renamed binary). In any other plan, a command that names `terraform` or
`tofu` as a word MUST be such a call too. Checkers report these as errors, the approval summary marks
infrastructure plans and says what the runner will do with each command, and the runner refuses them.

Before it runs a Terraform or OpenTofu call, the runner MUST refuse it, without running it, unless:

- nothing stands in front of the program (an assignment such as `TF_CLI_ARGS_test=…` or a wrapper);
- the subcommand is `test`, `fmt -check` (with only `-diff`, `-recursive`, `-list`, `-no-color` and paths
  inside the project), `validate` (with only `-json`, `-no-color`) or `version`;
- `-chdir` stays inside the project, and the project, the working folder and the `-chdir` folder hold no
  `.terraformrc` or `terraform.rc`;
- the program resolves, as the shell would find it on `PATH`, to a file outside the project, and `PATH` has
  no relative or empty entries. The runner starts that file by its absolute path and records it as `program`
  in the run's event; the approval summary shows it;
- a `test` names its test files with `-filter=` and does not use `-cloud-run`;
- every selected test file and every module file it reads can be parsed (otherwise refuse); every `run`
  block has the literal `command = plan`; every provider the module under test uses (in
  `required_providers`, `provider` blocks and resource and data types, in it and its child modules, and in a
  module a `run` block tests) has a `mock_provider` without an `alias` in that file; the file has no
  `provider` blocks, and a run's `providers = { … }` maps only to those mocks;
- `data "external"` and `data "terraform_remote_state"` have an `override_data` targeting them (or
  `external` is mocked), and no module sets a backend other than `local` or a `cloud` block;
- no `errored_test.tfstate` is present under the folder. If one appears after a run, the run proves nothing,
  and the runner reports that real infrastructure may have been left running and that a person must check.

It SHOULD run every command of an infrastructure plan, and every Terraform call in any plan, with cloud credentials (`AWS_*`, `ARM_*`, `AZURE_*`, `GOOGLE_*`, `CLOUDSDK_*`,
and similar), `TF_VAR_*`, `TF_TOKEN_*`, `TF_CLI_ARGS*`, `TF_PLUGIN_CACHE_DIR` and `TF_REATTACH_PROVIDERS` removed from the environment,
`TF_CLI_CONFIG_FILE` pointed at an empty file (so `~/.terraformrc` is not read),
credential files pointed at nothing, `AWS_EC2_METADATA_DISABLED=true`, `CHECKPOINT_DISABLE=1` and
`TF_IN_AUTOMATION=1`. This is a second layer, not a sandbox (a metadata service, other credential files and
the network remain), which is why the parse check comes first.

`hangar.mjs try <plan> <task>` runs a task's test command exactly as red and green do and records nothing.

## 5. Roles and packs

A **role** is an agent of a pack, named `^[a-z0-9]+(?:-[a-z0-9]+)*$`. crew-core's roles have bare names; every
other pack's roles are named `<prefix>-<role>`, where the prefix is the pack's name without a leading `crew-`,
e.g. `typescript-developer` in the `crew-typescript` pack. Bare names are reserved for crew-core.

Each role **fills** one slot: `planner`, `tester`, `owner` or `reviewer`. A task's `owner` MUST be a role that
fills `owner` (`planner` for `kind: "plan"`), its `tester` one that fills `tester`, and its `reviewer` one that
fills `reviewer`. Packs declare their roles in their agentic-bundle `bundle.json`:

```json
{
  "name": "crew-typescript",
  "keywords": ["hangar-pack"],
  "hangar": {
    "requires": ["crew-core"],
    "roles": [
      { "name": "typescript-developer", "fills": "owner", "languages": ["typescript", "javascript"] },
      { "name": "typescript-tester", "fills": "tester", "languages": ["typescript", "javascript"] }
    ]
  }
}
```

crew-core's roles are `planner` (planner), `tester` (tester), `developer` (owner) and `reviewer` (reviewer).
A checker MUST reject a role that a pack it knows does not declare, and SHOULD warn about a role of a pack
whose manifest it was not given (`hangar.mjs check --pack <dir>`).

## 6. Approval

A plan is runnable only while `status` is `approved` and its `approval` is valid:

| field | type | meaning |
|-------|------|---------|
| `by` | string | The person who approved: a name or handle. Never an agent. |
| `at` | timestamp | When. |
| `revision` | integer | MUST equal the plan's `revision`. |
| `digest` | string | `sha256:<hex>` of the plan's canonical JSON without `status` and `approval`. |

**Canonical JSON** is the JSON text with object keys sorted by UTF-16 code unit order, no whitespace, and
strings and numbers as `JSON.stringify` writes them. The digest makes any edit after approval visible: a runner
MUST refuse to run a plan whose digest does not match, and every run-log event records the digest it ran
under.

Approval belongs to a person. Agent Hangar records it from its own interface; outside Hangar the person runs
`hangar.mjs approve <plan> --by <name>` in a terminal. Before asking, it shows every command the runner will
execute (each task's `test` and each check) and the files each role may change, because approving authorizes
exactly those. A plan with an `open` decision MUST NOT be approved.

`hangar.mjs` refuses `approve` and `intervene` without an interactive terminal. That is a guard against
accidents, not a security boundary: a process that runs commands as the person can fake a terminal, compute a
digest or append to the run log itself. Real enforcement needs a runner the agent cannot drive, such as Agent
Hangar. On Windows, Git Bash's terminal (mintty) reports no terminal to Node.js; people there run `approve`
through `winpty`, or from PowerShell or cmd.exe. An approval is permission to build the approved scope,
nothing more: not to commit, push, merge, publish or change security settings.

## 7. The run log

`.hangar/runs/<plan-id>.jsonl` holds one JSON object per line (JSON Lines), appended by the runner and never
edited. Readers MUST refuse a log whose `seq` or `prev` chain is broken.

- **One writer at a time.** A runner appends only while it holds `<plan-id>.jsonl.lock`, created exclusively,
  holding `<pid> <host> <nonce>`. A waiter takes the lock over only when it is stale: on the same host, its
  process no longer exists; on any host, it is older than 60 s. The takeover renames the lock away, which only
  one waiter can win. A waiter that finds it renamed a lock other than the one it judged stale puts it back
  by creating the lock again exclusively with that content; if it cannot (a new lock is already there), it
  stops with an error and deletes nothing. A holder removes only its own lock.
- **Unfinished lines.** A last line without a line end is a write that did not finish. Readers ignore it, and
  the next append truncates it first.
- **Line ends.** Readers accept `\n` and `\r\n`; `prev` hashes the line without its line end. Repositories
  that commit run logs mark them `*.jsonl -text` in `.gitattributes`.
- **The head.** After each append the runner writes `<plan-id>.head.json`, `{"seq": <n>, "hash":
  "sha256:<hex>"}` for the last line. Readers MUST refuse a log whose last line does not match the head;
  they accept a head one line behind, which a runner stopped between the two writes leaves. This finds a
  removed or edited last line, which the chain alone cannot. Commit, copy or delete a log and its head
  together. If the head is lost, a person can rewrite it from the log (`hangar.mjs repair-head`, which needs
  a terminal and still checks the chain); the runner then records a `repair` event. A repair whose
  `previousHead` recorded its own `seq` or a later one replaced a head that showed removed events: readers
  MUST report it as a problem, and the run is `blocked` until a person decides (replan, or start again).

### 7.1 Common fields

| field | meaning |
|-------|---------|
| `v` | `1`. |
| `seq` | 1 for the first line, then +1 per line. |
| `at` | Timestamp. |
| `type` | One of the types in [§7.2](#72-event-types). |
| `by` | `runner`, `reviewer`, or the person's name for `intervene`. |
| `task` | The task id (absent on `check`). |
| `taskDigest` | `sha256` of the task's canonical JSON when the event was recorded. |
| `revision`, `digest` | The plan revision and approval digest the event was recorded under. |
| `prev` | `sha256:<hex>` of the previous line's exact text; `null` on the first line. |

The chain and the head make edits evident. They are not a security boundary: anything that can write the
files can write consistent ones. Hooks and Agent Hangar watch this one file to follow a build.

### 7.2 Event types

| type | fields | meaning |
|------|--------|---------|
| `start` | `tree`, `assignees`?, `worktree`? | The task started. `tree` is the base (`null` for plan tasks). `assignees` maps `tester`/`owner`/`reviewer` to `{ agent, model? }`; `worktree` is `{ path, branch?, base }` when the runner gave the task its own worktree. |
| `red`, `green` | `attempt`, `tree`, `command`, `cwd`, `exitCode`, `timedOut`, `durationMs`, `log`, `wrote`, `after`, `changed`, `outOfScope`, `proven`, `report`?, `summary`?, `notFound`?, `error`? | One test run. `report` is the summary of its JUnit report ([§4.8](#48-test-reports)); a proven `red` adds `redKind` and `failedTests` (since 1.4). `tree` is the snapshot just before the run, `after` the one just after it (since 1.1), and `wrote` the files that differ between the two. `red` adds `testFilesChanged` and, when proven in rework by a test change alone, `rework: true`; `green` adds `testsChanged` and, after a review, `response`. `exitCode` is `null` on a timeout or when the command did not run (`notFound: true` when its program is not installed). |
| `review` | `round`, `tree`, `verdict` | The verdict, with finding ids. |
| `escalate` | `reason`, `summary`, `question`? | The task needs a person. `reason` is one of `rounds-exhausted`, `red-unproven`, `green-unproven`, `out-of-scope`, `tests-changed`, `role-stopped`, `check-failed`, `child-unapproved`. `question` is what the person is asked to decide. |
| `intervene` | `intervention` | A person's decision on an escalated task ([§9](#9-interventions)). |
| `child` | `plan`, `childDigest`, `run` | A plan task settled from its child plan. |
| `check` | `name`, `tree`, `command`, `cwd`, `exitCode`, `timedOut`, `durationMs`, `log`, `wrote`, `after`, `proven`, `reason`? | A plan-level check. |
| `repair` | `by`, `summary`, `previousHead` | A person rewrote the head from the log (`previousHead`: the old head file's text, or `null`). No task; it changes no state. Since 1.1. |
| `abandon` | `by`, `revision`, `summary`? | A person stopped the plan for good. No task. The run is `blocked` from then on, the runner refuses every step, and a plan file whose `status` is no longer `abandoned` is a problem. Since 1.2. |
| `release` | `by`, `run`, `refs` | The plan's pinned snapshots were dropped (`run`: the run status then; `refs`: how many). No task; it changes no state. Since 1.2. |

### 7.3 Snapshots

A **snapshot** is the git tree id of the whole working tree: tracked and untracked files, with `.gitignore`
respected and `.hangar/` and the plan file left out (so the runner's own writes never change it). It is built
from the bytes on disk, never from the repository's index or filters: list the files with `git ls-files -c -o
--exclude-standard`, hash each with `git hash-object --no-filters`, and write the tree from a new, empty
temporary index. Flags such as skip-worktree and assume-unchanged, clean filters and fsmonitor therefore cannot
hide a change, and nothing in the repository changes. Two snapshots are equal exactly when the code is the
same. `changed` lists are `git diff --name-only` between two snapshots, as UTF-8 paths.

Snapshot trees are reachable from no commit, so `git gc` would prune them (after two weeks by default) while
a plan is paused. The runner pins every tree it records under `refs/hangar/<plan-id>/<seq>` (and
`<seq>-after`) and deletes the plan's refs once its checks pass. `hangar.mjs release <plan>` drops them for a
plan the log shows as done or abandoned (an `abandon` event, which `hangar.mjs abandon` records for a person
at a terminal); for any other plan only a person may release them, since its diffs break once git gc runs.
Every release is recorded as a `release` event.

A change made through a symbolic link that leads outside the project is not seen (the snapshot holds the link,
not what it points to); `hangar.mjs check` warns about such links.

Ignored files are invisible: a change under an ignored path (`node_modules/`, `.env`, a build folder) is never
seen, checked or reviewed, and a test file there can never prove red. `hangar.mjs check` warns about `files`
and `testFiles` that `.gitignore` hides.

Hangar Crew's `/build` runs tasks in the user's checkout, one at a time. Agent Hangar MAY give each task its
own git worktree and branch; it then records it in `start.worktree`, and snapshots are taken in that worktree.

## 8. Task state

### 8.1 States

| state | meaning |
|-------|---------|
| `pending` | Not started, or sent back to the start by a person. |
| `started` | The tester (or, for `change` tasks, the owner) is working. |
| `red` | Failing tests exist and the runner saw them fail. |
| `green` | The runner saw the test pass on this tree; waiting for review. |
| `rework` | The reviewer or a person asked for changes. |
| `done` | Approved by the reviewer for the green tree, or accepted by a person. |
| `escalated` | Waiting for a person. |
| `skipped` | A person decided not to do it, or split it into other tasks. |

### 8.2 Transitions

A reader computes each task's state by replaying the run log from `pending`. An event the table does not allow
is a **problem**: readers report it and ignore the event. (Agent Hangar shows problems; `hangar.mjs check`
fails on them.)

| from | event | to |
|------|-------|----|
| `pending` | `start` | `started` |
| `started`, `rework` | `red` proven | `red` |
| `red`, `rework`, `green`; `started` (change tasks only) | `green` proven | `green` |
| `green` | `review` approve (same tree as the last proven green) | `done` |
| `green` | `review` changes, rounds left | `rework` |
| `green` | `review` changes, last round | (must be followed by `escalate`) |
| any but `done`, `skipped`, `escalated` | `escalate` | `escalated` |
| `escalated` | `intervene` | see [§9](#9-interventions) |
| `started` (plan tasks) | `child` with `run: "done"` | `done` |

Unproven `red` and `green` events change no state; they count attempts. **Rounds** are the number of `review`
events for the task and never go down. The rounds allowed are `maxReviewRounds` plus every `grantRounds` a
person gave the task.

If a replan changes a task that is not done (its `taskDigest` differs from the latest event's), the task
starts again from `pending`; its earlier events stay in the log. A replan MUST NOT change a task that is done.

### 8.3 Plan tasks

A `kind: "plan"` task is started and settled by the runner: when its child plan is approved and the child's run
is done, the runner records `start` and `child` and the task is `done`. A child plan that is not approved
escalates the task (`child-unapproved`).

### 8.4 The run's status

| status | when |
|--------|------|
| `not-started` | Every task is `pending`. |
| `in-progress` | Some task is active or ready. |
| `blocked` | Nothing is active or ready, and not everything is finished: something is escalated or waits on an escalated task. |
| `checks` | Every task is `done` or `skipped`; the plan-level checks have not all passed since. |
| `done` | Every task is `done` or `skipped` and every check passed after the last task event. |

## 9. Interventions

When a task is escalated, a person decides what happens next. Agent Hangar offers these as its Decide screen;
outside Hangar the person runs `hangar.mjs intervene` in a terminal. The runner records one `intervene` event:

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string | yes | `<task>.I<n>`, numbered per task. |
| `at`, `by` | timestamp, string | yes | When, and who (a person). |
| `action` | enum | yes | See below. |
| `note` | string | no | Guidance; given to every role that works on the task afterwards. |
| `overrides` | finding id[] | no | Findings the person sets aside. They MUST be findings of this task's reviews; the owner's next response need not answer them. |
| `grantRounds` | integer 0–3 | no | Extra review rounds for this task. |
| `reassign` | object | `reassign` | `{ "<tester\|owner\|reviewer>": { "agent": "…", "model": "…" } }`. |
| `splitInto` | task id[] | `split` | Tasks of a newer revision whose `splitFrom` is this task. |

| action | to | meaning |
|--------|----|---------|
| `accept-owner` | `done` | Accept the owner's last green change despite the open findings. Needs a proven green. |
| `side-with-reviewer` | `rework`* | The findings stand; the owner tries again. Needs a round left (grant one). |
| `guidance` | `rework`* | Try again with the person's `note`. Needs a round left if the task was reviewed. |
| `reassign` | `rework`* | Another agent or model takes a role. Needs a round left if the task was reviewed. |
| `split` | `skipped` | Replaced by the `splitInto` tasks, which a replan added first. |
| `skip` | `skipped` | Not done. Tasks that depend on it stay blocked until a replan removes the dependency. |
| `retry` | `pending` | Start the task again from the base. Rounds stay as they are. |

\* `started` instead when there is nothing to rework yet: a `code` task with no proven red, or a `change`
task with no proven green. Every intervention resets the attempt counts.

## 10. Replanning

Accepted scope is never rewritten silently. To change an approved plan, a writer:

1. increments `revision`, sets `status` to `draft` and removes `approval`;
2. adds a `history` entry `{ "revision": <old>, "at": <timestamp>, "by": <who>, "changes": "<what and why>" }`;
3. keeps task ids, keeps done tasks unchanged, and gives new tasks new ids.

The plan then needs a new approval. The run log continues across revisions.

## 11. Complete example

````markdown
# Add CSV export

The report page renders `ReportTable` from `src/report/table.ts`; there is no export today.
Rollback: revert the branch; nothing is migrated.

```json hangar-plan
{
  "format": "hangar-plan/1",
  "id": "csv-export",
  "title": "Add CSV export to the report page",
  "status": "draft",
  "revision": 1,
  "goal": "Users can download the report table as RFC 4180 CSV.",
  "nonGoals": ["Excel export", "Streaming very large reports"],
  "packs": ["crew-core", "crew-typescript"],
  "decisions": [
    { "id": "D1", "text": "Use a hand-written serializer; no new dependency.", "status": "decided", "by": "human" }
  ],
  "checks": [{ "name": "all tests", "command": "npm test" }],
  "tasks": [
    {
      "id": "T1",
      "title": "Add the CSV serializer",
      "owner": "typescript-developer",
      "files": ["src/export/csv.ts"],
      "testFiles": ["src/export/csv.test.ts"],
      "acceptance": [
        { "id": "T1.A1", "criterion": "Fields containing commas, quotes or newlines are quoted, with quotes doubled." },
        { "id": "T1.A2", "criterion": "An empty table produces only the header row." }
      ],
      "test": { "command": "npx --no vitest run --reporter=default --reporter=junit --outputFile.junit=\"{report}/junit.xml\" src/export/csv.test.ts", "report": { "format": "junit" } }
    },
    {
      "id": "T2",
      "title": "Add the Download CSV button",
      "owner": "typescript-developer",
      "dependsOn": ["T1"],
      "files": ["src/report/table.ts", "src/report/download.ts"],
      "testFiles": ["src/report/download.test.ts"],
      "acceptance": [
        { "id": "T2.A1", "criterion": "Clicking Download CSV saves report-<date>.csv with the visible rows." }
      ],
      "test": { "command": "npx --no vitest run --reporter=default --reporter=junit --outputFile.junit=\"{report}/junit.xml\" src/report/download.test.ts", "report": { "format": "junit" } }
    },
    {
      "id": "T3",
      "title": "Document the export",
      "kind": "change",
      "owner": "developer",
      "description": "README only; no behaviour to test.",
      "dependsOn": ["T2"],
      "files": ["README.md"],
      "test": { "command": "npx --no markdownlint-cli2 README.md" }
    }
  ]
}
```
````

## 12. Compatibility and versioning

- `format` names the major version. A reader MUST refuse a plan whose `format` it does not know, and a run-log
  event whose `v` it does not know.
- Within `hangar-plan/1`, changes are additive: new optional fields, event types or enum values come with a new
  document version (1.1, …) and a changelog entry. Readers MUST ignore plan fields they do not know (the
  reference checker warns, so typos are noticed) and MUST report unknown event types as problems.
- Anything else (renaming or removing a field, a new required field, a changed meaning) is a new format,
  `hangar-plan/2`.
- Other tools put their own data in fields whose names start with `x-`, on the plan or on a task.

## Changelog

- **1.5** (2026-12-31): additive. Runners guard Terraform and OpenTofu commands ([§4.9](#49-infrastructure-tools)):
  plan-only tests against mocked providers, `fmt -check`, `validate` and `version` only, called directly by
  a program outside the project, without cloud credentials or a CLI configuration, and nothing after a leaked
  `errored_test.tfstate`. A project with Terraform files anywhere is an infrastructure plan, checked before
  every run. Run events can record the `program` that ran.

- **1.4** (2026-12-30): `test.report` (JUnit XML, [§4.8](#48-test-reports)) is required for `code` tasks, and
  red and green are proven from the report as well as the exit code: red needs a failing test from
  `testFiles` (or a compile-only red for a brand-new file), green needs a test from `testFiles` that ran and
  passed, no failures, and every test that failed at red passing. This tightens 1.3 without a new format id
  because the format is still a draft and no release has shipped; plans must add a report to every `code`
  task. New event fields `report`, `redKind`, `failedTests`. A `report.path` names the runner's own report
  folder; the runner deletes only the `.xml` files directly in it and refuses dot-folders, links and folders
  holding anything else. Reports past 1,000 files or 64 MiB prove nothing. With no file or class in the
  report and no test failing by name at red, green needs a passing test named for an acceptance id.

- **1.3** (2026-12-30): additive. A writer MUST NOT name an `outputs` folder that the build or test runner
  loads files from, and `approve` flags every plan with `outputs` so the person checks it.

- **1.2** (2026-12-30): new event types `abandon` and `release`; a plan is abandoned for good only by an
  `abandon` event, and `release` without a person needs a done or abandoned run. Output lives only in folders
  of its own: each `outputs` entry starts with a literal folder that overlaps no write set and does not exist
  before the plan's first step (ignoring case), and the default output globs are now `coverage/**` and
  `junit/**` (the root-level `**/*.lcov` and `**/*.log` are gone). Run output counts only files that did not
  exist before the plan's first step. The approval prompt lists the output globs. This tightens 1.1 without a
  new format id because the format is still a draft and no release has shipped; plans whose `outputs` name
  root files must move them into a folder.

- **1.1** (2026-12-30): additive. Run events record `after`, the snapshot just after the run; the reviewer's
  run-output diff uses it. New plan field `outputs`: run output is now an allowlist (default output globs plus
  `outputs`), and anything else a run writes is a change to the tests. New event type `repair` (a person
  rewrote a lost head); a repair that hides removed events blocks the run. Lock takeover is by rename, with a
  put-back that never deletes a live lock, and a pid is judged only on its own host. `hangar.mjs release`
  (a person's decision unless the plan is done or abandoned) and `repair-head`.

- **1.0** (2026-12-30, unreleased): first version. Before release, after review: snapshots are built from the
  bytes on disk; files the runs write are left out of the scope checks; a test change alone proves red in
  rework; the run log has a lock, a head file and tolerates an unfinished last line and CRLF; duplicate JSON
  keys are refused; overrides are checked and need no answer; a missing program is found before the run; only
  a task's own new run output is left out of the scope checks, and a run that rewrites its tests is
  `tests-changed`; snapshot trees are pinned under `refs/hangar/`.
