# API Contract Testing

This project uses [Pact](https://pact.io) for consumer-driven contract
testing between the web client (consumer) and the API (provider).

## Scope

- Keep public API request and response shapes stable.
- Validate breaking changes before deployment.
- Store generated pacts under `pacts/`.

## How it works

1. **Consumer tests** (`scripts/pact/consumer.pact.test.js`) define the
   expected requests/responses the web app makes to the API. Running them
   generates a pact file under `pacts/`.
2. **Publishing** — the CI/CD workflow (`.github/workflows/contract-tests.yml`)
   publishes generated pacts to the Pact Broker, tagged with the commit SHA
   and branch.
3. **Provider verification** (`scripts/pact/provider.verify.test.js`) replays
   the recorded interactions against a running instance of the API and
   confirms the responses match.
4. **`can-i-deploy`** — before merging, CI runs `pact-broker can-i-deploy` to
   confirm the consumer version is compatible with what's already deployed,
   automatically catching breaking changes.
5. **Versioning** — every pact publish is tagged with the git SHA and branch
   name so historical compatibility can be queried at any time.
6. **Dashboard** — the contract-report job pulls the broker's matrix view and
   uploads it as a build artifact for visibility into contract health.

## Local development

```bash
npm run test:contract:consumer   # generate/update pacts
npm run test:contract:provider   # verify provider against broker pacts
```

## Contract-driven development workflow

- Add or update a consumer interaction in `consumer.pact.test.js` first.
- Run the consumer test to generate the pact.
- Implement the provider change to satisfy the new interaction.
- Run provider verification locally before opening a PR.
- CI re-verifies and blocks the merge via `can-i-deploy` if the contract is
  broken for any currently deployed consumer version.


## OpenAPI contract snapshot review

`scripts/api-contract/` is a dependency-free reviewer that compares two OpenAPI
snapshots and summarizes what would break existing API consumers. It runs in the
`API Breaking Change Detection` workflow (results appear in the job summary and in the
`api-diff-reports` artifact) and locally:

```bash
# Compare the spec on main with your working copy
git show origin/main:apps/api/docs/openapi.json > /tmp/openapi-base.json
npm run api:contract:review -- --base /tmp/openapi-base.json --head apps/api/docs/openapi.json
# --format json for machine output, --output <file> to write to disk,
# --fail-on-breaking to exit 1 when breaking changes exist (2 on bad input)
```

Findings are classified by direction:

| Severity     | Examples                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Breaking** | removed path/operation/response, removed or retyped response property, new required request property or parameter, narrowed request enum, auth now required |
| **Warning**  | deprecated operation, removed (now ignored) request property or parameter, format change, removed response enum                                             |
| **Info**     | new paths, operations, responses, optional properties or parameters                                                                                         |

The report only contains API shape metadata (paths, methods, property names); it never
embeds example payloads, so it is safe to post on PRs. Breaking changes still require a
changeset and an entry in `docs/API_MIGRATION_GUIDE.md`. Tests:
`node --test scripts/api-contract/__tests__/`.
