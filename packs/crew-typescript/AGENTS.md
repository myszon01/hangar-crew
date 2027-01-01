# Hangar Crew: TypeScript

This project also uses the Hangar Crew **crew-typescript** pack, on top of crew-core. For TypeScript and
JavaScript tasks a plan can name `typescript-developer` as the owner, `typescript-tester` as the tester and
`typescript-reviewer` as the reviewer (with `"packs": ["crew-core", "crew-typescript"]`). They follow crew-core's
rules and add the project conventions in the `typescript-conventions` skill.

- Use the project's own package manager, test runner, compiler settings and linter; never switch them or add
  a dependency without a person's decision.
- Type checking is part of correctness: code that only passes because of `any`, `@ts-ignore`, `as` casts or
  non-null assertions is not done.
