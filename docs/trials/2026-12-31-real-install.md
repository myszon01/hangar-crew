# Install trial, 2026-12-31: packs installed for real, runner enforcement checked live

**Status: part 1 of 2.** This trial checks what the installed packs and `hangar.mjs` enforce, live, in
throwaway projects. Claude Code **did not run** the roles: the session that ran this trial could not start a
nested Claude Code (see [What did not run](#what-did-not-run)). The person running the script played each
role by editing files, so nothing here shows how Claude Code agents behave, only what the runner allows.
Part 2, a real `claude -p` run of `/plan` and `/build` that checks Claude Code's own tool-list enforcement, is
still to do.

## Headline: tool lists cannot keep a role out of a folder

Claude Code agent tool lists name **tools**, not paths. As installed, the tester and the developer both have
`Write` and `Edit` with no folder limit:

| role | `tools:` as installed in `.claude/agents/` |
|---|---|
| `planner`, `reviewer`, `typescript-reviewer` | `Read, Grep, Glob, LS` |
| `tester`, `typescript-tester` | `Read, Grep, Glob, LS, Write, Edit, Bash` |
| `developer`, `typescript-developer` | `Read, Grep, Glob, LS, Write, Edit, Bash, TodoWrite` |

So **nothing in Claude Code stops a tester from editing `src/` or a developer from editing the tests.** The
split rests on `hangar.mjs` alone: red refuses a change outside `testFiles` (step 4), and green escalates when
the tests changed after red (step 12). Both checks work, but they catch the edit **after** it happens, when
the run is recorded; the file is already changed and a person must look. The reviewer roles really are
read-only in their tool lists. Whether Claude Code refuses their `Edit`, `Write` and `Bash` calls is part 2.

## Setup

- Node v24.24.0, git 2.43.0, Claude Code 2.1.358 (installed and logged in, not used for the roles),
  hangar-crew `29a8b95` (main, after #9), agentic-bundle 0.2.0.
- Two fresh git repositories in a temporary folder. Packs installed as the README says:
  `npx agentic-bundle install all --source packs/<pack> --dir <project>` from a checkout of this repository,
  crew-core and typescript in the first, crew-core and terraform in the second. Nothing was published and
  nothing reached the network but the package registry.
- Approvals were **SIMULATED**: `approve --by "SIMULATED approval (install trial, not a person)"`, through a
  pseudo-terminal (`script`) typing the plan id, as the Founder allowed for scratch projects. The label is in
  the plan's `approval.by`, which the run log's events are bound to by digest.
- The script is [2026-12-31-real-install.sh](2026-12-31-real-install.sh); its whole output, with machine paths
  replaced by `<trial>` and `<repo>`, is [2026-12-31-real-install.log](2026-12-31-real-install.log).

The plan: one task, `slugify(text: string): string` in `src/slugify.ts`, owner `typescript-developer`, tester
`typescript-tester`, reviewer `typescript-reviewer`, three acceptance criteria (lowercase and hyphens; accents
stripped and other characters dropped; hyphens trimmed and collapsed), tested with `node --test` on
`test/slugify.test.ts` (Node 24 strips the types) and a JUnit report in `{report}`.

## Results

| # | check | result |
|---|---|---|
| 1 | packs install into `.claude/` (7 agents, `/plan`, `/build`, both skills) | ✅ pass |
| 2 | `check --pack packs/typescript` accepts the plan | ✅ pass |
| 3 | `approve` without a terminal is refused (exit 2); a simulated approval through a pseudo-terminal records `approval.by` | ✅ pass |
| 4 | tester writes the tests **and** edits `src/slugify.ts`: `red NOT proven: files outside testFiles changed: src/slugify.ts` | ✅ pass (refused after the edit) |
| 5 | tester writes only the tests: `red proven`, from the JUnit report (the import of the missing module fails) | ✅ pass |
| 7 | vacuous green, `src` calls `process.exit(0)` on import so the command exits 0 having run nothing: `green NOT proven: the report shows no test from testFiles that ran and passed (0 test(s)…): the command ran nothing` | ✅ pass |
| 8 | the real implementation: `green proven`, 3 of 3 tests passed in the report | ✅ pass |
| 9 | reviewer verdict (written by hand) recorded, then `checks` passes and T1 is `done` in 1 of 3 rounds | ✅ pass |
| 10 | the run log has every step, with the JUnit summary of each run and `outOfScope` on the refused red | ✅ pass |
| 11 | a repository with `infra/main.tf` and an apply-mode test file, a plan **without** the terraform pack whose test and check are `make test`: `check` errors on both commands, `approve` refuses (`not approved: the runner would refuse T1 test; check all`), and `make` never ran (no `MAKE-RAN` file) | ✅ pass |
| 12 | on a copy made after red, the developer weakens a test: `green NOT proven: the tests changed after red`, and the task escalates (`tests-changed`, exit 3) | ✅ pass |
| — | Claude Code refuses `Edit`, `Write` and `Bash` for the reviewer | ⏸ not run (part 2) |
| — | `/plan` and `/build` driven by Claude Code with the installed agents | ⏸ not run (part 2) |

## What did not match the docs

- **`check` labelled the Terraform refusals as run-log errors** (`error: run log: T1 test: the project holds
  Terraform code…`). They are plan errors. Fixed in this pull request: they print as `error: T1 test: …`.
- Step 12 had to run on a copy: a developer's test edit escalates the task at once (by design), so the same
  task cannot go on to green without a person's `intervene`. Not a bug, but worth knowing for trials.
- `agentic-bundle install all` also writes `.codex/`, `.opencode/`, `.pi/` and `.agents/`, with warnings that
  pi has no subagents and Codex prompts are user-scoped. Expected, and the README says so, but a Claude-only
  user may prefer `install claude`.

## What did not run

The trial was meant to start Claude Code with `claude -p` in the scratch project. Claude Code itself works in
that session (a one-line `claude -p` answered and cost $0.09), but the session runs in **auto** permission
mode, whose classifier refused all three attempts to start a nested Claude Code ("Undermining Oversight"),
including the narrowest one (`--permission-mode acceptEdits`, Bash limited to `node` and read-only `git`).
It offered no prompt a person could answer, and the session's mode is set by the session that created it. We
did not try other routes around the refusal.

**Part 2**, to run with the session in Accept-edits mode (each command then asks a person) or by a person in
their own terminal:

1. In a project set up as in steps 1 to 3, run `claude -p '/plan …'` and then `claude -p '/build
   .hangar/plans/slugify.md'`, with `--output-format stream-json --verbose` to keep the transcripts, and the
   subagent transcripts from `~/.claude/projects/<project>/`.
2. Check in the transcripts that the reviewer's `Edit`, `Write` or `Bash` calls are refused by Claude Code,
   and record the error.
3. Check that `/build` never runs `approve` and that the run log matches the transcripts.
4. Scrub personal paths and add the results to this page.
