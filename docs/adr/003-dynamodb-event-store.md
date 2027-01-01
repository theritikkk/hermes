# ADR-003: DynamoDB as Event Store

## Status

Accepted

## Context

The event store must support append-only writes at burst concurrency (Lambda scale), keyed lookups by aggregate (`executionId`), and optional streaming to projections. Postgres connection pools exhaust under bursty Lambda writers; self-managed Kafka is out of scope.

## Decision

Store domain events in a **DynamoDB single-table** design:

```
PK: AGG#WorkflowExecution#{executionId}
SK: EVT#{sequence}#{eventId}
Attributes: eventType, eventVersion, tenantId, correlationId, occurredAt, payload, outboxStatus, publishedAt

SK: META                      current version of the aggregate, for the concurrency check
SK: SNAP#{sequence}           snapshot (ADR-018)
```

GSI for tenant-scoped listings:

```
GSI1 PK: TENANT#{tenantId}#{aggregateType}
GSI1 SK: {occurredAt}
```

Optimistic concurrency through a condition on the version in the `META` item, in the same transaction (ADR-015).

The table also holds daily upload counters (`QUOTA#{tenantId}#{userId}` / `UPLOADS#{date}`) and dead letters (`DLQ#{queue}` / `MSG#{id}`), which expire on their own.

## Consequences

**Positive**

- On-demand scaling matches serverless burst pattern.
- The table's own stream feeds the outbox (ADR-016).
- Replay of an aggregate is one query on one partition.

**Negative**

- A transaction covers at most 100 items, so work that spans steps uses compensation (ADR-019).
- Event payload size limits (400KB item)  large outputs go to S3, event stores reference.
- Query patterns beyond designed GSIs require new GSIs or scan (avoid scans).

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| PostgreSQL event table | Connection pool pressure at Lambda concurrency |
| EventBridge as store | Not durable as SoR; no aggregate stream replay |
| S3 event log | No conditional append / concurrency control |
