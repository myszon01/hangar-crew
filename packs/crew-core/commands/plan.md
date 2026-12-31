---
description: Plan a piece of work as a Hangar plan (tasks with owner role, files, dependencies and acceptance tests) for a person to review. Does not build anything.
argument-hint: "<what to build or change>"
---

Make a Hangar plan for: $ARGUMENTS

If nothing was given, ask what to plan and stop.

Follow the `hangar-plan` skill; its `references/plan-format.md` is the format. Below, `H` stands for
`node <hangar-plan skill dir>/scripts/hangar.mjs`. Do not change any code in this command: the only file you
write is the plan.

1. **Plan.** Delegate to the `planner` subagent with the request, the project directory and any context the
   person gave. If this agent cannot run subagents, do the planner's work yourself, read-only, following the
   planner role's rules. The planner returns the full plan file.
2. **Save** it as `.hangar/plans/<plan-id>.md`. If that file exists, do not overwrite it: ask whether this is
   a replan (then follow the spec's replanning rules, section 10) or a new plan with a new id.
3. **Check** it with `H check .hangar/plans/<plan-id>.md`. It verifies the roles of the language packs installed
   in the project; for a pack that is not installed, add `--pack <dir>` with its source. Fix every error, asking the planner again if a fix needs more research, until it passes.
   Read the warnings.
4. **Ask for review, once.** Show the person the goal and non-goals, the tasks (id, title, owner, depends on,
   files, acceptance items), the open decisions as questions, the main risks, and the plan's path. Ask them to
   answer the open questions and then approve, change or reject the plan. Then stop.

You never approve a plan, and you never write `status: "approved"` or an `approval`. The person approves in
Agent Hangar, or in their own terminal with:

    node <hangar-plan skill dir>/scripts/hangar.mjs approve .hangar/plans/<plan-id>.md --by <their name>

That command refuses to run without an interactive terminal. If the person asks you to change the plan after
answering, edit the draft, run the check again and ask again.
