# Fixture: a plan part-way through a build

Prose outside the block is ignored by readers.

```json
{ "this": "is an ordinary json block and must be ignored" }
```

```json hangar-plan
{
  "format": "hangar-plan/1",
  "id": "greeting",
  "title": "Add a greeting",
  "status": "in-progress",
  "revision": 2,
  "goal": "The CLI prints a greeting.",
  "packs": ["crew-core"],
  "decisions": [{ "id": "D1", "text": "English only.", "status": "decided", "by": "human" }],
  "checks": [{ "name": "all", "command": "npm test" }],
  "limits": { "maxReviewRounds": 3, "maxAttempts": 2 },
  "approval": { "by": "founder", "at": "2026-12-30T10:00:00Z", "revision": 2 },
  "history": [{ "revision": 1, "at": "2026-12-30T09:00:00Z", "by": "founder", "changes": "Split T2 out of T1." }],
  "x-hangar": { "board": "left" },
  "tasks": [
    {
      "id": "T1",
      "title": "Add greet()",
      "owner": "developer",
      "files": ["src/greet.js", "test/greet.test.js"],
      "acceptance": [{ "id": "T1.A1", "criterion": "greet('Ada') returns 'Hello, Ada!'", "testRef": "test/greet.test.js::greets by name" }],
      "test": { "command": "node --test test/greet.test.js" },
      "status": "done",
      "rounds": 2,
      "evidence": [
        { "phase": "red", "at": "2026-12-30T10:01:00Z", "by": "build", "command": "node --test test/greet.test.js", "exitCode": 1 },
        { "phase": "green", "at": "2026-12-30T10:02:00Z", "by": "build", "command": "node --test test/greet.test.js", "exitCode": 0, "tree": "abc" },
        { "phase": "review", "at": "2026-12-30T10:03:00Z", "by": "reviewer", "round": 1, "verdict": { "verdict": "changes", "summary": "Missing punctuation.", "findings": [{ "severity": "major", "issue": "No '!'", "evidence": "src/greet.js:2" }] } },
        { "phase": "green", "at": "2026-12-30T10:04:00Z", "by": "build", "command": "node --test test/greet.test.js", "exitCode": 0, "tree": "def" },
        { "phase": "review", "at": "2026-12-30T10:05:00Z", "by": "reviewer", "round": 2, "verdict": { "verdict": "approve", "summary": "Good.", "findings": [{ "severity": "nit", "issue": "Name", "evidence": "src/greet.js:1" }] } }
      ]
    },
    {
      "id": "T2",
      "title": "Wire greet() into the CLI",
      "owner": "developer",
      "dependsOn": ["T1"],
      "files": ["src/cli/**"],
      "acceptance": [{ "id": "T2.A1", "criterion": "`cli Ada` prints the greeting" }],
      "test": { "command": "node --test test/cli.test.js", "timeoutSeconds": 60 },
      "status": "pending"
    },
    {
      "id": "T3",
      "title": "Document it",
      "kind": "change",
      "owner": "developer",
      "description": "README only.",
      "dependsOn": ["T2"],
      "files": ["README.md"],
      "test": { "command": "test -s README.md" },
      "status": "pending"
    },
    {
      "id": "T4",
      "title": "Localisation (later)",
      "kind": "plan",
      "owner": "planner",
      "plan": "l10n.md",
      "status": "pending"
    }
  ]
}
```
