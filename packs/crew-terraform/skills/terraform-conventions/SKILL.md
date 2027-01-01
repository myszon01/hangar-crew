---
name: terraform-conventions
description: How to find and follow a Terraform project's own toolchain (Terraform version, providers, module layout, terraform test files and mocks, fmt, validate and linters) and write narrow, offline, plan-only test commands for Hangar plans that never touch real infrastructure. Use when planning, testing, changing or reviewing Terraform code.
---

# Terraform conventions

Read the project before writing anything. Everything below says how to find what the project already does;
it never says to change it.

## Never touch real infrastructure

The build loop runs commands on a person's machine, which may hold cloud credentials. So, in a test command,
a check, a reply or a review:

- **Never** `terraform apply`, `destroy`, `import`, `taint`, `untaint`, `refresh`, `force-unlock`, any
  `state` subcommand that writes (`mv`, `rm`, `push`, `replace-provider`), or `workspace new|select|delete`.
- **Never** `terraform init` against the real backend, and never as part of a test command: `init` downloads
  providers and modules and may rewrite `.terraform.lock.hcl`. A person runs it once, offline-safe:
  `terraform init -backend=false -input=false` (from a provider mirror or `TF_PLUGIN_CACHE_DIR` if the
  machine has no network). If `.terraform/` is missing, say so; do not run `init` yourself.
- **Never** a bare `terraform plan` against real providers: it configures them with the machine's
  credentials and reads data sources from the cloud. Plans belong in `terraform test` with mocked providers
  (below). If a person wants a real plan, it is theirs to run, with `-lock=false -input=false` and no backend
  changes.
- `terraform test` runs each `run` block with **`command = apply` by default**, and with a real provider
  that creates real resources (and destroys them afterwards, if it can). Every test file must use
  `command = plan` in every `run` block **and** mock every provider the module uses (`mock_provider`,
  Terraform 1.7+). The runner refuses a test file that does not.
- **Plan-time code and live reads.** A plan still runs `data "external"` programs, reads
  `terraform_remote_state` from a real backend, and reads every provider data source (secrets managers,
  AMI lookups, DNS) from the cloud. In tests, mock the provider and add `override_data` for `external` and
  `terraform_remote_state`.
- Terratest (Go, `go test ./test/...`) and Kitchen-Terraform deploy real infrastructure by design. Do not use
  them for red and green; if the project's only tests are those, say so: whether to run them is a person's
  decision.

## What the runner enforces

`hangar.mjs` checks every test and check command **before it starts** (red runs before any review, so
prompts alone are not enough). In a project with any Terraform file (checked again before every run, so a
`.tf` file you add counts at once), every command must be **one direct
`terraform` or `tofu` call**, by name or path: no `&&`, `;`, pipes, redirections, `$VAR`, assignments
(`TF_CLI_ARGS_test=…`), `env`, `sh -c`, `make`, scripts or a renamed binary such as `tf`. Put separate
commands in separate checks. This applies to every plan in the repository: where Terraform code sits next to an
application, plans for the application cannot run its tests (`npm test`, `make`, …) either. Say so to the
person when you plan, and suggest a checkout without the Terraform code for app work. The runner then refuses a call unless:

- the subcommand is `test`, `fmt -check` (never plain `fmt`, which rewrites files), `validate` or `version`;
- `-chdir` stays in the project, and no `.terraformrc` or `terraform.rc` is in the project;
- `terraform` on `PATH` (or the path you give) is outside the project, and `PATH` has no relative entries.
  The runner starts it by its absolute path and logs that path;
- a `test` names its files with `-filter=` (never the whole suite) and does not use `-cloud-run`;
- every selected test file parses, and every `run` block in it has `command = plan`, written literally;
- every provider the module uses (in `required_providers`, `provider` blocks, resource and data types, in
  the module and its child modules, including a module a `run` tests) has a `mock_provider` **without an
  alias** in that file, the file has no real `provider` blocks, and a run's `providers = { aws = aws }`
  maps only to those mocks;
- `data "external"` and `data "terraform_remote_state"` have an `override_data` (or `external` is mocked),
  and the module sets no backend but `local` and no `cloud { }`;
- no `errored_test.tfstate` is present (see below).

It also runs every command of such a plan with cloud credentials, `TF_VAR_*`, `TF_TOKEN_*`, `TF_CLI_ARGS*` and the plugin cache
removed from the environment, an empty CLI configuration instead of `~/.terraformrc`, credential files pointed at nothing, `AWS_EC2_METADATA_DISABLED=true` and
`CHECKPOINT_DISABLE=1`. That is a second layer, not a sandbox: a cloud metadata service, other credential
files and the network can still be reached, which is why the plan-only check comes first.

To run a task's tests yourself, use `hangar.mjs try <plan> <task>`, which runs them the same
way and records nothing, never a bare `terraform test`.

