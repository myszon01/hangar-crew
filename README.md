# Hangar Crew

Role and prompt **packs** for coding agents, written once and installed into **Claude Code, Codex, OpenCode
and pi** with [agentic-bundle](https://www.npmjs.com/package/@myszon01/agentic-bundle). Each pack works on its
own in any of those agents; Agent Hangar lets you pick packs per project or per session.

## Packs

| pack | status | what's in it |
|------|--------|--------------|
| [`crew-core`](packs/crew-core) | 0.1.0 (unreleased) | `planner`, `tester`, `developer`, `reviewer` roles; `/plan` and `/build`; the `hangar-plan` skill |
| `typescript`, `java`, `terraform` | next | language roles and conventions for the developer and tester |
| `python`, `go` | planned | |
| research, writing, data, ops, personal knowledge | later | non-coding packs |

## The build loop

```
/plan <request>  →  .hangar/plans/<id>.md  →  you review and approve  →  /build
                                                                         │
             for each ready task, in dependency order:                   ▼
   red     tester writes failing tests     proven by a non-zero exit code of the task's test command
   green   developer makes them pass       proven by exit code 0, run again by the runner (not the developer)
   review  independent, read-only reviewer approve → done; changes → back to green;
                                           after 3 rounds → escalated to you
```

- **One format** for plans and roadmaps: [`docs/plan-format.md`](docs/plan-format.md) (`hangar-plan/1`). A
  plan is Markdown with one ```` ```json hangar-plan ```` block; Agent Hangar reads the same file.
- **Proof comes from exit codes, not from a model's word.** The `hangar-plan` skill ships zero-dependency
  Node scripts that check a plan, run the red/green commands and record evidence, and check that a task only
  changed the files it was allowed to.
- **Read-only roles are read-only by configuration**: `planner` and `reviewer` get only
  `read, grep, glob, list`, so the agent itself refuses edits and shell commands (see the support table for
  where that is not enforced yet).
- **Bounded**: at most 3 review rounds per task (and a few attempts per red or green step), then a person
  decides.

## Roles

The catalog's 22 roles were merged into four for crew-core; language packs add specialists.

| role | tools | replaces |
|------|-------|----------|
| `planner` | read, grep, glob, list | planner, project-analyzer |
| `tester` | read, grep, glob, list, write, edit, bash (tests only, inside the task's files) | java-unit-tester, jest-test-generator, go-unit-tester, maven-test-executor (language specifics move to language packs) |
| `developer` | read, grep, glob, list, write, edit, bash, todo | java-developer, java-implementer and the other implementers (as above) |
| `reviewer` | read, grep, glob, list | code-reviewer, validator, module reviewer |

## Install

Requires Node.js 24 or later.

```bash
git clone https://github.com/myszon01/hangar-crew && cd hangar-crew
npm ci

# one pack into a project, for every agent...
npx agentic-bundle install all --source packs/crew-core --dir ~/code/my-project
# ...or into your user config, for some agents
npx agentic-bundle install claude opencode --source packs/crew-core --scope user

# undo
npx agentic-bundle uninstall all --source packs/crew-core --dir ~/code/my-project
```

`node scripts/each-pack.mjs <command> …` runs the same command for every pack in `packs/`.

### Support by agent

| | Claude Code | OpenCode | Codex | pi |
|---|:-:|:-:|:-:|:-:|
| `hangar-plan` skill | ✅ | ✅ | ✅ | ✅ |
| `/plan`, `/build` | ✅ | ✅ | user scope only ¹ | ✅ |
| roles as subagents | ✅ | ✅ | ✅ | — ² |
| read-only allowlists enforced | ✅ ³ | ✅ | — ⁴ | — |
| `/build` | ✅ | ✅ | ✅ (with `--scope user`) | stops: no subagents ² |

¹ Codex has no per-project prompts; install with `--scope user`.
² pi has no subagents in agentic-bundle yet. `/plan` works (the session plans read-only itself); `/build`
stops rather than play tester, developer and reviewer in one context.
³ agentic-bundle 0.2.0 (the version on npm) writes `LS` for `list`, which Claude Code doesn't have; 0.2.1
fixes it.
⁴ agentic-bundle drops `tools` for Codex agents, so Codex relies on the role's instructions.

These gaps belong in agentic-bundle, not in workarounds here; they are tracked there.

## Develop

```bash
npm ci
npm test            # plan-format checker, scripts, and every pack's structure
npm run validate    # agentic-bundle validate, for every pack
npm run build       # dist/<pack>/<agent>/
```

A pack is a folder in `packs/` in the [agentic-bundle harness format](https://github.com/myszon01/agentic-bundle/blob/main/docs/authoring.md)
(`bundle.json`, `AGENTS.md`, `skills/`, `commands/`, `agents/`, `mcp.json`), with `"hangar-pack"` in its
`keywords`. `docs/plan-format.md` is the spec; the copy in
`packs/crew-core/skills/hangar-plan/references/` must stay identical (a test checks it).

## License

MIT
