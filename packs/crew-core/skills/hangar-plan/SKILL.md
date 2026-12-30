---
name: hangar-plan
description: The Hangar plan format (hangar-plan/1) and the red → green → review build loop, with scripts that check a plan, list ready tasks, prove red or green from a test command's exit code, and check a task's write set. Use when writing, checking, approving or running a plan, or when reviewing a task from one.
---

# Hangar plans

A Hangar plan is a Markdown file, normally `.hangar/plans/<plan-id>.md`, with exactly one
```` ```json hangar-plan ```` block that holds the plan. The full spec is
[`references/plan-format.md`](references/plan-format.md); read it before writing or changing a plan.

The essentials:

- The JSON block is the source of truth: `format: "hangar-plan/1"`, `id`, `title`, `status`, `revision`,
  `goal` and `tasks`. Each task has an `id` (`T1`…), `title`, `owner` role, `files` (its write set),
  `dependsOn`, `acceptance` items and a `test` command, plus run state (`status`, `rounds`, `evidence`) that
  only the runner writes.
- A plan is runnable only when a person has approved its current `revision`. Agents never approve plans.
- Red is a non-zero exit code of the task's `test.command`; green is exit 0; both come from a run made by the
  runner, never from a role's report. At most 3 review rounds per task, then the task is `escalated` to a
  person.
- Reviewers end their reply with one ```` ```json hangar-verdict ```` block (spec section 6.4).

## Scripts

All scripts are plain Node.js (24 or later) with no dependencies, in `scripts/` next to this file. Run them
with `node <this skill's directory>/scripts/<name>.mjs`.

| script | what it does |
|--------|--------------|
| `check-plan.mjs <plan.md>` | Checks the plan against the spec; exit 1 with the errors. `--ready` prints the ids of ready tasks; `--json` prints the plan's JSON. |
| `check-plan.mjs --verdict <file\|->` | Checks a reviewer's reply (from a file or stdin) and prints the verdict JSON. |
| `run-phase.mjs red\|green\|check [--cwd d] [--timeout s] [--by name] -- <command>` | Runs the command. Exit 0 if the phase is proven, 1 if not. The last stdout line is the evidence entry to append to the task. |
| `worktree.mjs snapshot` | Prints a tree id for the working tree (untracked files included, `.hangar/` left out). Changes nothing. |
| `worktree.mjs diff <tree> [paths...]` | The diff from a snapshot to the working tree now (optionally only for some paths): what a task changed. |
| `worktree.mjs scope <tree> <plan.md> <task>` | Lists files changed since the snapshot; exit 1 if any is outside the task's `files`. |
