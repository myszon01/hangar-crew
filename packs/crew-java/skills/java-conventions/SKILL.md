---
name: java-conventions
description: How to find and follow a Java project's own toolchain (Maven or Gradle and their wrappers, Java version, test framework, style and static-analysis rules, modules) and write narrow, offline-safe test commands for Hangar plans. Use when planning, testing, changing or reviewing Java code.
---

# Java conventions

Read the project before writing anything. Everything below says how to find what the project already does;
it never says to change it.

## Find the toolchain

| what | where to look | use |
|------|---------------|-----|
| build tool | `pom.xml` → Maven; `build.gradle(.kts)`, `settings.gradle(.kts)` → Gradle | that one, never the other |
| wrapper | `mvnw`/`mvnw.cmd` and `.mvn/wrapper/`; `gradlew`/`gradlew.bat` and `gradle/wrapper/` | always the wrapper when there is one, so the project's pinned version runs |
| Java version | `maven.compiler.release`/`<release>` in the POM, `java { toolchain { languageVersion … } }` or `sourceCompatibility` in Gradle, `.java-version`, `.sdkmanrc` | only language features of that version |
| test framework | dependencies: `junit-jupiter` (JUnit 5), `junit:junit` (JUnit 4), `testng`; assertions: AssertJ, Hamcrest, Truth; mocks: Mockito | the project's framework and assertion style |
| modules | `<modules>` in the POM, `include(...)` in `settings.gradle` | run in the module that owns the file |
| style and analysis | Checkstyle, Spotless, PMD, SpotBugs, Error Prone, NullAway plugins; `.editorconfig` | the project's rules; no formatting churn |
| nullness | `@Nullable`/`@NonNull` (JSpecify, JetBrains, Checker Framework), `Optional` in signatures | the same convention as the code next to yours |

If the project has no tests or test framework, say so; adding one is a decision for a person.

## Narrow test commands (for `test.command`)

One test class or one method, non-interactive, exit code 0 only when the tests pass:

| build | one class | one method |
|-------|-----------|------------|
| Maven | `./mvnw -B -o test -Dtest=GreeterTest -Dsurefire.failIfNoSpecifiedTests=true` | `-Dtest='GreeterTest#greetsByName'` (see below: prefer the class) |
| Maven, one module | add `-pl core -am` | |
| Gradle | `./gradlew test --offline --console=plain --tests 'com.example.GreeterTest'` | `--tests 'com.example.GreeterTest.greetsByName'` |
| Gradle, one module | `./gradlew :core:test --offline …` | |

- Integration tests (`*IT`, run by Maven Failsafe in `verify`, or a separate Gradle task such as
  `integrationTest`) are not unit tests: for one IT class use
  `./mvnw -B -o verify -Dit.test=OrderIT -Dtest=NoUnitTests -Dsurefire.failIfNoSpecifiedTests=false -Dfailsafe.failIfNoSpecifiedTests=true`
  only when the project already runs Failsafe, and say in the plan that it needs what the ITs need (a
  database, a container). Prefer unit tests for red and green.
- **JUnit report** (every code task has `"report": { "format": "junit" }`, so the runner sees which tests
  ran). Neither Maven nor Gradle can be told from the command line where to write it (Surefire ignores
  `-Dsurefire.reportsDirectory`), so leave `{report}` out and name the build's own report folder:
  `"report": { "format": "junit", "path": "target/surefire-reports" }` (Failsafe: `target/failsafe-reports`;
  Gradle: `build/test-results/test`), or the module's folder in a multi-module build, such as
  `core/target/surefire-reports`. It must be gitignored and hold only reports; the runner deletes the old `*.xml` in it before each run.
- Use the wrapper; fall back to `mvn`/`gradle` only when the project has no wrapper.
- **Offline**: `-o` (Maven) or `--offline` (Gradle), so a run never downloads dependencies or plugins; if the
  local cache is cold, a person primes it once (`./mvnw dependency:go-offline`, `./gradlew build`). Never
  add repositories or plugins to make a run work.
- Batch mode: `-B` (Maven) and `--console=plain` (Gradle) keep output readable and the run non-interactive.
  Never `-q` on a test command: a quiet Maven run that passes prints no `Tests run:` line, so nobody can see
  whether tests ran. A run that executes nothing also leaves the previous run's reports in
  `target/surefire-reports/` or `build/test-results/`, so an old report proves nothing about this run.
- A filter that matches nothing must fail. Gradle fails on its own ("No tests found for given includes").
  Maven fails only for a **class** filter, with `-Dsurefire.failIfNoSpecifiedTests=true`: a method filter
  (`Class#method`) whose method does not exist prints `Tests run: 0` and exits 0. So for Maven, filter by class in
  `test.command`, and if a method filter is needed, check that the output shows `Tests run:` above 0. Never
  pass `-DskipTests`, `-Dmaven.test.skip`, `-x test`, `-Dmaven.test.failure.ignore`,
  `--continue` or `testFailureIgnore`.
- Gradle may report a test task as `UP-TO-DATE` or `FROM-CACHE` without running it. For red and green add
  `--rerun` (Gradle 7.6+: `./gradlew test --rerun --tests …`), or `--rerun-tasks` on older Gradle.

A test that does not compile is not a red: `javac` fails the whole module before any test runs. For a new
method or class, the tester writes the test against the shape the task describes and the run fails on
compilation; that is acceptable only for a **brand-new** class or method the task creates, said in the reply.
Anywhere else, the test must compile and fail on an assertion.

## Checks (for `checks`)

Put the project's full build and its analysis in the plan's `checks`, not in a task's test command:
`./mvnw -B -o verify` or `./gradlew check --offline --console=plain`. They run once every task is done.

## Run output

Build output goes to `target/` (Maven) or `build/` and `.gradle/` (Gradle). These are almost always in
`.gitignore`; if not, a run's class files and reports count as changes, so have a person ignore them. Do
not list them in `outputs` either: the build loads classes and resources from there. **Never** list a folder
in `outputs` that the build loads files from (`src/`, `target/`, `build/`, a resources folder).
