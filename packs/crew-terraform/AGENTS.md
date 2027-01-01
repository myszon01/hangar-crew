# Hangar Crew: Terraform

This project also uses the Hangar Crew **crew-terraform** pack, on top of crew-core. For Terraform tasks a plan can
name `terraform-developer` as the owner, `terraform-tester` as the tester and `terraform-reviewer` as the
reviewer (with `"packs": ["crew-core", "crew-terraform"]`). They follow crew-core's rules and add the project
conventions in the `terraform-conventions` skill.

- Nothing in the build loop touches real infrastructure: never run `terraform apply`, `destroy`, `import`,
  `taint`, `untaint`, `state` (any subcommand that writes), `force-unlock` or `workspace` changes, and never
  `init` against a real backend. Tests run `terraform test` with mocked providers and `command = plan`;
  hangar.mjs refuses any other Terraform command and runs Terraform without cloud credentials. Run a task's
  tests with `hangar.mjs try <plan> <task>`, never a bare `terraform test`.
- Never print, copy or commit secrets: no `terraform output` of sensitive values, no reading `*.tfstate`,
  `*.tfvars` with credentials or `TF_VAR_*`/cloud credential variables.
- `.terraform/`, `.terraform.lock.hcl` and any `*.tfstate*` are never in a task's `files` or `outputs`, and
  never deleted or edited, unless a person asked for exactly that.
