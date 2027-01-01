# ADR-012: Outbox for Reliable Event Publish

## Status

Accepted

## Context

Command handlers must append to DynamoDB **and** publish to EventBridge. If the append succeeds but publish fails, projections and SFN never see the event  split-brain between store and consumers.

## Decision

Implement a **transactional outbox** in the event store table:

- Every event row is its own outbox entry, stored with `outboxStatus = PENDING` in the transaction that appends it.
- Nothing publishes from a command handler. `outbox-publisher` sends the stored event to EventBridge and then sets `outboxStatus = PUBLISHED` and `publishedAt`. ADR-016 describes the way from the table to the publisher.
- `outbox-republisher` looks every 5 minutes for events that are still `PENDING` after 5 minutes and publishes them.

Projections and Step Functions consume from EventBridge, at least once, so consumers are idempotent.

## Consequences

**Positive**

- No lost integration events under transient EventBridge failures.
- The republisher recovers stranded events without anyone stepping in.

**Negative**

- Small window of eventual publish latency.
- Must handle duplicate publishes (consumers idempotent  ADR-008).

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Publish before append | Events published for failed commands |
| EventBridge only, no store | Can't replay aggregates; not event sourcing |
| Two-phase commit across AWS | Not available natively |
