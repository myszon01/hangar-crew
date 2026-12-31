# hangar-crew — contributor notes

- Zero runtime dependencies; Node >= 24, ESM. agentic-bundle (`@myszon01/agentic-bundle`) is the only dev
  dependency. Keep it that way.
- Each folder in `packs/` is one agentic-bundle harness (one pack), with `"hangar-pack"` in its keywords.
  Tool-specific knowledge belongs in agentic-bundle, not in packs: if a target lacks something, record the
  gap (an issue or the pull request) instead of working around it here.
- `docs/plan-format.md` is the versioned spec Agent Hangar reads. Change it and
  `packs/crew-core/skills/hangar-plan/references/plan-format.md` together, update the checker
  (`check-plan.mjs`) and the changelog, and bump the format to `hangar-plan/2` for anything not additive.
- Run `npm test` and `npm run validate` before committing.
