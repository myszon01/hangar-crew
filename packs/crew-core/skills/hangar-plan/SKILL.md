---
name: hangar-plan
description: The Hangar plan format (hangar-plan/1) and hangar.mjs, which checks plans and runs the red → green → review build loop, recording every step in an append-only run log. Use when writing, checking or building a plan, or when reviewing or working on a task from one.
---

# Hangar plans

A plan is a Markdown file, normally `.hangar/plans/<plan-id>.md`, with exactly one
```` ```json hangar-plan ```` block. The full spec is [`references/plan-format.md`](references/plan-format.md);
read it before writing or changing a plan.

The essentials:

- **The plan** holds the goal and the tasks. Each task has an `id` (`T1`…), a `title`, an `owner` role,
  `files` (the owner's write set), `testFiles` (the tester's), `dependsOn`, `acceptance` items and a `test`
  command. It holds no run state.
- **Only a person approves a plan.** The approval records a digest, so any later edit shows. Agents never
  approve plans or decide on escalated tasks.
- **The run log** (`.hangar/runs/<plan-id>.jsonl`) is written only by `hangar.mjs`. Every task's state comes
  from it.
- **Proof comes from the runner's own runs**, never from a role's report. Every code task's `test` has a
  `report` (`{ "format": "junit" }` and `"{report}"` in the command), and the runner reads that JUnit report.
  Red is a failing test command that ran, after only `testFiles` changed, with a failing test in the report.
  Green is exit 0 with changes only in `files`, the tests untouched, and the report showing the tests that
  failed at red now ran and passed. The report flags for each runner are in `references/plan-format.md` §4.8.
- **Terraform and OpenTofu run only as mocked, plan-only tests**: the runner refuses any other command that
  calls them, and runs them without cloud credentials (§4.9).
- **At most 3 review rounds** per task, then the task is escalated to a person.
- **Reviewers** end their reply with one ```` ```json hangar-verdict ```` block. **Owners** answer review
  findings with one ```` ```json hangar-response ```` block.

## The script

`scripts/hangar.mjs` is plain Node.js (24 or later) with no dependencies. Run
`node <this skill's directory>/scripts/hangar.mjs help` for every command. The commands are:

| for | commands |
|-----|----------|
| anyone | `check`, `status [--json]`, `next`, `brief --role`, `diff`, `verdict`, `try` (a task's test command, run as red and green would, recorded nowhere) |
| the runner (`/build`, Agent Hangar) | `start`, `red`, `green [--response]`, `review`, `escalate`, `child`, `checks`, `release` |
| a person, in a terminal | `approve`, `intervene`, `repair-head`, `abandon` |

Exit codes: 0 proven or approved, 1 not proven or changes requested, 2 usage or plan error (nothing
recorded), 3 the task was escalated.
