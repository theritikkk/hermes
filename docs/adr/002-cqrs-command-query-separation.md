# ADR-002: CQRS Command/Query Separation

## Status

Accepted

## Context

A single service that handles uploads, runs activities, and serves dashboard queries couples scaling profiles, encourages N+1 query patterns in write handlers, and makes it easy to accidentally leak write invariants into read paths (e.g., trusting client-supplied `tenantId` in a GET handler).

## Decision

Apply **CQRS explicitly**:

| Path | Entry | Writes | Reads |
|------|-------|--------|-------|
| Command | `command-api` | Append events (the outbox publishes them) | Ack only (`executionId`, `events`) |
| Query | `query-api` | None | Read models in DynamoDB, and the OCR text in S3 |

Projection Lambdas (`event-projections`) are the **only** writers to read models (except rebuild jobs).

## Consequences

**Positive**

- Read models optimized per query (an index for the latest executions, optional OpenSearch for text).
- Command handlers stay small and testable.
- Clear security boundary: query-api never appends events.

**Negative**

- Eventual consistency on reads  UI must tolerate short lag.
- More components than a monolith.
- A full projection rebuild is an operational procedure ([`RUNBOOK.md`](../../RUNBOOK.md), section 11).

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| CRUD with separate read replicas | Still one model; replay and audit remain bolted on |
| GraphQL single endpoint | Hides but doesn't remove coupling; mutations would still mix concerns |
