# Hangar plan format

**Format id:** `hangar-plan/1` · **Document version:** 1.0 (2026-12-30) · **Status:** draft until the first
Hangar Crew release

This is the one plan and roadmap format used by Hangar Crew's `/plan` and `/build` commands and read by Agent
Hangar. A *plan* breaks a piece of work into tasks; a *roadmap* is a plan whose tasks point to other plans.
There is no separate roadmap format.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119. A *writer* creates or changes a plan
(the `planner` role through `/plan`, a human, or a runner). A *runner* executes a plan: `/build` inside one
agent session, or Agent Hangar's coordinator across sessions. A *reader* is anything that parses a plan.

The reference checker is `check-plan.mjs` in the crew-core pack's `hangar-plan` skill
(`packs/crew-core/skills/hangar-plan/scripts/check-plan.mjs`). Where this page and the checker disagree, this
page is right and the checker has a bug.

## 1. The file

A plan is one UTF-8 Markdown file. Writers SHOULD keep it at `.hangar/plans/<plan-id>.md` in the project it
changes (everything under `.hangar/` is left out of the working-tree snapshots in [§7](#7-evidence)); readers
MUST accept any path.

The file MUST contain **exactly one** fenced code block whose info string is `json hangar-plan` (the language
`json`, one space, the word `hangar-plan`). The block's content is the plan, a single JSON object (RFC 8259).
Everything outside that block is free-form Markdown for people: context, evidence, risks, rollback, open
questions. Readers MUST NOT take any meaning from it. The fence is three or more backticks, and the closing
fence uses the same number.

````markdown
# Add CSV export

Context, evidence and risks for the reviewer go here, in prose.

```json hangar-plan
{
  "format": "hangar-plan/1",
  "id": "csv-export",
  "title": "Add CSV export",
  "status": "draft",
  "revision": 1,
  "goal": "Users can download the report table as CSV.",
  "tasks": [ … ]
}
```
````

The JSON is the single source of truth. A writer MUST NOT repeat task data in the prose where it can drift.

## 2. Plan object

| field | type | required | meaning |
|-------|------|----------|---------|
| `format` | string | yes | Exactly `"hangar-plan/1"`. |
| `id` | id | yes | Stable plan id. Never changes once the plan is approved. |
| `title` | string | yes | One line. |
| `status` | enum | yes | See [§5](#5-plan-status). |
| `revision` | integer ≥ 1 | yes | Starts at 1 and goes up by 1 on every replan ([§8](#8-replanning)). |
| `goal` | string | yes | The outcome, in one or two sentences. |
| `nonGoals` | string[] | no | What is deliberately out of scope. |
| `packs` | string[] | no | Packs whose roles the plan uses, e.g. `["crew-core", "typescript"]`. Default `["crew-core"]`. |
| `decisions` | Decision[] | no | Choices and assumptions ([§2.1](#21-decision)). |
| `checks` | Check[] | no | Commands run once all tasks are `done`, e.g. the full test suite or a linter ([§3.2](#32-check)). |
| `limits` | Limits | no | [§2.2](#22-limits). |
| `approval` | Approval | no | Set when `status` becomes `approved` ([§2.3](#23-approval)). |
| `history` | HistoryEntry[] | no | One entry per revision after the first ([§8](#8-replanning)). |
| `tasks` | Task[] | yes | At least one task, in the order a person should read them. Run order comes from `dependsOn`. |

An **id** is a string matching `^[a-z0-9]+(?:-[a-z0-9]+)*$` (kebab-case, at most 64 characters) for plans,
and `^T[0-9]+$` for tasks (`T1`, `T2`, …). Task ids are unique within a plan and are never reused, even after
a task is removed.

### 2.1 Decision

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string `^D[0-9]+$` | yes | Unique within the plan. |
| `text` | string | yes | The decision or assumption, stated so it can be checked. |
| `status` | `"decided"` \| `"assumed"` \| `"open"` | yes | `open` means a person must answer before the plan can be approved. |
| `by` | `"human"` \| `"planner"` | no | Who made it. |

A plan with any `open` decision MUST NOT move to `approved`.

### 2.2 Limits

| field | type | default | meaning |
|-------|------|---------|---------|
| `maxReviewRounds` | integer 1–3 | 3 | Review rounds per task before it escalates ([§6.3](#63-review)). |
| `maxAttempts` | integer 1–5 | 3 | Tries the tester gets to prove red, and the owner gets to prove green, per round, before the task escalates. |

A runner MUST NOT allow more than 3 review rounds per task, whatever the plan says.

### 2.3 Approval

| field | type | required | meaning |
|-------|------|----------|---------|
| `by` | string | yes | Who approved: a person's name or handle. Never an agent. |
| `at` | timestamp | yes | When. |
| `revision` | integer | yes | The `revision` that was approved. If it differs from the plan's `revision`, the plan is not approved. |

A **timestamp** is an RFC 3339 date-time with a UTC offset, e.g. `2026-12-30T10:15:00Z`.

## 3. Task object

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | id | yes | `T<n>`. |
| `title` | string | yes | One line, imperative ("Add the CSV serializer"). |
| `kind` | enum | no | `"code"` (default), `"change"` or `"plan"` ([§3.1](#31-task-kinds)). |
| `owner` | role | yes | The role that does the work: `developer`, or a language pack's developer role such as `typescript-developer`. For `kind: "plan"` the owner is `planner`. |
| `tester` | role | no | Writes the failing tests. Default `tester`. Only for `kind: "code"`. |
| `reviewer` | role | no | Reviews the change. Default `reviewer`. MUST differ from `owner` and `tester`. |
| `description` | string | no | What to do and why, with enough context for a role that starts cold. |
| `files` | path[] | `code`, `change` | Files and globs the task may change (its *write set*). The `tester` and `owner` MUST NOT change files outside it. Globs use `*` (one path segment), `**` (any depth) and `?`; paths are relative to the project root and use `/`. |
| `dependsOn` | task id[] | no | Tasks that must be `done` first. MUST name tasks in the same plan, and the graph MUST have no cycles. |
| `acceptance` | Acceptance[] | `code` | At least one for `kind: "code"` ([§3.3](#33-acceptance)). |
| `test` | Check | `code`, `change` | The command that proves this task: red before the change, green after it. For `change`, only green applies. |
| `plan` | path | `plan` | For `kind: "plan"`: path of the child plan, relative to this file. |
| `status` | enum | yes | See [§4](#4-task-status). Writers create tasks as `pending`. |
| `rounds` | integer 0–3 | no | Review rounds used so far. Default 0. Written by the runner only. |
| `evidence` | Evidence[] | no | Append-only record of every phase run ([§7](#7-evidence)). Written by the runner only. |

A **role** is the name of an agent from one of the plan's `packs`, matching `^[a-z0-9]+(?:-[a-z0-9]+)*$`.

### 3.1 Task kinds

- **`code`**: behaviour that a test can prove. Runs red → green → review ([§6](#6-the-build-loop)).
- **`change`**: work no failing test can sensibly prove first (documentation, configuration, a rename). Skips
  red; runs green (its `test` command exits 0) → review. A planner SHOULD prefer `code` and MUST say in the
  task's `description` why a task is `change`.
- **`plan`**: a roadmap item. The task is `done` when the child plan's `status` is `done`; the runner does not
  run any phase for it. Two plans MUST NOT include each other, directly or through other plans.

### 3.2 Check

| field | type | required | meaning |
|-------|------|----------|---------|
| `command` | string | yes | Run with `sh -c` (on Windows, the runner's equivalent shell) from `cwd`. MUST NOT need interactive input. |
| `cwd` | path | no | Relative to the project root. Default `.`. |
| `name` | string | no | Label for people and logs. |
| `timeoutSeconds` | integer ≥ 1 | no | Default 600. A timeout counts as a failure to prove anything: neither red nor green. |

The command SHOULD run only the tests that belong to the task (one file, one test name pattern), so red is
not hidden by unrelated failures and green is quick to re-run.

### 3.3 Acceptance

| field | type | required | meaning |
|-------|------|----------|---------|
| `id` | string `^T[0-9]+\.A[0-9]+$` | yes | E.g. `T3.A1`. |
| `criterion` | string | yes | One observable behaviour, written so a test can check it ("Given an empty table, export returns only the header row"). |
| `testRef` | string | no | Where the test lives once written: `path` or `path::test name`. The tester fills it in. |

## 4. Task status

| status | meaning | set by |
|--------|---------|--------|
| `pending` | Not started. | writer |
| `red` | Failing tests exist and the test command was seen to fail. | runner |
| `green` | The test command was seen to pass after the change. | runner |
| `review` | Waiting for the reviewer's verdict. | runner |
| `rework` | The reviewer asked for changes; the owner (or the tester, for test findings) is working on them. | runner |
| `done` | Approved by the reviewer, with green evidence for the same tree that was reviewed. | runner |
| `escalated` | Needs a person: review rounds used up, red or green could not be proven, or a role stopped and asked. | runner |
| `skipped` | A person decided not to do it. | human |

A task is **ready** when its status is `pending` and every task in `dependsOn` is `done`. Readiness is always
computed, never stored.

Allowed transitions (anything else is an error a runner MUST refuse):

```
pending ──► red ──► green ──► review ──► done
                      ▲          │
                      │          ▼  changes, rounds < maxReviewRounds
                      └──────  rework ──► red   (the tester changed the tests)

pending ──► green                change tasks skip red
review  ──► escalated            changes, rounds = maxReviewRounds
any status except done ──► escalated | skipped
escalated ──► pending            by a person only; rounds go back to 0, evidence is kept
```

## 5. Plan status

| status | meaning |
|--------|---------|
| `draft` | Being written or reviewed. Not runnable. |
| `approved` | A person approved this `revision` (see `approval`). Runnable. |
| `in-progress` | A runner has started at least one task. |
| `done` | Every task is `done` or `skipped` and every plan-level `check` passed. |
| `abandoned` | A person stopped it. Kept for history. |

A runner MUST NOT start a task of a plan that is not `approved` or `in-progress`, and MUST NOT approve a plan
itself. An approval is permission to build the approved scope, nothing more: not to publish, merge, push to a
protected branch or change security settings.

## 6. The build loop

For each ready task, in dependency order, a runner does the following. One task at a time writes to a given
checkout or worktree.

### 6.1 Red (`kind: "code"` only)

1. The `tester` writes tests for every `acceptance` item, changing only files in the task's write set, and
   fills in each `testRef`.
2. The runner runs `test.command`. **Red is proven only by a non-zero exit code.** The runner records
   evidence `{ "phase": "red", "exitCode": <n> }` and sets the task to `red`.
3. If the command exits 0, or times out, the tests do not prove anything yet: the tester tries again with the
   output, up to `maxAttempts` in all; after that the task is `escalated`.

A tester's or model's statement that the tests fail is not evidence. A reviewer SHOULD also check that the
tests fail for the right reason (an assertion, not a syntax error or a missing import of a file the task
never creates).

### 6.2 Green

1. The `owner` changes the code, only in the write set, until `test.command` passes. The owner MUST NOT
   weaken, skip or delete the tester's tests; if a test is wrong, it stops and says so (→ `escalated`).
2. **Green is proven only by exit code 0, from a run made by the runner itself.** The owner's own run does not
   count: Agent Hangar re-runs the command, and `/build` runs it from the orchestrating session rather than
   trusting the developer's report. The runner records `{ "phase": "green", "exitCode": 0 }` with the tree
   it ran against, and sets the task to `green`.
3. A non-zero exit sends the output back to the owner, up to `maxAttempts` in all; after that the task is
   `escalated`.

### 6.3 Review

1. The runner sets the task to `review` and gives the `reviewer` the task, its acceptance items, the diff
   since the task started and the green evidence. The reviewer is independent: a different role, in a fresh
   context, with read-only tools. It changes nothing.
2. The reviewer returns a **verdict** ([§6.4](#64-verdict)). The runner increments `rounds` and records
   `{ "phase": "review", "round": <n>, "verdict": … }`.
3. `approve` → the task is `done`, provided the green evidence is for the same tree that was reviewed;
   otherwise the runner re-runs green first.
4. `changes` with `rounds < maxReviewRounds` → the task is `rework`: the owner gets the findings, and the
   runner proves green again (→ `green`) before the next review. If a finding says a test is missing or
   wrong, the tester changes the tests first and the runner proves red again for them (→ `red`).
5. `changes` with `rounds = maxReviewRounds` → the task is `escalated` to a person with the open findings.
   Agent Hangar shows it in the attention inbox.

### 6.4 Verdict

A reviewer ends its reply with exactly one fenced block whose info string is `json hangar-verdict`:

```json hangar-verdict
{
  "verdict": "changes",
  "summary": "Export drops the header row for empty tables.",
  "findings": [
    {
      "severity": "blocker",
      "file": "src/export/csv.ts",
      "line": 42,
      "acceptance": "T3.A1",
      "issue": "Returns an empty string when rows is empty.",
      "evidence": "csv.ts:42 returns early before writing the header.",
      "fix": "Write the header before the early return."
    }
  ]
}
```

| field | type | required | meaning |
|-------|------|----------|---------|
| `verdict` | `"approve"` \| `"changes"` | yes | `changes` if and only if there is at least one `blocker` or `major` finding. |
| `summary` | string | yes | One or two sentences. |
| `findings` | Finding[] | yes | May be empty for `approve`. |

A finding has `severity` (`blocker`, `major`, `minor` or `nit`), `issue` and `evidence` (required), and
`file`, `line`, `acceptance` and `fix` (optional). `minor` and `nit` findings never block a task.

### 6.5 After the last task

When every task is `done` or `skipped`, the runner runs each plan-level `check`. If all exit 0, the plan is
`done`. If one fails, the plan stays `in-progress` and the runner escalates with the failing output; it MUST
NOT mark tasks as not done.

## 7. Evidence

`evidence` is append-only: a runner adds entries and never edits or removes one.

| field | type | required | meaning |
|-------|------|----------|---------|
| `phase` | `"red"` \| `"green"` \| `"review"` \| `"check"` \| `"escalation"` | yes | |
| `at` | timestamp | yes | When the run finished. |
| `by` | string | yes | Who ran it: `hangar`, `build` (the `/build` session) or a role name. |
| `command` | string | red, green, check | The exact command run. |
| `exitCode` | integer | red, green, check | `null` if it timed out or could not start. |
| `tree` | string | no | The git tree id of the whole working tree (tracked and untracked files, `.gitignore` respected, `.hangar/` left out so that writing the plan does not change it) just before the run, as `worktree.mjs snapshot` prints it. Two runs with the same `tree` ran against the same code. |
| `round` | integer | review | 1-based. |
| `verdict` | Verdict | review | The reviewer's verdict object ([§6.4](#64-verdict)). |
| `summary` | string | no | A short note, e.g. the failing test names, or why a task escalated. |
| `log` | path | no | Where the full output was saved. |

## 8. Replanning

Accepted scope is never rewritten silently. To change an approved plan, a writer:

1. increments `revision`, sets `status` to `draft` and removes `approval`;
2. adds a `history` entry `{ "revision": <old>, "at": <timestamp>, "by": <who>, "changes": "<what changed and why>" }`;
3. keeps `done` tasks, their ids and their evidence as they are, and marks removed tasks `skipped` instead of
   deleting them.

The plan then needs a new approval for the new revision.

## 9. Compatibility and versioning

- `format` names the major version. A reader MUST refuse a plan whose `format` it does not know.
- Within `hangar-plan/1`, changes are additive only: new optional fields or new optional enum values come
  with a new document version (1.1, 1.2, …) and a changelog entry below. A reader MUST ignore fields it does
  not know; the reference checker warns about them so typos are noticed.
- Anything else (renaming or removing a field, a new required field, a changed meaning) is a new format,
  `hangar-plan/2`, and readers SHOULD support both for at least one Hangar Crew minor release.
- Extensions by other tools go in fields whose name starts with `x-` (e.g. `"x-hangar": { … }`), on the plan
  or on a task. The checker does not warn about them.

## 10. Complete example

````markdown
# Add CSV export

The report page renders `ReportTable` from `src/report/table.ts`; there is no export today.
Rollback: revert the branch; nothing is migrated.

```json hangar-plan
{
  "format": "hangar-plan/1",
  "id": "csv-export",
  "title": "Add CSV export to the report page",
  "status": "approved",
  "revision": 1,
  "goal": "Users can download the report table as RFC 4180 CSV.",
  "nonGoals": ["Excel export", "Streaming very large reports"],
  "packs": ["crew-core", "typescript"],
  "decisions": [
    { "id": "D1", "text": "Use a hand-written serializer; no new dependency.", "status": "decided", "by": "human" }
  ],
  "checks": [{ "name": "all tests", "command": "npm test" }],
  "approval": { "by": "piotr", "at": "2026-12-30T10:00:00Z", "revision": 1 },
  "tasks": [
    {
      "id": "T1",
      "title": "Add the CSV serializer",
      "owner": "typescript-developer",
      "files": ["src/export/csv.ts", "src/export/csv.test.ts"],
      "acceptance": [
        { "id": "T1.A1", "criterion": "Fields containing commas, quotes or newlines are quoted, with quotes doubled." },
        { "id": "T1.A2", "criterion": "An empty table produces only the header row." }
      ],
      "test": { "command": "npx vitest run src/export/csv.test.ts" },
      "status": "pending"
    },
    {
      "id": "T2",
      "title": "Add the Download CSV button",
      "owner": "typescript-developer",
      "dependsOn": ["T1"],
      "files": ["src/report/**"],
      "acceptance": [
        { "id": "T2.A1", "criterion": "Clicking Download CSV saves report-<date>.csv with the visible rows." }
      ],
      "test": { "command": "npx vitest run src/report/download.test.ts" },
      "status": "pending"
    },
    {
      "id": "T3",
      "title": "Document the export",
      "kind": "change",
      "owner": "developer",
      "description": "README only; no behaviour to test.",
      "dependsOn": ["T2"],
      "files": ["README.md"],
      "test": { "command": "npx markdownlint-cli2 README.md" },
      "status": "pending"
    }
  ]
}
```
````

## Changelog

- **1.0** (2026-12-30): first version.
