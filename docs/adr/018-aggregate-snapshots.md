# ADR-018: Aggregate Snapshots for High-Volume Executions

## Status

Accepted

## Context

As executions accumulate events, replaying 200+ events to process a single step completion becomes wasteful. At high volume, reconstructing aggregate state by folding across unbounded event histories becomes a scaling and latency bottleneck.

## Decision

Every 50 events (configurable via `SNAPSHOT_THRESHOLD`), the `snapshot-trigger` Lambda, which reads the table's stream, writes a `SNAP#` item to the event store table.

Aggregate loading starts from the latest snapshot and replays only the delta events:
- `DynamoEventStore` reads the latest snapshot (`SNAP#<sequence>`) and the events after it.
- The snapshot is built by the same reducer that continues from it (`shared/domain/src/aggregates.ts`).
- Snapshots carry a `schemaVersion`. One from an older reducer is ignored, and the whole stream is read instead.

The document pipeline has 6 to 15 events per execution, so in practice it never reaches the threshold. Snapshots matter for longer workflows.

## Consequences

**Positive**

- Reduces aggregate replay cost and latency from $O(n\text{ total events})$ to $O(n\text{ delta events since last snapshot})$.
- Fewer read units for long-running workflows.

**Negative**

- `schemaVersion` has to be raised whenever the reducer's state changes.
- Adds snapshot trigger worker invocation overhead on every threshold boundary.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Reducing event granularity | Loses audit trail detail and fine-grained replay fidelity. |
| Caching aggregates in Redis | High cache invalidation complexity; introduces stateful Redis infrastructure without solving root replay unboundedness. |
