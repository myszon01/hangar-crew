---
description: Build an approved Hangar plan, task by task, through red (failing tests) → green (passing) → independent review, with at most 3 review rounds per task before escalating to you.
argument-hint: "[path to plan, default: the approved plan in .hangar/plans]"
---

Build the Hangar plan at: $ARGUMENTS

Follow the `hangar-plan` skill; `references/plan-format.md` (section 6) defines the loop and is the authority
where this summary is short. Below, `<skill>` is the `hangar-plan` skill's directory and `<plan>` the plan file.

## Before you start

1. If no path was given, use the only plan in `.hangar/plans/` whose status is `approved` or `in-progress`;
   if there are none or several, ask which one and stop.
2. Run `node <skill>/scripts/check-plan.mjs <plan>`. Stop on errors. Stop unless the status is `approved` or
   `in-progress`: a draft needs a person's approval first (`/plan`).
3. You must be able to delegate to the `tester`, `developer` (or the task's `owner`) and `reviewer`
   subagents, each starting fresh. If this agent cannot run subagents, stop and say so: the review must be
   independent, so do not play all the roles in one context. (Agent Hangar can run the plan as separate
   sessions instead.)
4. You are the **runner** and the only writer of the plan file. Roles never edit it. Set the plan to
   `in-progress` when you start the first task.

## For each ready task

Get the next task with `node <skill>/scripts/check-plan.mjs <plan> --ready` (the first id), one task at a
time. Before the task starts, record `base=$(node <skill>/scripts/worktree.mjs snapshot)`.

Give each role a self-contained brief: the plan's goal, the task (id, title, description, owner, files,
acceptance items, test command), the project directory, and what it must not do (write outside `files`,
commit, push, publish, add dependencies). Subagents start cold: include what they need, not this whole chat.

After every step you **prove** the result yourself, append the evidence line that `run-phase.mjs` prints to
the task's `evidence`, update `status` and `rounds`, and run `check-plan.mjs` again. A role saying "tests fail"
or "tests pass" is never evidence.

1. **Red** (`kind: "code"` only). Delegate to the `tester`. Then run
   `node <skill>/scripts/run-phase.mjs red --by build -- <test.command>` (with `--cwd` and `--timeout` from
   the task's `test` if set) and `node <skill>/scripts/worktree.mjs scope $base <plan> <task>`.
   Proven and in scope → status `red`, fill in each acceptance item's `testRef` from the tester's reply, and
   record `red=$(node <skill>/scripts/worktree.mjs snapshot)`.
   Not proven (exit 0 or timeout) or out of scope → send the output back to the tester, up to `maxAttempts`
   (default 3) tries in all, then escalate.
2. **Green.** Delegate to the task's `owner` with the failing tests and the red output. Then run
   `run-phase.mjs green --by build -- <test.command>` and `worktree.mjs scope $base <plan> <task>`. Also check
   that the tester's tests are unchanged since red: `node <skill>/scripts/worktree.mjs diff $red <test files>`
   must print nothing.
   Proven, in scope, tests intact → status `green`. Otherwise send it back to the owner, up to `maxAttempts`
   tries, then escalate. For `kind: "change"` tasks this is the first step.
3. **Review.** Status `review`. Delegate to the `reviewer` with the brief, the diff
   (`node <skill>/scripts/worktree.mjs diff $base`) and the green evidence. Save its reply and check it with
   `node <skill>/scripts/check-plan.mjs --verdict <reply file>`; if the verdict block is missing or invalid,
   ask the reviewer once to fix it. Add 1 to `rounds` and append
   `{ "phase": "review", "at": …, "by": "reviewer", "round": <rounds>, "verdict": <verdict> }`.
   - `approve` → if `worktree.mjs snapshot` still equals the green evidence's `tree`, status `done`;
     otherwise prove green again first.
   - `changes` and `rounds` < `maxReviewRounds` (default 3) → status `rework`. Findings about the tests go
     to the tester first (and red is proven again for the changed tests); then the owner gets the findings,
     and you continue at step 2.
   - `changes` and `rounds` = `maxReviewRounds` → escalate.
4. **Escalate** means: status `escalated`, an `{ "phase": "escalation", … "summary": "<why>" }` evidence
   entry, and a short note for the person with the open findings or failing output. Then carry on with other
   ready tasks that do not depend on it, and report all escalations at the end.

`kind: "plan"` tasks: if the child plan is approved, build it the same way, then mark the task `done` when
the child plan is `done`. If it is not approved, escalate the task.

## When no task is ready

If every task is `done` or `skipped`, run each plan-level `checks` entry with
`run-phase.mjs check --by build -- <command>` and record the results on the plan's last task. All proven →
plan status `done`. Otherwise leave the plan `in-progress` and report the failures.

Finish with a short report: each task with its status, the commands that proved red and green, review rounds
used, escalations and what the person needs to decide. Do not commit, push, open pull requests or publish
unless the person explicitly asks.
