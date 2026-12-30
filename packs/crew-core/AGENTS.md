# Hangar Crew

This project uses the Hangar Crew **crew-core** pack: `/plan` turns a request into a Hangar plan, and
`/build` runs an approved plan task by task. The format and the scripts are in the `hangar-plan` skill.

- Plans live in `.hangar/plans/<plan-id>.md`. Only a person approves a plan, and an approval covers the
  approved scope only: not committing, pushing, merging or publishing.
- Every code task goes red → green → review. Red is a non-zero exit code and green an exit code 0 of the
  task's test command, as run by the runner, not as reported by a role.
- The `planner` and `reviewer` roles are read-only. The `tester` writes only tests and the `developer` only
  code, each inside the task's `files`. Tests are never weakened, skipped or deleted to get green.
- A task gets at most 3 review rounds; after that it is escalated to a person with the open findings.
