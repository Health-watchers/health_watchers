# Docker & Compose Configuration

Complements the root [`docker-compose.yml`](../docker-compose.yml),
`scripts/docker-build.sh`, and `docs/DOCKER_OPTIMIZATION.md` with unified
Compose profiles and CI-focused build tooling for faster, smaller, and
cleaner Docker builds.

## Compose Files

- **`docker-compose.yml`** — single source of truth for all local and
  infrastructure services, organized by profile:
  - `core` — MongoDB, Redis, API (`:3001`), Web (`:3000`), Stellar service (`:3002`), Jaeger (`:16686`)
  - `dev-tools` — mongo-express (`:8081`) and Jaeger
  - `monitoring` — Prometheus (`:9090`), Grafana (`:3003`), AlertManager (`:9093`), node-exporter
  - `elk` — Elasticsearch (`:9200`), Logstash, Kibana (`:5601`)
  - `replica` — MongoDB 3-node replica set + arbiter
  - `stellar` — Stellar service
- **`docker-compose.prod.yml`** — production override file applied on top of
  `docker-compose.yml` (`docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile core up -d`).
  Switches to `Dockerfile.prod`, disables hot-reload mounts, enables Redis
  authentication, sets `restart: always`, and enforces resource limits.

```bash
# Local development (recommended)
docker compose --profile core up -d

# Local development + database UI
docker compose --profile core --profile dev-tools up -d

# Production override
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile core up -d
```

## Build Optimization Tools

- **`docker/base/Dockerfile.base`** — shared base image with common
  Node.js build tooling (pnpm, typescript, turbo) so per-service builds
  don't reinstall shared dependencies on every run.
- **`scripts/docker-buildkit-ci.sh`** — CI build script that:
  - Enables BuildKit and uses `buildx` with registry-backed layer caching
    (`--cache-from`/`--cache-to`) so unchanged layers aren't rebuilt.
  - Tracks build duration and emits a GitHub Actions warning if a build
    exceeds the 5-minute budget.
  - Reports final image size to the job summary.
  - Runs a Trivy vulnerability scan (CRITICAL/HIGH) before pushing, failing
    the build on unresolved findings.
- **`scripts/docker-registry-cleanup.sh`** — registry cleanup automation
  that deletes untagged manifests older than a retention window and prunes
  old tagged versions beyond a configurable "keep last N" count.

## Image tagging strategy

- `latest` — most recent successful build of `main`.
- `<git-sha>` — immutable, always pushed, used for deployments/rollback.
- `<semver>` (e.g. `v1.4.2`) — pushed on release tags only.
- `pr-<number>` — ephemeral, built for PR preview environments and cleaned
  up by `docker-registry-cleanup.sh` after merge/close.

## Pull-through caching

For local development and self-hosted CI runners, configure Docker to use
a pull-through cache mirror to avoid repeated pulls from the upstream
registry:

```json
// /etc/docker/daemon.json
{
  "registry-mirrors": ["https://mirror.gcr.io"]
}
```

## Acceptance criteria mapping

| Criterion | Where |
|---|---|
| Builds complete in <5 minutes | `BUILD_TIME_BUDGET_SEC` alert in `docker-buildkit-ci.sh` |
| Image sizes optimized | Alpine + multi-stage base image, size reported in job summary |
| Caching reduces rebuild time | `--cache-from`/`--cache-to` registry cache in `docker-buildkit-ci.sh` |
| Registry stays clean | `docker-registry-cleanup.sh` retention + pruning |
