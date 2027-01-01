# Hermes Platform  Senior & Principal Engineer Interview Cheat Sheet

This document contains high-yield Q&A scenarios designed for Staff / Principal / L6+ System Design and Architecture interviews.

---

## SECTION 1: Architecture & Trade-Off Rationale

### Q1: "Why Event Sourcing over traditional CRUD with PostgreSQL or DynamoDB?"
- **Answer**: In workflow execution, **state is a history, not a single point-in-time snapshot**. Traditional CRUD overwrites intermediate states. If a job fails at Step 4 out of 10, a CRUD model cannot answer: *"What exact parameters were passed to Step 2, and what was its output?"*
- **Hermes Design**: Every state transition (`WorkflowExecutionStarted`, `StepCompleted`, `StepFailed`) is an append-only domain event stored in DynamoDB (`EVT#<seq>#<eventId>`). Current state is a derived projection that can be rebuilt at any sequence number or timestamp for time-travel debugging and audit compliance.

---

### Q2: "Why DynamoDB for the Event Store instead of Aurora PostgreSQL?"
- **Answer**: 
  1. **Connection Exhaustion under Lambda Concurrency**: Every running Lambda instance would hold its own connection, so PostgreSQL needs a pool or RDS Proxy. DynamoDB is stateless HTTPS without a connection limit.
  2. **Latency independent of size**: an append touches one partition, whatever the size of the table. And it costs nothing while idle.
  3. **Native Streams Outbox**: DynamoDB Streams feed the outbox without polling threads or a CDC tool.

---

### Q3: "How does Hermes solve the Dual-Write Problem during event appends?"
- **Answer**: Calling EventBridge inline *after* writing to DynamoDB is a dual-write vulnerability. If EventBridge fails or times out after the DynamoDB write succeeds, the event is silently lost from the bus.
- **Hermes Design (Transactional Outbox)**: Command handlers write all `EVT#` items and the `META` version checks in one `TransactWriteItems` call. Each event is stored with `outboxStatus = PENDING`. The table's stream goes through an EventBridge Pipe into an SQS queue, and `outbox-publisher` sends the events to EventBridge and marks them `PUBLISHED`. A failing message is retried 5 times and then filed as a dead letter; `outbox-republisher` picks up whatever is still `PENDING` after 5 minutes.

---

## SECTION 2: The 4 Platform Pillars Deep-Dive

### Q4: "How does a replay avoid running expensive steps again?"
- **Answer**: When replaying from `fromStep = "classify"`, `validate` and `ocr` must not run again, because Textract would be paid twice.
- **Hermes Design**:
  1. `POST /executions/{id}/replay` starts a **new** execution. The old one stays as it is.
  2. The first transaction of the new execution contains the `StepCompleted` events of the earlier steps, marked `reusedFrom`, and their files are copied.
  3. The state machine runs from the start. `runActivity` finds the recorded result of a step and returns it without calling the worker's code. This is the same check that makes retries safe, so there is no special replay path in the workflow.
  4. Results that a rollback deleted cannot be reused, so those steps run again.
- The Java `replay-service` answers a different question: what did the execution look like at event 7, or at 10:42?

---

### Q5: "How does saga compensation handle failures during rollback?"
- **Answer**: A step fails for good, and completed steps have to be undone, last one first. What if undoing fails halfway?
- **Hermes Design**:
  1. `saga-compensator` undoes one step per event. `CompensationCompleted` for one step and `CompensationTriggered` for the step before it are written in one transaction.
  2. If an action fails, Lambda retries it, and then it becomes a dead letter. Redriving it continues exactly there.
  3. The aggregate knows which compensations are done, so a repeated event does nothing.
  4. An action can still run twice if the function dies between the action and the append, so actions must be repeatable. Deleting an S3 object is.

---

### Q6: "How do you handle Event Schema Evolution without breaking historic replays?"
- **Answer**: Historic events in DynamoDB are immutable. If `WorkflowExecutionStarted` v1 is missing a new `priority` field added in v2:
- **Hermes Design (Greg Young Upcaster Pattern)**: `upcastEvent` in `@hermes/event-store` holds a chain of pure functions (v1 → v2, v2 → v3). Whenever an event is read, it runs through the chain before a reducer sees it. The stored item in DynamoDB remains untouched.

---

## SECTION 3: Operations, DLQ & Reliability

### Q7: "What is a Poison Message in Hermes, and how is it handled?"
- **Answer**: A message that fails every time it is delivered. Without a limit it would be retried forever. Hermes marks a message as poison after 5 failed deliveries.
- **Hermes Design**:
  1. After 5 failures SQS moves the message to the dead-letter queue. `dlq-handler` files it in the event store table with the reason and `isPoisonMessage`, and a metric raises an alarm mail.
  2. An operator in the group `Admin` lists the messages with `GET /dlq`, sends one again with `POST /dlq/{id}/redrive` after fixing the cause, or discards it with `DELETE /dlq/{id}` and a mandatory reason.
  3. Nothing is redriven automatically, because the cause is still there. Every action is recorded with who and when, for 90 days.

---

### Q8: "How does loading scale when an aggregate has 10,000 events?"
- **Answer**: Reading 10,000 events for every command costs read units and time.
- **Hermes Design**: `snapshot-trigger` writes a snapshot (`SNAP#<seq>`) every 50 events. Loading reads the latest snapshot and only the events after it, so at most 49 events instead of 10,000. A snapshot carries a `schemaVersion`; one from an older reducer is ignored and the full stream is read.
- `document-pipeline-v1` has 6 to 15 events per document and never reaches a snapshot.
