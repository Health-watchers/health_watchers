# Runbook: Backup & Disaster Recovery Alerts

## Overview
Triggered when scheduled MongoDB full/oplog backups are stale or failing, backup integrity verification fails, or disaster-recovery drills/RPO/RTO thresholds are breached.

## Triage Steps
1. Inspect backup CronJobs and recent Job logs:
   ```bash
   kubectl get cronjobs,jobs -n health-watchers -l app.kubernetes.io/component=backup
   kubectl logs -n health-watchers job/<failed-job-name>
   ```
2. Verify Pushgateway metrics (`backup_run_last_timestamp`, `backup_job_success`, `backup_verification_status`).
3. Confirm S3 bucket connectivity, KMS/encryption key access, and MongoDB replica set health.

## Mitigation
- Trigger an immediate manual backup run from the CronJob:
  ```bash
  kubectl create job --from=cronjob/mongodb-full-backup manual-full-backup-$(date +%s) -n health-watchers
  ```
- Re-run SHA-256 verification (`ops/backup-verification.sh`) once the backup completes.
- Escalate to Platform On-Call if RPO approaches 24h without a verified full backup.
