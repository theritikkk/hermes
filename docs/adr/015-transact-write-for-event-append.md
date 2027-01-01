# ADR-015: TransactWriteItems for Atomic Event Append

## Status

Accepted

## Context

Appending an event to the event store requires writing two separate records: a META row (updating the sequence or aggregate state) and an EVENT row (the actual event payload). Using two separate `PutItem` calls creates a failure window. If the META row advances but the EVENT row write fails, the stream is permanently corrupted as it will be missing an expected sequence number.

## Decision

Use a single **`TransactWriteItems`** call for everything a command writes: its events, and the `META` item of every aggregate it touches. `POST /assets` writes `AssetRegistered` and `WorkflowExecutionStarted` together, so there is never an asset without its execution. The condition on the version in `META` rejects a writer that worked with an old state.

## Consequences

**Positive**
- Stream integrity is guaranteed. Both the META and EVENT records succeed or fail together, preventing partial updates and stream corruption.

**Negative**
- A transaction costs twice the write units. For one document that is about 14 extra units in the event store, or $0.01 per 1,000 documents.
- At most 100 items per transaction.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Single-table with embedded version | Cannot enforce sequence uniqueness cleanly without a separate item to track the sequence constraint. |
| DynamoDB Streams checkpointing | Does not prevent the initial corruption from happening in the event store. |
