# Hangar Crew: Java

This project also uses the Hangar Crew **crew-java** pack, on top of crew-core. For Java tasks a plan can name
`java-developer` as the owner, `java-tester` as the tester and `java-reviewer` as the reviewer (with
`"packs": ["crew-core", "crew-java"]`). They follow crew-core's rules and add the project conventions in the
`java-conventions` skill.

- Use the project's own build tool and its wrapper (`./mvnw`, `./gradlew`), Java version, test framework and
  style rules; never switch them or add a dependency or plugin without a person's decision.
- Compiler warnings, nullness and resource handling are part of correctness: code that only works because of
  `@SuppressWarnings`, raw types, swallowed exceptions or an unclosed resource is not done.
