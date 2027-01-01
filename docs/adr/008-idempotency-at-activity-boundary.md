# ADR-008: Idempotency at Activity Boundary

## Status

Accepted

## Context

EventBridge, SQS, Lambda, and Step Functions all deliver **at least once**. Retries without idempotency duplicate OCR runs, AI spend, and index writes.

## Decision

Every activity worker enforces idempotency with key `(executionId, stepName)`:

1. Load the execution from the event store and look for the step's `StepCompleted`.
2. If it is there, return the recorded output without doing the work again.
3. Steps of one execution run one after another in Step Functions. If two attempts still overlap, the version check lets only one append, and the other returns the recorded output.
4. On success, append `StepCompleted` with the output. Large results, such as the text, go to S3 and the event holds their key.

`command-api` makes `RegisterAsset` idempotent through `assetId`: registering the same asset again returns the first execution.

## Consequences

**Positive**

- Safe retries at every layer.
- Cached outputs enable replay without re-running expensive steps.

**Negative**

- Must store step outputs addressable for replay (S3 + pointer in event).
- Every step reads the execution's events before it works (one query, snapshots keep it short).

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Exactly-once Kafka | Not in serverless stack |
| Trust SFN "RunJob" once | Lambda retries still duplicate |
| Distributed locks (Redis) | Premature; serial steps sufficient for Phase 1 |
