# ADR-019: Saga Compensation for Multi-Step Workflows

## Status

Accepted

## Context

When a multi-step workflow fails permanently on step $N$, steps $1 \dots N-1$ may have already executed external side effects (e.g., reserved inventory, sent notifications, provisioned resources) that require programmatic rollback or compensation.

## Decision

`shared/domain/src/workflow-definitions.ts` names the compensation of each step. In `document-pipeline-v1` that is `ocr`, whose compensation deletes the text it stored in S3. The other steps leave nothing behind, so they have none.

When a step has used up its retries, or reports a `NonRetryableError`:

1. The state machine's `Catch` leads to `CompensateSaga`, which calls the `saga-compensator` Lambda.
2. It appends `WorkflowExecutionFailed` and `CompensationTriggered` for the last completed step that has a compensation, in one transaction.
3. EventBridge brings `CompensationTriggered` back to `saga-compensator`. It runs the action and appends `CompensationCompleted` together with `CompensationTriggered` for the step before.

So steps are undone one at a time, last completed first, and the progress is in the event store.

## Consequences

**Positive**

- A rollback that was interrupted continues where it stopped.
- A repeated event finds `CompensationCompleted` and does nothing.
- The execution shows `compensationStatus`: `COMPENSATING`, then `COMPENSATED`.

**Negative**

- Compensation is asynchronous.
- If a compensation execution itself fails, the message lands in the DLQ and alerts operators; redriving it (`POST /dlq/{id}/redrive`) resumes the rollback.
- An action can run twice if the function dies between the action and the append, so actions must be repeatable. Deleting objects is.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| Two-Phase Commit (2PC) | Requires distributed lock coordination across autonomous microservices; incompatible with serverless Lambda boundaries. |
| Pure choreography-based saga | Difficult to trace globally; lacks centralized failure detection and auditability. |
