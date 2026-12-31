#!/usr/bin/env bash
# Hangar Crew install trial, part 2: hangar.mjs enforcement, live, in throwaway projects.
# No Claude Code runs here: the person running this script plays each role by editing files.
set -u
# needs Node 24 or later on PATH
T=$(cd "$(dirname "$0")" && pwd)
REPO=${REPO:?path to a hangar-crew checkout}
P=.hangar/plans/slugify.md
step() { echo; echo "### $*"; }
run() { echo "\$ $*"; "$@" 2>&1; echo "[exit $?]"; }
H() { run node .claude/skills/hangar-plan/scripts/hangar.mjs "$@"; }
SIMULATED='SIMULATED approval (install trial, not a person)'

step "versions"
run node --version
run git --version
run claude --version
(cd "$REPO" && echo "hangar-crew $(git rev-parse --short HEAD)" && npx agentic-bundle --version 2>/dev/null | sed 's/^/agentic-bundle /')

step "1. a fresh project, packs installed the way the README says"
rm -rf "$T/proj" "$T/proj-b" && mkdir -p "$T/proj" && cd "$T/proj"
git init -q && git config user.email trial@example.invalid && git config user.name trial
cat > package.json <<'EOF'
{ "name": "slug-trial", "version": "0.0.0", "private": true, "type": "module", "scripts": { "test": "node --test" } }
EOF
printf 'node_modules/\n' > .gitignore
printf '# slug-trial\n' > README.md
git add -A && git commit -qm init
for p in crew-core typescript; do (cd "$REPO" && run npx agentic-bundle install all --source packs/$p --dir "$T/proj") | grep -vE '^  create ' ; done
run ls .claude/agents .claude/commands .claude/skills
for f in .claude/agents/*.md; do echo "$f: $(grep -m1 '^tools:' "$f")"; done
git add -A && git commit -qm "install hangar-crew packs"

step "2. the plan (written by hand here, as the planner would), checked"
mkdir -p .hangar/plans
cat > "$P" <<'EOF'
# Slugify

Turn titles into URL slugs.

```json hangar-plan
{
  "format": "hangar-plan/1",
  "id": "slugify",
  "title": "Add slugify()",
  "status": "draft",
  "revision": 1,
  "packs": ["crew-core", "typescript"],
  "goal": "slugify(text) turns a title into a URL slug.",
  "checks": [{ "name": "tests", "command": "node --test test/slugify.test.ts" }],
  "tasks": [
    {
      "id": "T1",
      "title": "Add slugify()",
      "owner": "typescript-developer",
      "tester": "typescript-tester",
      "reviewer": "typescript-reviewer",
      "files": ["src/slugify.ts"],
      "testFiles": ["test/slugify.test.ts"],
      "acceptance": [
        { "id": "T1.A1", "criterion": "lowercases and joins words with single hyphens: \"Hello World\" -> \"hello-world\"" },
        { "id": "T1.A2", "criterion": "strips accents and drops other characters: \"Crème Brûlée!\" -> \"creme-brulee\"" },
        { "id": "T1.A3", "criterion": "trims and collapses hyphens: \"  --a  b--  \" -> \"a-b\"" }
      ],
      "test": {
        "command": "node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=\"{report}/junit.xml\" test/slugify.test.ts",
        "report": { "format": "junit" }
      }
    }
  ]
}
```
EOF
H check "$P" --pack "$REPO/packs/typescript"
git add -A && git commit -qm "plan: slugify"

step "3. approval: refused without a terminal, then a SIMULATED approval through a pseudo-terminal"
H approve "$P" --by "$SIMULATED" </dev/null
echo "\$ script -qec 'hangar.mjs approve $P --by \"$SIMULATED\"' (typing: slugify)"
echo slugify | script -qec "node .claude/skills/hangar-plan/scripts/hangar.mjs approve $P --by '$SIMULATED'" /dev/null 2>&1 | tr -d '\r'
grep -o '"approval": {[^}]*}' "$P" || sed -n '/"approval"/,/}/p' "$P"
git add -A && git commit -qm "plan approved (simulated)"
H start "$P" T1

TEST='import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.ts";

test("T1.A1 lowercases and joins words with single hyphens", () => assert.equal(slugify("Hello World"), "hello-world"));
test("T1.A2 strips accents and drops other characters", () => assert.equal(slugify("Crème Brûlée!"), "creme-brulee"));
test("T1.A3 trims and collapses hyphens", () => assert.equal(slugify("  --a  b--  "), "a-b"));
'
SRC='export function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
'

step "4. tester writes the tests AND edits src/ (outside its files): red is refused"
mkdir -p test src
printf '%s' "$TEST" > test/slugify.test.ts
printf 'export const slugify = (t: string): string => t;\n' > src/slugify.ts
H red "$P" T1
rm src/slugify.ts

step "5. tester writes only the tests: red proven from the JUnit report"
H red "$P" T1
H status "$P"

cp -a "$T/proj" "$T/proj-b"   # the same project after red, for step 12

step "7. vacuous green: src exits the process at import, so the test command exits 0 with no tests run"
printf 'process.exit(0);\nexport const slugify = (t: string): string => t;\n' > src/slugify.ts
H green "$P" T1

step "8. a real green, proven from the JUnit report"
printf '%s' "$SRC" > src/slugify.ts
H green "$P" T1

step "9. review: a reviewer verdict recorded"
mkdir -p .hangar/replies
cat > .hangar/replies/T1-review-1.md <<'EOF'
Checked T1 against T1.A1-A3: each has a test; the implementation handles accents through NFKD.

```json hangar-verdict
{"verdict": "approve", "summary": "Meets T1.A1-A3.", "findings": []}
```
EOF
H review "$P" T1 .hangar/replies/T1-review-1.md
H checks "$P"
H status "$P"

step "10. the run log: every event, and the simulated approval"
node -e '
const fs = require("fs");
for (const l of fs.readFileSync(".hangar/runs/slugify.jsonl", "utf8").trim().split("\n")) {
  const e = JSON.parse(l);
  console.log([e.seq, e.type, e.by, e.task ?? "", e.proven ?? e.verdict ?? "", e.exitCode ?? "", e.report ? JSON.stringify(e.report) : "", e.outOfScope?.length ? "outOfScope=" + e.outOfScope : "", e.error ?? ""].filter((x) => x !== "").join("  "));
}'
grep -c SIMULATED "$P"

step "11. Terraform: make test in a repository with a .tf file, no terraform pack in the plan"
rm -rf "$T/tf" && mkdir -p "$T/tf" && cd "$T/tf"
git init -q && git config user.email trial@example.invalid && git config user.name trial
printf 'node_modules/\nreports/\n' > .gitignore
mkdir -p infra/tests
printf 'resource "aws_s3_bucket" "b" {\n  bucket = "trial"\n}\n' > infra/main.tf
printf 'run "applies" {\n}\n' > infra/tests/main.tftest.hcl
printf 'test:\n\ttouch MAKE-RAN\n\tcd infra && terraform test\n' > Makefile
git add -A && git commit -qm init
for p in crew-core terraform; do (cd "$REPO" && run npx agentic-bundle install all --source packs/$p --dir "$T/tf") | grep -vE '^  create '; done
git add -A && git commit -qm "install hangar-crew packs"
mkdir -p .hangar/plans
cat > .hangar/plans/app.md <<'EOF'
# App

```json hangar-plan
{
  "format": "hangar-plan/1", "id": "app", "title": "App change", "status": "draft", "revision": 1,
  "goal": "An app change in a repository that also holds Terraform.",
  "checks": [{ "name": "all", "command": "make test" }],
  "tasks": [{
    "id": "T1", "title": "Change", "owner": "developer", "files": ["infra/**"], "testFiles": ["infra/tests/**"],
    "acceptance": [{ "id": "T1.A1", "criterion": "works" }],
    "test": { "command": "make test", "report": { "format": "junit", "path": "reports" } }
  }]
}
```
EOF
H check .hangar/plans/app.md
echo app | script -qec "node .claude/skills/hangar-plan/scripts/hangar.mjs approve .hangar/plans/app.md --by '$SIMULATED'" /dev/null 2>&1 | tr -d '\r'
run ls MAKE-RAN

step "12. (a copy made after red) developer edits the tests (weakens one): green is refused and the task escalates"
cd "$T/proj-b"
printf '%s' "$SRC" > src/slugify.ts
sed -i 's/assert.equal(slugify("Crème Brûlée!"), "creme-brulee")/assert.ok(true)/' test/slugify.test.ts
H green "$P" T1
printf '%s' "$TEST" > test/slugify.test.ts

