# Runbook: CDN Cache & Cloud Cost Alerts

## Overview
Triggered when CDN cache hit ratio drops, origin error rate spikes, or daily/monthly infrastructure and backup storage costs exceed budget thresholds.

## Triage Steps
1. Review Grafana `cost-tracking` and CDN dashboards to identify the offending service or S3 prefix.
2. For CDN alerts, inspect `Cache-Control` headers on recent web releases and verify origin health.
3. For cost alerts, verify S3 lifecycle rules (Glacier transition & 35-day retention) and check for runaway autoscaling or orphaned PVCs.

## Mitigation
- Restore expected `Cache-Control` headers and invalidate stale CDN paths if needed.
- Run the weekly backup cost report (`scripts/backup/backup-cost-report.sh`) and prune expired non-compliant artifacts.
