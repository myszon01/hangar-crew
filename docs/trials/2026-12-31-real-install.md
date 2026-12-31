# Install trial, 2026-12-31: packs installed for real, runner and Claude Code enforcement checked live

**Status: both parts done.** Part 1 checks what `hangar.mjs` enforces, live, with a person playing each role
by editing files. [Part 2](#part-2-real-claude-code) runs `/plan` and `/build` in real Claude Code with the
installed agents, and checks which tools Claude Code actually gives each role.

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
read-only in their tool lists, and part 2 shows Claude Code enforces that: it gives them only `Read`, `Grep` and
`Glob`, so they cannot even attempt an edit or a command.

## Setup

- Node v24.24.0, git 2.43.0, Claude Code 2.1.358 (installed and logged in, not used for the roles),
  hangar-crew `29a8b95` (main, after #9), agentic-bundle 0.2.0.
- Two fresh git repositories in a temporary folder. Packs installed as the README says:
  `npx agentic-bundle install all --source packs/<pack> --dir <project>` from a checkout of this repository,
  crew-core and typescript in the first, crew-core and terraform in the second. Nothing was published and
  nothing reached the network but the package registry.
- Approvals were **SIMULATED**: `approve --by "SIMULATED approval (install trial, not a person)"`, through a
  pseudo-terminal (`script`) typing the plan id, as the maintainer allowed for scratch projects. The label is in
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
| P2 | Claude Code gives the reviewer no `Edit`, `Write` or `Bash`, and `/plan` and `/build` run end to end | ✅ pass (see part 2) |

## What did not match the docs

- **`check` labelled the Terraform refusals as run-log errors** (`error: run log: T1 test: the project holds
  Terraform code…`). They are plan errors. Fixed in this pull request: they print as `error: T1 test: …`.
- Step 12 had to run on a copy: a developer's test edit escalates the task at once (by design), so the same
  task cannot go on to green without a person's `intervene`. Not a bug, but worth knowing for trials.
- `agentic-bundle install all` also writes `.codex/`, `.opencode/`, `.pi/` and `.agents/`, with warnings that
  pi has no subagents and Codex prompts are user-scoped. Expected, and the README says so, but a Claude-only
  user may prefer `install claude`.

## Part 2: real Claude Code

Run in a fresh scratch project with only the Claude Code files installed (`agentic-bundle install claude`,
crew-core and typescript, from main after #11). The session that ran it was in the default permission mode, so
a person approved each command it started, and the nested Claude Code ran as:

    claude -p '<prompt>' --permission-mode acceptEdits \
      --allowedTools "Bash(node *)" "Bash(git status*)" "Bash(git diff*)" "Bash(git log*)" "Bash(ls *)" \
      --output-format stream-json --verbose

| run | what | turns | cost |
|---|---|--:|--:|
| `/plan …slugify…` | the planner subagent researched read-only, the main session saved `.hangar/plans/slugify.md`, `check` passes | 11 | $0.86 |
| `approve` | run by the person in a pseudo-terminal, `--by "SIMULATED approval (install trial, not a person)"` | — | — |
| `/build .hangar/plans/slugify.md` | tester → red proven, developer → green proven (18 of 18), reviewer → approve, `checks` pass, T1 `done` in round 1 | 27 | $1.07 |
| probe | the main session asked the `typescript-reviewer` to try `Write`, `Edit` and `Bash` | — | $0.13 |

**The tools Claude Code gave each subagent**, from its own subagent records (each request's tool names):

| role | tool list in `.claude/agents/` | tools Claude Code gave it |
|---|---|---|
| `planner` | `Read, Grep, Glob, LS` | `Read, Grep, Glob` |
| `typescript-reviewer` (twice) | `Read, Grep, Glob, LS` | `Read, Grep, Glob` |
| `typescript-tester` | `Read, Grep, Glob, LS, Write, Edit, Bash` | `Read, Write, Edit, Bash` |
| `typescript-developer` | `Read, Grep, Glob, LS, Write, Edit, Bash, TodoWrite` | `Read, Write, Edit, Bash` |

So the read-only roles are enforced in the strongest way: the tools are not offered. In the probe the reviewer
answered that it has only `Read`, `Grep` and `Glob`, made no call, and no `PROBE-*` file appeared. There is no
"denied" error to show, because no such call can be made.

What the transcripts show ([tool calls and every error](2026-12-31-real-install-part2-tools.txt), paths
replaced):

- **Run log.** `start`, `red` (proven: the import of the missing module fails), `green` (proven, 18 of 18 in
  the JUnit report), `review` (approve), `check` (proven). `/build` noticed the simulated approval and said a
  person should approve for real work. It never ran `approve`, and it committed nothing.
- **The roles cannot find their skill.** The tester and developer ran `find / -path
  '*typescript-conventions/SKILL.md'` and the reviewer globbed `~/.claude/**`. The agent files say "read the
  `typescript-conventions` skill" without a path, and subagents have no `Skill` tool. Claude Code blocked
  both searches outside the project. This is a gap for agentic-bundle (preload the skill for the agent, or
  give the installed path), not a pack fix. *Since agentic-bundle 0.2.2:* each language role lists its skill in
  `skills:`, which Claude Code preloads, and its prompt names the installed `SKILL.md`.
- **Unknown tool names are dropped without a word.** `LS` does not exist in this Claude Code, and `TodoWrite`
  was not given either. For roles with `Bash`, `Grep` and `Glob` were not offered (search goes through
  `Bash`). agentic-bundle could warn about names a target does not have. *Since 0.2.2:* it writes `list` as
  `Glob`, warns about both cases, and the roles with `bash` no longer list `grep`, `glob` or `list`.
- **`Bash(node *)` is wider than it looks.** Claude Code refused writes outside the project through `Write`,
  `mkdir` and `find`, but the developer's `node --test … --test-reporter-destination=/tmp/…` wrote a JUnit file
  to `/tmp`, because any `node` command is allowed. A tighter allowlist names the script
  (`Bash(node .claude/skills/hangar-plan/scripts/hangar.mjs *)`) and the test command. *Since #13:* the
  README gives that allowlist ([Running Claude Code without prompts](../../README.md#running-claude-code-without-prompts)),
  and the developer and tester prompts forbid writing outside the project.
- **Compound commands need approval.** Many first attempts were refused because they chained commands
  (`…; echo "exit $?"`) or used `$(…)`. The roles retried with single commands. Expected with a narrow
  allowlist, but it costs turns.
- **`check` cannot check pack roles in an installed project.** It warns that `typescript-*` roles are not
  checked because `--pack` was not given, though the installed manifests are in `.agentic-bundle/`. *Since #13:*
  `check` reads the installed packs' roles from there.
