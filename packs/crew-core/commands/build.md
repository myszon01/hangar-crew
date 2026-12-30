---
description: Build an approved Hangar plan, task by task, through red (failing tests) → green (passing) → independent review, with at most 3 review rounds per task before escalating to you.
argument-hint: "[path to plan, default: the approved plan in .hangar/plans]"
---

Build the Hangar plan at: $ARGUMENTS

You are the **runner**. The `hangar-plan` skill has the format (`references/plan-format.md`) and the script
that does every step: below, `H` stands for `node <hangar-plan skill dir>/scripts/hangar.mjs` and `P` for the
plan file. `H` records each step in `.hangar/runs/<plan-id>.jsonl` and decides red, green and escalation from
exit codes and file changes. Never write the run log or the plan file yourself, and never treat a role's
report as proof. Save the roles' replies only under `.hangar/replies/` (or pass them on stdin with `-`): a file
anywhere else in the checkout is a change, and `H` refuses a review after the tree changed.

## Before you start

1. If no path was given, use the only plan in `.hangar/plans/` that `H status <file>` shows as approved and
   not done; if there are none or several, ask which one and stop.
2. Run `H check P`. Stop on errors. If the plan is a draft, stop: a person approves it (see `/plan`).
3. You must be able to delegate to the `tester`, the task's owner (`developer` or a language pack's
   developer) and the `reviewer` as subagents that start fresh. If this agent cannot run subagents, stop and
   say so: the review must be independent, so do not play all the roles in one context. Agent Hangar can run
   the plan as separate sessions instead.

## Each task

Take the next task with `H next P` (prints nothing when no task is ready) and run `H start P <task>`.
For every delegation, give the role the output of `H brief P <task> --role tester|owner|reviewer` and nothing
it does not need. Exit codes of `H`: 0 proven or approved, 1 not proven or changes requested (try again),
2 you made a usage mistake and nothing was recorded (read the message), 3 the task is escalated (stop
working on it).

- **`kind: "code"`**
  1. **Red.** Delegate to the `tester`. Then `H red P <task>`. On 1, give the tester the message and the
     brief again.
  2. **Green.** Delegate to the owner. Then `H green P <task>`. On 1, give the owner the message and the new
     brief (it shows the failing run). After a review asked for changes, save the owner's reply to
     `.hangar/replies/<task>-response-<round>.md` and pass it with `--response <that file>`; `H` refuses a
     green run until every blocking finding is answered.
  3. **Review.** Delegate to the `reviewer`. Save its whole reply to
     `.hangar/replies/<task>-review-<round>.md` and run `H review P <task> <that file>`. On 2 with a verdict error, ask the reviewer once to fix its block. On 1 (changes): if a finding is about
     the tests, delegate to the tester first and run `H red P <task>` again (in rework a test change alone
     is accepted, even if the new test passes at once); then go back to step 2.
- **`kind: "change"`**: no red. Delegate to the owner, `H green P <task>`, then review as above.
- **`kind: "plan"`**: run `H child P <task>`. If the child plan is approved but not done, build it first with
  these same steps, then run `H child P <task>` again.

If a role stops and says it cannot go on (it needs a file outside its write set, a dependency, an answer),
run `H escalate P <task> --reason role-stopped --summary "<what it needs>" --question "<what to decide>"`.

When `H next P` prints nothing: if `H status P` shows every task done or skipped, run `H checks P`. Escalated
tasks wait for a person; carry on with any other ready task first.

## Finish

Show `H status P` and a short report: each task with its result, the review rounds used, and for each
escalated task its reason and the question for the person. A person answers in Agent Hangar or with
`hangar.mjs intervene` in their own terminal; you never record a decision for them. Do not commit, push,
open pull requests or publish unless the person explicitly asks.

If `H` says a run wrote files (reports, coverage), tell the person to add them to `.gitignore`; `H` already
leaves them out of the scope checks.
