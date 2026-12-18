# Runbook: Payments & Stellar Service Alerts

## Overview
Triggered when the payment expiration job stalls or fails, Stellar service is unreachable/degraded, or payment confirmation rates drop below 95%.

## Triage Steps
1. Check `stellar-service` pod health and logs:
   ```bash
   kubectl get pods -n health-watchers -l app.kubernetes.io/component=stellar-service
   kubectl logs -n health-watchers -l app.kubernetes.io/component=stellar-service --tail=100
   ```
2. Check Stellar Horizon endpoint status in Grafana (`horizon-endpoint-health`, `stellar-payments`).
3. For payment expiration job alerts, filter API logs for `job=payment-expiration-job` and verify MongoDB connectivity.

## Mitigation
- If Horizon primary is degraded, verify automatic failover to fallback Horizon endpoints.
- Restart stuck worker/stellar pods or roll back the Helm release if a regression was introduced.
- Never log raw Stellar secret keys or patient PHI during triage.
