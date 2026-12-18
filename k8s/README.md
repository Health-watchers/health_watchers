# Kubernetes Cluster Policies & Add-ons

> **Single Source of Truth:** All application Kubernetes workloads (API, Web, Stellar Service, Workers, Redis, Ingress, NetworkPolicies, HPAs, PDBs, Backup CronJobs, RBAC, cert-manager ClusterIssuer, and PrometheusRule CRDs) are managed exclusively by the Helm chart in [`helm/health-watchers/`](../helm/health-watchers/).
>
> See the unified deployment guide in [`docs/HELM_DEPLOYMENT.md`](../docs/HELM_DEPLOYMENT.md).

## What Lives Here

Only cluster-wide admission policies and standalone operational scripts remain in `k8s/`:

- `k8s/kyverno-policies/restrict-image-registries-and-tags.yaml` — Enforces immutable image tags (blocks `:latest`) and approved registries (`ghcr.io/health-watchers/*`).
- `k8s/kyverno-policies/verify-image-signatures.yaml` — Verifies cosign OIDC image signatures from GitHub Actions.
- `k8s/kyverno-policies/tests/` — Kyverno CLI policy tests (`kyverno test k8s/kyverno-policies/tests`).
- `k8s/cosign.pub`, `k8s/aws-secrets-manager-policy.json`, `k8s/secret-rotation-lambda.py`, `k8s/mongodb-replica-set-init.js`, `k8s/test-cert-manager.sh`.

## Applying Cluster Policies

```bash
kubectl apply -f k8s/kyverno-policies/restrict-image-registries-and-tags.yaml
kubectl apply -f k8s/kyverno-policies/verify-image-signatures.yaml
```
