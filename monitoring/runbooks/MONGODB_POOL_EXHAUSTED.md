# Runbook: MongoDB Connection Pool Exhausted

## Overview
Triggered when MongoDB connection pool utilization is saturated or requests are queued waiting for connections.

## Triage Steps
1. Check `MONGODB_POOL_WAIT_QUEUE.md` and Grafana `mongodb-performance` dashboard.
2. Inspect slow queries and active operations in MongoDB (`db.currentOp()`).
3. Check API replica count vs. `MONGO_MAX_POOL_SIZE` (total connections = replicas × `MONGO_MAX_POOL_SIZE`).

## Mitigation
- Identify and kill runaway or unindexed queries.
- Tune `api.env.MONGO_MAX_POOL_SIZE` in Helm values while ensuring total connections remain within MongoDB server limits.
