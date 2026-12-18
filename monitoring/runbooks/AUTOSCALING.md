# Runbook: Autoscaling & Resource Saturation

## Overview
Triggered when API pods experience sustained high CPU/memory utilization, HPA hits `maxReplicas`, scaling is limited, or frequent scaling oscillations occur.

## Triage Steps
1. Check HPA status and recent scaling events:
   ```bash
   kubectl get hpa -n health-watchers
   kubectl describe hpa api-hpa -n health-watchers
   ```
2. Inspect pod CPU/memory usage and resource limits:
   ```bash
   kubectl top pods -n health-watchers
   ```
3. Check Grafana dashboards (`auto-scaling`, `api-performance`) for traffic spikes or memory leaks.

## Mitigation
- If traffic growth is legitimate, increase `api.hpa.maxReplicas` via Helm values (`helm/health-watchers/values-production.yaml`) and roll out.
- If a specific deployment introduced a CPU/memory regression, roll back the Helm release:
  ```bash
  helm rollback health-watchers -n health-watchers
  ```
