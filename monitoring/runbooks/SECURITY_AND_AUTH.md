# Runbook: Security & Authentication Anomalies

## Overview
Triggered on sustained spikes in 401/403/429 responses, Redis rate-limiter fallback to in-memory store, or subscription limit abuse.

## Triage Steps
1. Open the Grafana `security` dashboard to identify affected endpoints and source patterns (IP ranges, user agents, clinic IDs).
2. For `RateLimitMemoryBackendInUse`, check Redis health (`REDIS_CACHE_DOWN.md`) and `REDIS_URL` configuration immediately.
3. For auth/forbidden spikes, verify whether a broken client release or credential-stuffing attack is underway.

## Mitigation
- Block abusive IPs/CIDRs at the WAF or Ingress layer.
- Restore Redis connectivity so distributed rate limiting is enforced across all API replicas.
- Escalate suspected unauthorized access or PHI exposure immediately to Security On-Call.
