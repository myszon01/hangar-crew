# Hangar Crew

This project uses the Hangar Crew **crew-core** pack. `/plan` turns a request into a Hangar plan, and
`/build` runs an approved plan task by task. The format and the `hangar.mjs` script are in the
`hangar-plan` skill.

- Plans live in `.hangar/plans/<plan-id>.md` and run logs in `.hangar/runs/`. Only `hangar.mjs` writes a run
  log. Only a person approves a plan or decides on an escalated task; an approval covers the approved scope
  only, not committing, pushing, merging or publishing.
- Every code task goes red → green → review. Red and green are decided by `hangar.mjs` from the task's test
  command and the files that changed, not by what a role reports.
- The `planner` and `reviewer` roles are read-only. The `tester` changes only a task's `testFiles` and the
  developer only its `files`. Nobody weakens, skips or deletes tests to get green.
- A task gets at most 3 review rounds; after that it is escalated to a person with the open findings.
