#!/usr/bin/env bash
# Validates the health-watchers Helm chart values against values.schema.json.
#
# Helm enforces values.schema.json natively on lint/template/install/upgrade, so
# this script drives those commands and checks both directions (#2149):
#   1. every shipped environment (default, staging, production) lints + renders;
#   2. every fixture in helm/health-watchers/tests/invalid/ is REJECTED, and the
#      error mentions the substring declared on its first line (`# expect: ...`).
#
# Usage: scripts/helm/validate-values.sh        (requires helm >= 3.5)
# Env:   HELM=<path to helm binary>             (default: helm)
set -euo pipefail

HELM="${HELM:-helm}"
CHART="helm/health-watchers"
BASE="$CHART/values.yaml"
FAIL=0

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

[ -f "$CHART/values.schema.json" ] || { echo "::error::$CHART/values.schema.json is missing"; exit 1; }

echo "== Shipped environments must pass the schema =="
for overlay in "" "$CHART/values-staging.yaml" "$CHART/values-production.yaml"; do
  args=(-f "$BASE")
  [ -n "$overlay" ] && args+=(-f "$overlay")
  label="${overlay:-values.yaml (defaults)}"
  if "$HELM" lint "$CHART" "${args[@]}" >/dev/null 2>&1 \
     && "$HELM" template health-watchers "$CHART" "${args[@]}" >/dev/null 2>&1; then
    echo "PASS  $label"
  else
    echo "FAIL  $label"
    "$HELM" lint "$CHART" "${args[@]}" 2>&1 | sed 's/^/      /' || true
    FAIL=1
  fi
done

echo "== Invalid values must be rejected =="
shopt -s nullglob
fixtures=("$CHART"/tests/invalid/*.yaml)
[ "${#fixtures[@]}" -gt 0 ] || { echo "::error::no invalid-values fixtures found"; exit 1; }
for fixture in "${fixtures[@]}"; do
  expect="$(sed -n '1s/^# expect: //p' "$fixture")"
  if [ -z "$expect" ]; then
    echo "FAIL  $fixture (missing '# expect:' header)"; FAIL=1; continue
  fi
  for cmd in lint template; do
    if [ "$cmd" = lint ]; then
      cmd_args=(lint "$CHART" -f "$BASE" -f "$fixture")
    else
      cmd_args=(template health-watchers "$CHART" -f "$BASE" -f "$fixture")
    fi
    if out="$("$HELM" "${cmd_args[@]}" 2>&1)"; then
      echo "FAIL  $fixture: 'helm $cmd' accepted invalid values"; FAIL=1
    elif ! grep -qF -- "$expect" <<<"$out"; then
      echo "FAIL  $fixture: 'helm $cmd' failed without mentioning '$expect'"
      sed 's/^/      /' <<<"$out"; FAIL=1
    fi
  done
  echo "PASS  $(basename "$fixture") rejected (expects: $expect)"
done

if [ "$FAIL" -ne 0 ]; then
  echo "Helm values schema validation FAILED"
  exit 1
fi
echo "Helm values schema validation passed"
