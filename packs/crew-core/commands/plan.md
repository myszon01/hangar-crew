---
description: Plan a piece of work as a Hangar plan (tasks with owner role, files, dependencies and acceptance tests) for a person to review. Does not build anything.
argument-hint: "<what to build or change>"
---

Make a Hangar plan for: $ARGUMENTS

If nothing was given, ask what to plan and stop.

Follow the `hangar-plan` skill; its `references/plan-format.md` is the format. Do not change any code in
this command: the only file you write is the plan.

1. **Plan.** Delegate to the `planner` subagent with the request, the project directory and any context the
   person gave. If this agent cannot run subagents, do the planner's work yourself, read-only, following
   the planner role's rules. The planner returns the full plan file.
2. **Save** it as `.hangar/plans/<plan-id>.md`. If a plan with that id exists, do not overwrite it: ask whether
   this is a replan of it (then follow the spec's replanning rules, section 8) or a new plan with a new id.
3. **Check** it with `node <hangar-plan skill dir>/scripts/check-plan.mjs .hangar/plans/<plan-id>.md`. Fix
   every error (ask the planner again if the fix needs more research) until it passes. Look at the warnings.
4. **Ask for review, once.** Show the person: the goal and non-goals, the tasks (id, title, owner, depends
   on, acceptance items), the open decisions as questions, the main risks, and the plan's path. Ask them to
   answer the open questions and to approve, change or reject the plan. Then stop.

When the person approves (in this conversation or later), and no decision is still `open`, set the plan's
`status` to `approved` and add `"approval": { "by": "<their name or handle>", "at": "<now, RFC 3339 UTC>",
"revision": <the plan's revision> }`, then run the checker again. Only a person's explicit approval counts;
never approve a plan yourself. Approval allows building the approved scope only, not committing, pushing or
publishing.
