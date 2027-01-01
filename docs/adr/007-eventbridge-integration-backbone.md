# ADR-007: EventBridge as Integration Backbone

## Status

Accepted

## Context

After events append to the store, multiple consumers react: Step Functions (start/continue flows), projections (read models), future webhooks/billing. Point-to-point Lambda invokes don't scale fan-out and lack schema contracts.

## Decision

Use a **single EventBridge bus** (`hermes-dev-events`) for integration events:

- Events reach the bus only through the outbox (ADR-012, ADR-016).
- Rules route by `detail-type` (e.g., `WorkflowExecutionStarted`, `StepCompleted`).
- **`WorkflowExecutionStarted`  Step Functions** is a native EventBridge target (IAM role + input transformer), not a Lambda intermediary.
- **`StepCompleted` / terminal events  projection Lambdas** via separate rules.
- Event schemas registered in `shared/event-schemas/` and validated in CI.

**SNS is not used between services**: EventBridge fans out to several targets with filters. It remains only for alarm mails.

## Consequences

**Positive**

- Decoupled consumers; add projection without changing command handler.
- Schemas in the repository, checked by contract tests.
- Built-in archive/replay to debug consumer issues.

**Negative**

- At-least-once delivery  all consumers must be idempotent.
- Slight latency vs direct invoke (acceptable for async platform).

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| SNS + SQS fan-out | Two systems; EventBridge filtering is sufficient |
| Direct Lambda invoke chain | Tight coupling; no schema contract surface |
| Lambda glue to StartExecution | Redundant; EventBridge supports Step Functions as a first-class target |
| Kinesis | Overkill ops for v1; shard management |
