# Terraform Change Policy

Infrastructure changes can destroy PHI-bearing data stores or weaken network and encryption
boundaries, so they are gated by risk. The `Terraform Change Policy` workflow
(`.github/workflows/terraform-policy.yml`) evaluates every pull request and fails unless the
labels and approvals that its risk level requires are present.

## Risk levels and requirements

| Level  | Triggered by                                                                                                 | Required labels                  | Approvals |
| ------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------- | --------- |
| none   | No change under `terraform/`                                                                                 | —                                | 0         |
| medium | Any other `terraform/` change; destroying a stateless resource; changing IAM, security groups, KMS or TLS    | `infrastructure`                 | 1         |
| high   | Changes under `terraform/bootstrap`, `modules/{database,secrets,backup-dr,networking}`, `environments/production`; destroying or replacing a stateful resource; disabling deletion protection or encryption; lowering backup retention; public ACLs; ingress from `0.0.0.0/0`; IAM `Action:*` on `Resource:*` | `infrastructure`, `high-risk-infra` | 2         |

Approvals are the latest `APPROVED` review per reviewer, excluding the PR author. A later
"changes requested" or dismissal cancels an earlier approval. Apply labels as a maintainer
after reviewing the impact; all rules live in `scripts/terraform-policy/policy.json`.

## Resource-level analysis of a plan

CI has no cloud credentials, so the workflow classifies by changed paths. When you have a
plan, run the deeper check locally (or in your own credentialed job) and paste the report
into the PR:

```bash
terraform plan -out=tfplan && terraform show -json tfplan > plan.json
echo '{"changedFiles":["terraform/environments/production/main.tf"],"labels":["infrastructure"],"approvals":0}' > ctx.json
node scripts/terraform-policy/check.js --context ctx.json --plan plan.json
```

Reports contain only resource addresses, types and a reason. Planned values (which can
include passwords or keys) are never written to output.

## Security model

The workflow uses `pull_request_target` and checks out only the **base** commit, reading the
PR's files, labels and reviews through the API. It never runs code from the PR, so a PR
cannot alter the policy that gates it. Changes to the policy itself land through the normal
review of `scripts/terraform-policy/` and `.github/workflows/`.

Branch protection currently requires a single aggregate check (see `BRANCH_PROTECTION.md`),
so this workflow reports a visible failing check on the PR but is not itself required. To make
the gate blocking, a maintainer can add `Terraform change policy` to the required checks. The
CODEOWNERS entry for `/terraform/` additionally routes these PRs to code owners for review.

Tests: `node --test scripts/terraform-policy/__tests__/policy.test.js`.
