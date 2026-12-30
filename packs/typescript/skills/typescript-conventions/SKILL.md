---
name: typescript-conventions
description: How to find and follow a TypeScript or JavaScript project's own toolchain (package manager, test runner, compiler and linter settings, module system) and write narrow test commands for Hangar plans. Use when planning, testing, changing or reviewing TypeScript or JavaScript code.
---

# TypeScript and JavaScript conventions

Read the project before writing anything. Everything below says how to find what the project already does;
it never says to change it.

## Find the toolchain

| what | where to look | use |
|------|---------------|-----|
| package manager | the lockfile: `pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, `bun.lock`/`bun.lockb` → bun, `package-lock.json` → npm; `packageManager` in `package.json` wins | that one, never another |
| test runner | `devDependencies` and `scripts.test` in `package.json`: `vitest`, `jest`, `mocha`, `ava`, or `node --test` | the project's runner and its config |
| TypeScript | `tsconfig.json` (and the files it `extends`), `typescript` in `devDependencies` | its `strict`, `module`, `moduleResolution`, `target`, `paths` |
| module system | `"type"` in `package.json`, file extensions (`.mts`/`.cts`, `.mjs`/`.cjs`), `module` in `tsconfig.json` | the same import style and extensions as the code next to yours |
| lint and format | `eslint.config.*` or `.eslintrc*`, `biome.json`, `.prettierrc*`, `scripts.lint` | the project's rules; no formatting churn |
| monorepo | `workspaces` in `package.json`, `pnpm-workspace.yaml`, `nx.json`, `turbo.json` | run commands in the package that owns the file (`cwd`), or the workspace filter |

If the project has none of these (no test runner), say so; adding one is a decision for a person.

## Narrow test commands (for `test.command`)

One file or one test name, non-interactive, no watch mode, exit code 0 only when the tests pass:

| runner | one file | one name |
|--------|----------|----------|
| vitest | `npx --no vitest run src/x.test.ts` | `npx --no vitest run -t "name"` |
| jest | `npx --no jest src/x.test.ts` | `npx --no jest -t "name"` |
| node:test | `node --test test/x.test.mjs` (TypeScript: `node --test test/x.test.ts` where the project's Node strips types; older Node needs `--experimental-strip-types`) | `node --test --test-name-pattern="name" …` |
| mocha | `npx --no mocha test/x.spec.ts` (with the project's `.mocharc`) | `npx --no mocha -g "name"` |
| ava | `npx --no ava test/x.test.ts` | `npx --no ava -m "name"` |

Every code task also writes a **JUnit report** into `{report}`, so the runner can see which tests ran
(`"report": { "format": "junit" }` next to the command):

| runner | add to the command |
|--------|--------------------|
| vitest | `--reporter=default --reporter=junit --outputFile.junit="{report}/junit.xml"` |
| jest | `--reporters=default --reporters=jest-junit`, with `JEST_JUNIT_OUTPUT_DIR="{report}" JEST_JUNIT_ADD_FILE_ATTRIBUTE=true` before it, and only if the project already has `jest-junit` (adding it is a person's decision) |
| node:test | `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination="{report}/junit.xml"` (before Node 24 its report names no file, so keep the command to the task's own test files) |
| mocha | `--reporter mocha-junit-reporter --reporter-options mochaFile="{report}/junit.xml"`, if the project has it |

**Never run a bare `npx`**: when the package is not installed it downloads and
runs code from the network without asking. Use the `package.json` script (`npm test -- src/x.test.ts`,
`pnpm test …`), or a command that only runs installed packages: `npx --no vitest …`, `npm exec --no -- jest …`,
`pnpm exec`, `yarn <bin>` (yarn 2+), `bun x --no-install`. Keep the flags from `scripts.test`.

Test commands must not watch. Set `CI=true` in the command (`CI=true npm test -- …`) for runners that watch
unless CI is set, such as `react-scripts test` and jest with `--watch` in its script; otherwise the run hangs
until the timeout. Never pass `--watch`, `-u`/`--updateSnapshot`, `--passWithNoTests` or anything else that
makes a run pass without running the tests.

A test that only fails because a type does not exist yet is a compile error, not a red: under vitest, jest
with `ts-jest` `isolatedModules`, `tsx` or Node type stripping, types are erased and the test runs anyway.
Make the failing assertion about behaviour, and import the code the way the developer will create it.

## Type checks (for `checks`)

Put the project's type check and lint in the plan's `checks`, not in a task's test command:
`npx --no tsc --noEmit -p tsconfig.json` (or `scripts.typecheck`), and `scripts.lint` if there is one. They
run once every task is done. With `incremental` or `composite` in `tsconfig.json`, `tsc` writes a
`.tsbuildinfo` file, which counts as a change unless `.gitignore` hides it: pass `--incremental false` (not
possible with `composite`), or point `tsBuildInfoFile` into an output folder, or have a person add
`*.tsbuildinfo` to `.gitignore`.

## Run output

Coverage goes to `coverage/` and JUnit reports to `junit/`, which are output by default. Anything else a run
writes (a `.tsbuildinfo`, `dist/`, a snapshot file) is a change to the tests unless `.gitignore` hides it or it
lands in a new folder listed in `outputs`. **Never** list a folder in `outputs` that the runner loads files
from: jest `roots`, vitest `include`/`setupFiles`, `tsconfig` `include`, or a folder with `__snapshots__`.