## Secrets

Never print, log, copy or commit a secret: no `terraform output` of `sensitive` values, no `cat` of
`*.tfstate`, `*.tfstate.backup`, `*.tfvars` that hold credentials, or `crash.log`, and never echo `TF_VAR_*`,
`AWS_*`, `ARM_*`, `GOOGLE_*` or other credential variables. Test files use made-up values
(`"test-password"`), never a real one. A secret in a variable is `sensitive = true`; in an output too.

## Find the toolchain

| what | where to look | use |
|------|---------------|-----|
| Terraform version | `required_version` in `terraform { }`, `.terraform-version` (tfenv), `.tool-versions` (asdf) | features of that version only (`terraform test` needs 1.6, `mock_provider` 1.7, `-junit-xml` 1.11) |
| OpenTofu | `.opentofu-version`, `*.tofu` files, docs or CI calling `tofu` | the `tofu` binary with the same subcommands; check `tofu test -help` for the JUnit flag before planning on it |
| providers | `required_providers`, `.terraform.lock.hcl` (pinned versions, committed) | those versions; never add a provider or bump one without a person |
| modules | root module (where `terraform { }` is), `modules/*`, `module` blocks and their `source` | run tests in the module that owns the file (`test.cwd`) |
| tests | `tests/*.tftest.hcl` (or `-test-directory`), `mock_provider`, `override_resource`, `override_data` | the project's layout and mocking style |
| style and lint | `terraform fmt`, `.tflint.hcl` (tflint), `checkov`/`tfsec`/`trivy` config, pre-commit hooks | the project's rules; no formatting churn |

If the project has no `terraform test` files, say so; adding the first one is fine when the task asks for
tests, but choosing Terratest or another framework is a person's decision.

## Narrow test commands (for `test.command`)

One test file, non-interactive, offline, exit code 0 only when its runs pass, writing a JUnit report:

```
terraform test -no-color -filter=tests/greet.tftest.hcl -junit-xml="{report}/junit.xml"
```

with `"report": { "format": "junit" }`, and `test.cwd` set to the module's folder when it is not the root.

- `-filter` takes the test file's path **relative to the module** (`tests/greet.tftest.hcl`, not
  `greet.tftest.hcl` or `tests`), and can be given more than once. A filter that matches nothing prints
  "could not be found" and **exits 0** with an empty report; the runner refuses that green, but get the path
  right.
- `-junit-xml` works from Terraform 1.11 (it is listed in `terraform test -help` from 1.13). Each `run` block
  is a test case whose `classname` is its test file, so the runner maps it to `testFiles`. On older versions
  there is no report: a person decides whether to upgrade, as the plan cannot prove red or green without one.
- Name each `run` block after its acceptance id: `run "T1_A1_tags_every_bucket"`.
- `-no-color` keeps the log readable. `terraform test` takes its variables from the test file and does not
  prompt; never pass real `-var` values or a `-var-file` with secrets.

What red and green look like:

- A failed `assert` is a `<failure>` ("1 of 1 assertions failed: …"): a red for the right reason.
- An error, such as referring to an output or resource that does not exist yet, is an `<error>`, and the
  file's later runs are `<skipped>`. That is a fine red when the task adds exactly that output, variable or
  resource; say so in the reply.
- A test file that does not parse writes no report at all and fails: not a red, unless the task creates a
  brand-new module (the runner then records a compile-only red).

`terraform test` keeps its state in memory and normally writes nothing to the project, so a task needs no
`outputs`. When a test that applied could not destroy what it created, it writes **`errored_test.tfstate`**
next to the module: real infrastructure may be left running. The runner then stops and runs no Terraform
command until a person has checked the account, cleaned up and deleted the file. Without
`CHECKPOINT_DISABLE` Terraform also writes `~/.terraform.d/checkpoint_signature` (the runner sets it).

## Checks (for `checks`)

Put the project's whole-repo checks in the plan's `checks`, not in a task's test command:
`terraform fmt -check -recursive` (offline), `terraform validate -no-color` (needs `.terraform/` from a
person's `init`), `terraform test` with a `-filter=` for each mocked, plan-only test file (never the whole
suite: it may hold apply-mode integration tests), one command per check. The runner refuses anything else in a
Terraform project, `tflint` and `checkov` included: leave those to the project's CI and say so in the plan.
Never `plan` or `apply` in checks.

## Run output

A plan-only `terraform test` writes nothing to the project. `.terraform/` (providers and modules from `init`) is almost always in
`.gitignore`; if not, have a person ignore it. **Never** list `.terraform/`, `.terraform.lock.hcl` or any
`*.tfstate*` in `files` or `outputs`, and never delete, move or edit them: the lock file pins providers, and
a state file is a record of real infrastructure.
