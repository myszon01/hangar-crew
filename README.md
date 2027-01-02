# Hangar Crew

Role and prompt **packs** for coding agents, written once and installed into **Claude Code, Codex, OpenCode
and pi** with [agentic-bundle](https://www.npmjs.com/package/@myszon01/agentic-bundle). Each pack works on its
own in any of those agents; Agent Hangar lets you pick packs per project or per session.

## Packs

| pack | status | what's in it |
|------|--------|--------------|
| [`crew-core`](packs/crew-core) | 0.1.1 | `planner`, `tester`, `developer`, `reviewer` roles; `/plan` and `/build`; the `hangar-plan` skill |
| [`crew-typescript`](packs/crew-typescript) | 0.1.1 | `typescript-developer`, `typescript-tester`, `typescript-reviewer` roles; the `typescript-conventions` skill. Needs crew-core |
| [`crew-java`](packs/crew-java) | 0.1.1 | `java-developer`, `java-tester`, `java-reviewer` roles; the `java-conventions` skill (Maven and Gradle). Needs crew-core |
| [`crew-terraform`](packs/crew-terraform) | 0.1.1 | `terraform-developer`, `terraform-tester`, `terraform-reviewer` roles; the `terraform-conventions` skill (`terraform test`, mocked providers, plan only, never real infrastructure). Needs crew-core |
| [`crew-usage-litellm`](packs/crew-usage-litellm) | 0.1.1 | For Agent Hangar only: a usage extension (`usage-provider/1`) that shows a LiteLLM proxy virtual key's spend, budget and rate limits in Hangar's Account usage. Read-only; off until you turn it on; the key stays in your OS keychain. No roles, so there's nothing to install into an agent |
| `python`, `go` | planned | |
| research, writing, data, ops, personal knowledge | later | non-coding packs |

## The build loop

```
/plan <request>  →  .hangar/plans/<id>.md  →  a person approves it  →  /build
                                                                        │
             for each ready task, in dependency order:                  ▼
   red     tester writes failing tests     the test command fails, only testFiles changed, and
                                           its JUnit report shows a failing test
   green   developer makes them pass       exit code 0, only files changed, tests untouched, and
                                           the report shows the tests that failed now ran and pass
   review  independent, read-only reviewer approve → done; changes → rework;
                                           after 3 rounds → escalated to a person
```

- **One format** for plans and roadmaps: [`docs/plan-format.md`](docs/plan-format.md) (`hangar-plan/1`). A
  plan is Markdown with one ```` ```json hangar-plan ```` block. Agent Hangar reads the same files.
- **Proof comes from the runner, not from a model's word.** The `hangar-plan` skill ships `hangar.mjs`, a
  zero-dependency Node script. It runs each step's test command itself and checks which files changed. It
  records every step in an append-only run log (`.hangar/runs/<plan-id>.jsonl`), and every task's state is
  computed from that log.
- **People decide.** A person approves a plan, and the approval carries a digest, so any later edit shows.
  `hangar.mjs approve` first lists every command the runner will execute. A person decides what happens to an
  escalated task. Outside Agent Hangar, both are `hangar.mjs` commands that refuse to run without an
  interactive terminal. That check is a guard against accidents, not a security boundary: an agent that can run
  shell commands as you could get around it. Enforcement needs a runner the agent cannot drive, such as Agent
  Hangar. (On Windows, Git Bash's mintty shows no terminal to Node.js: use `winpty`, PowerShell or cmd.exe.)
- **Read-only roles are read-only by configuration**: `planner` and `reviewer` get only
  `read, grep, glob, list` (see the table below for where this is not enforced yet).
- **Bounded**: at most 3 review rounds per task and a few attempts per red or green step. Only a person can
  grant more.
- Tasks run one at a time in your checkout. Agent Hangar can give each task its own git worktree; `/build`
  does not.

## Roles

| role | tools | job |
|------|-------|-----|
| `planner` | read, grep, glob, list | Studies the project, and writes the plan and its acceptance tests |
| `tester` | read, write, edit, bash | Writes failing tests, only in the task's `testFiles` |
| `developer` | read, write, edit, bash, todo | Makes them pass, only in the task's `files`; answers review findings |
| `reviewer` | read, grep, glob, list | Checks the change, the tests and the red run; returns a verdict |

Language packs (`crew-<name>`) add roles named `<name>-<role>` (e.g. `typescript-developer` in
`crew-typescript`) and declare them in their `bundle.json` under `"hangar"`. Each language role loads its pack's
conventions skill (`skills:` in its agent file). Roles with `bash` search through it: a Claude Code subagent with
Bash gets no Grep or Glob tool, so only the read-only roles list them.

## Install

Requires Node.js 24 or later.

```bash
git clone https://github.com/myszon01/hangar-crew && cd hangar-crew
npm ci

# one pack into a project, for every agent...
npx agentic-bundle install all --source packs/crew-core --dir ~/code/my-project
# ...or into your user config, for some agents
npx agentic-bundle install claude opencode --source packs/crew-core --scope user

# a language pack goes next to crew-core (each pack has its own managed block)
npx agentic-bundle install all --source packs/crew-typescript --dir ~/code/my-project

# undo
npx agentic-bundle uninstall all --source packs/crew-core --dir ~/code/my-project
```

A plan uses a language pack's roles by listing it in `packs` (`["crew-core", "crew-typescript"]`) and naming its
roles as a task's `owner`, `tester` or `reviewer`. `hangar.mjs check <plan>` verifies those roles from the packs
installed in the project (agentic-bundle's records in `.agentic-bundle/`); `--pack <path to the pack>` checks
against a pack's source instead.

### Running Claude Code without prompts

For `claude -p '/build …'` (or any session you do not watch), allow only what the loop runs, not every `node`
command: `Bash(node *)` lets a role write anywhere `node` can. With `acceptEdits` for the edits inside the
project:

```bash
claude -p '/build .hangar/plans/<plan>.md' --permission-mode acceptEdits --allowedTools \
  "Bash(node .claude/skills/hangar-plan/scripts/hangar.mjs *)" \
  "Bash(git status*)" "Bash(git diff*)" "Bash(git log*)"
```

The first entry covers every step of the loop and the testers' and developers' own test runs: their brief
prints the exact command, `node .claude/skills/hangar-plan/scripts/hangar.mjs try <plan file> <task>`, which
runs the task's test command for them, so the test command itself (`npm test`, `./gradlew test`, …) need not be
allowed. Test commands still run code under test with your permissions, which is what red and green are for;
the runner keeps their reports inside the project (`{report}` is a folder under `.hangar/runs/`). Keep the
default permission mode when a person can answer prompts.

`node scripts/each-pack.mjs <command> …` runs the same command for every pack in `packs/`.

### Support by agent

| | Claude Code | OpenCode | Codex | pi |
|---|:-:|:-:|:-:|:-:|
| `hangar-plan` skill | ✅ | ✅ | ✅ | ✅ |
| `/plan`, `/build` | ✅ | ✅ | user scope only ¹ | ✅ |
| roles as subagents | ✅ | ✅ | ✅ | — ² |
| read-only allowlists enforced | ✅ ³ | ✅ | — ⁴ | — |
| `/build` | ✅ | ✅ | ✅ (with `--scope user`) | — (stops: no subagents) ² |

¹ Codex has no per-project prompts; install with `--scope user`.
² pi has no subagents in agentic-bundle yet. `/plan` works (the session plans read-only itself); `/build`
stops rather than play tester, developer and reviewer in one context.
³ Claude Code offers a subagent only the tools its file lists. agentic-bundle (0.2.2) writes `list` as `Glob`
and preloads each role's `skills:` into it.
⁴ agentic-bundle drops `tools` for Codex agents and writes no `sandbox_mode = "read-only"`, so on Codex the
read-only roles rely on their instructions.

Language packs have the same gaps: on Codex, `typescript-reviewer`, `java-reviewer` and `terraform-reviewer` get no tool limit and
no read-only sandbox, and on pi there are no roles at all, so no language pack's reviewer (nor tester or
developer) runs there.

These gaps belong in agentic-bundle, not in workarounds here; they are tracked there.

## Known limits (later)

- **Test reports come from the run itself.** Red and green read the JUnit report the test command writes, so
  they catch a filter that runs nothing or a command that fails for the wrong reason. They cannot stop code
  under test from writing a fake report into the report folder; the reviewer sees the counts next to the run
  log, which would not match. node:test before Node 24 names no file in its report, so there tests are
  matched by name between red and green only.
- **Terraform guard.** In a project with any Terraform file, the runner runs only direct `terraform` or
  `tofu` calls (no scripts, `make`, `sh -c` or renamed binaries) of a program outside the project, refuses
  any that is not a filtered, plan-only test against mocked providers (or `fmt -check`, `validate`,
  `version`), and runs every command without cloud credentials or `~/.terraformrc`.
- **No app tests in a repository with Terraform.** That rule covers every plan in such a repository, not only
  plans about Terraform. A Terraform file anywhere counts, even under `node_modules/`, and so does a link to a
  folder outside the project. So in a monorepo that keeps an `infra/` folder next to the application, a plan
  cannot run `npm test`, `make`, `pytest` or any other non-Terraform command. That is the price of failing
  safe: the runner cannot tell whether a script or make target calls Terraform. Run app plans in a checkout
  without the Terraform code for now. Scoping the rule to the folders a plan's tasks touch may come later. The cloud metadata service and the network remain reachable, and nothing stops a person
  from running an apply-mode test by hand.
- **`hangar.mjs` is not a security boundary.** The terminal check on `approve` and `intervene`, the hash
  chain and the head file make accidents and casual edits visible; an agent that runs shell commands as you
  can still get around them.
- **Losing the head file.** `.hangar/runs/<plan-id>.head.json` belongs with its log: commit, copy or delete
  the two together. If it is lost, the log is refused until a person runs `hangar.mjs repair-head` in a
  terminal, which rewrites it from the intact log and records a `repair` event.
- **Pinned snapshots.** Snapshot trees are kept under `refs/hangar/<plan-id>/` until the plan's checks pass.
  To stop a plan for good, run `hangar.mjs abandon <plan> --by <you>` in a terminal, then
  `hangar.mjs release <plan>`. Editing the file to say `abandoned` does not count, and editing an abandoned
  plan back is reported by `check`. None of this stops anyone who can run `git update-ref -d` or append to the
  log by hand; it makes the accident visible.
- **Repairs are visible.** A `repair-head` that hides removed events blocks the run and shows up in `check`
  and `status`; one made with no old head at all is only a warning, since nothing can be compared.
- **Speed.** Every snapshot hashes every file that is not ignored, twice per run. That is fine for small and
  medium repositories but slow in very large ones. A cache would have to be one an agent cannot fool: reusing
  a stored hash only when size, inode, mtime and ctime all match, and ctime is safely older than the cache
  (git's racy-file rule), since ctime cannot be set back without changing the clock. Not built yet.
- **Live agents.** `/plan` and `/build` have run end to end in Claude Code with the installed agents, which
  gave the reviewer and planner only `Read`, `Grep` and `Glob`
  ([install trial](docs/trials/2026-12-31-real-install.md)). Since agentic-bundle 0.2.2 each language role gets
  its skill preloaded and the installed `SKILL.md` path in its prompt. Per-task worktrees are not built.
- **Write sets are checked after the fact.** Agent tool lists name tools, not folders, so the tester and the
  developer can both edit any file. `hangar.mjs` catches a tester's change outside `testFiles` at red and a
  developer's change to the tests at green, and refuses or escalates, but only once the file has changed.
- **Rework red** accepts any change to the tests, including a weaker one. The reviewer catches that: its brief
  shows the test changes since its last review, next to the diff from the task's start.
- **Run output.** A run may create files only in output folders: `coverage/`, `junit/` and the folders the
  plan's `outputs` name (each entry starts with a literal folder, such as `out/**`). A folder counts only if
  it did not exist before the plan started, and never if it overlaps a task's files (case ignored). Anything
  else a run writes, or any file it overwrites, is a change to the tests. Ignored files are never seen, so
  `.gitignore` your build output. The reviewer sees run output with its content. **Never put an output folder
  where the build or test runner loads files from** (a Makefile `-include out/*.mk`, jest `roots`, vitest
  `include`, pytest `rootdir`): a run could plant code there unseen. Hangar cannot know what a test command
  loads, so the planner and the person approving check this; `approve` flags every plan with outputs.

## Develop

```bash
npm ci
npm test            # the plan checker, hangar.mjs end to end, and every pack's structure
npm run validate    # agentic-bundle validate, for every pack
npm run build       # dist/<pack>/<agent>/
```

A pack is a folder in `packs/` in the [agentic-bundle harness format](https://github.com/myszon01/agentic-bundle/blob/main/docs/authoring.md)
(`bundle.json`, `AGENTS.md`, `skills/`, `commands/`, `agents/`, `mcp.json`), with `"hangar-pack"` in its
`keywords`. `docs/plan-format.md` is the spec; the copy in
`packs/crew-core/skills/hangar-plan/references/` must stay identical (a test checks it).

In Agent Hangar a pack is loaded for one session, with extra rules (its architecture doc, section 9, has them in
full). Those that change what you write:

- **Names.** In OpenCode and pi, every skill, command and agent becomes `<pack>-<name>` (`crew-java-java-developer`,
  `/crew-core-build`), because OpenCode merges a pack's agent or command into the person's own of the same name,
  and in pi the first one loaded wins. Refer to roles by their role (`tester`, `reviewer`), not by a full name.
  An agent may not be named like a built-in one (`build`, `plan`, `general`, `explore`, `general-purpose`, …).
- **Tools only restrict.** An agent's `tools` is the only tool setting that counts. In OpenCode it becomes `deny`
  for every other tool; the tools it lists follow the person's own permissions. A `permission` map of your own
  (say `edit: {"*.md": deny}`) is not passed on, since agentic-bundle writes permissions from `tools` alone, and
  `allowed-tools`, `permissionMode`, hooks and MCP servers are refused.
- **OpenCode agents are subagents.** `mode: primary` or `all` is refused.

## Releasing

A release publishes, for every pack:

- its **source package**, `@myszon01/<pack>` (e.g. `@myszon01/crew-core`): the pack folder itself plus a
  generated `package.json` (`scripts/source-package.mjs`; no scripts or dependencies, the `hangar-pack`
  keyword, the version from `bundle.json`, `repository.directory`), the LICENSE, and the pack's README (one is
  generated from `bundle.json` when the pack has none). Agent Hangar pins these by version and sha512 and renders them per
  session;
- one **rendered package per agent**, built with `agentic-bundle build <target> --npm`:
  `@myszon01/<pack>-<target>`, e.g. `@myszon01/crew-core-claude`, for using a pack without Hangar. A
  usage-only pack (`crew-usage-litellm`: usage providers, no agents, commands or skills) has none, only its
  source package.

**One-time setup** (before the first release):

1. Turn on 2FA for your npm account. Create a granular access token with read and write access that can publish
   new packages, and that may publish without a 2FA code (the workflow publishes directly; with staging, below,
   it needn't). Choose **All packages**: names not yet on npm can't be selected, and that one token also covers
   Agent Hangar's unscoped `agent-hangar`, so both repositories can use it. A token limited to the `@myszon01`
   scope works here too, but not for Agent Hangar.
2. Move the token into an environment that only the publish jobs can use. In this repository on GitHub:
   1. *Settings → Environments → New environment*, name it `npm`, *Configure environment*.
   2. *Deployment branches and tags*: choose **Selected branches and tags**, then *Add deployment branch or tag
      rule* twice: **Tag** `v*`, and **Branch** `main`.
   3. *Environment secrets → Add environment secret*: name `NPM_TOKEN`, the token as its value.
   4. *Settings → Secrets and variables → Actions → Repository secrets*: delete `NPM_TOKEN` there, so only the
      publish jobs, on a release tag or `main`, can read it. (Until it's moved, a repository secret still works.)
3. Only for staging (below): on your machine, `npm install -g npm@12.2.3 && npm login` (`npm run approve` needs
   npm 12).

**Release steps** (in this order). Hangar Crew is released before Agent Hangar, whose own README continues from
its step 2 (the pins pull request):

1. Merge the version pull request into `main`.
2. Only then create the tag, **on `main`**, from a fresh pull: `git switch main && git pull && git tag v0.1.1 &&
   git push origin v0.1.1`. Never tag a pull request's branch, or tag before the merge. The Release workflow
   checks that the tag's commit is on `main` and that the tag, `package.json` and every `bundle.json` have the
   same version, then **publishes** every package on npm with the `npm` environment's token: pushing the tag is
   the approval.
3. Check that they are live on npm (the workflow's summary lists every package): `npm view
   @myszon01/<package>@<version> version` prints the version only once that exact version is published.
   - **A package shows as staged** (the summary says staged, or `npm view` doesn't find it and npm's website
     lists it under staged): the run staged instead of publishing, because `NPM_PUBLISH_MODE` is `stage`.
     Approve them with `npm run approve` (setup step 3), or clear the variable and re-run the failed jobs.
   - **A publish is stuck "processing"**: npm took the upload but doesn't serve that version yet (as crew-core
     0.1.0 was, with only its `0.0.0-stage` placeholder live). Wait a few minutes and check with `npm view` again.
     If it still isn't there, re-run that package's failed job once (*Actions → the run → Re-run failed jobs*);
     packages already live are skipped. A version npm has taken can't be uploaded again, so if it never appears,
     release the next patch version instead.
4. In Agent Hangar: a pull request fills in its `src/packs/pins.ts` with each pack's published version and sha512
   (never by hand on its `main`); then its version pull request and its tag on `main`.
5. A wrong tag: delete it (`git push origin :refs/tags/v0.1.1`, then `git tag -d v0.1.1`) and tag again.
   **Deleting a GitHub release does not delete its tag**, and a tag that stays can start the workflow again.

`node scripts/packages.mjs --names` lists them all. The root package (`@myszon01/hangar-crew`) is private and never published. All packs share one version:
the tag, `package.json` and every `packs/*/bundle.json` must match.

```bash
# 1. Bump the version on a branch and merge it through a pull request
git switch -c release/v0.2.0 origin/main
npm version minor --no-git-tag-version     # package.json; set the same "version" in every packs/*/bundle.json
git commit -am "chore: release v0.2.0"
git push -u origin release/v0.2.0          # open a PR, get it reviewed, merge it

# 2. Tag main; the tag starts the Release workflow
git switch main && git pull
git tag v0.2.0 && git push origin v0.2.0
```

The Release workflow runs the tests and `validate`, checks the versions, then packs every package (each is
also kept as a workflow artifact) and **publishes** it on npm with `npm publish`. Versions that are already
published are skipped, so re-running a release is safe (it publishes only what's missing; a published version
can't be published again, so a broken one needs a new version). *Actions → Release → Run workflow* does a dry
run: it builds and packs everything but publishes nothing. The workflow's summary lists every package.

**Staging instead (opt-in):** set the repository variable `NPM_PUBLISH_MODE` to `stage` (*Settings → Secrets and
variables → Actions → Variables*). The workflow then *stages* each package with `npm stage publish`, skipping any
already staged, and they stay private until you approve them with 2FA:

```bash
npm run approve                  # or: npm run approve -- --dry-run, npm run approve -- 0.2.0
```

**After v0.1: Trusted Publishing.** When the packages exist, configure npm Trusted Publishing for each one (on
npmjs.com, *Settings → Trusted Publisher → GitHub Actions*, this repository, `release.yml` and the environment
`npm`), then delete the `NPM_TOKEN` secret: releases publish with provenance and no token.

## License

MIT
