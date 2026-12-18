# Runbook: Business KPIs & Platform Health

## Overview
Triggered when business-level telemetry (encounters, registrations, active clinics, or core API/DB health) deviates from expected operational bounds.

## Triage Steps
1. Open the Grafana `business-kpis` and `health-watchers-overview` dashboards.
2. Check if the drop correlates with elevated 5xx rates, auth failures, or database latency.
3. Inspect recent deployments or feature flag changes.

## Mitigation
- If correlated with an API or database incident, follow `API_DOWN.md` or `HIGH_ERROR_RATE.md`.
- If isolated to a specific clinic or workflow, inspect structured API logs (without logging PHI) for validation or integration errors.
