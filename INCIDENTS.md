# Hermes — Incident Post-Mortems & Root Cause Analyses (RCA)

This document contains post-mortem write-ups documenting architectural failure modes discovered during development, integration testing, and infrastructure hardening. These write-ups illustrate system debugging, resilience engineering, and architectural remediation — the same format used in production engineering teams.

> **Note**: These are failure modes found by reviewing and testing the code, written up as post-mortems. They are not outages of a production system. No measurements were kept for INC-2026-01 to 03, so their effect is described without numbers. INC-2026-04 is based on a recorded load test, INC-2026-05 on the first document on AWS, INC-2026-06 on an upload of new code.

---

## Index of Incidents

| Incident ID | Severity | Summary | Root Cause |
|---|---|---|---|
| **INC-2026-01** | SEV-1 | Outbox Event Delivery Stagnation under Load | SQS Batch Size & Concurrency Contention |
| **INC-2026-02** | SEV-2 | Out-of-Order Event Projection on Aggregate State | EventBridge Asynchronous Delivery Race Condition |
| **INC-2026-03** | SEV-3 | KMS Throttling Exception on DynamoDB Streams | A new SDK client for every invocation |
| **INC-2026-04** | SEV-2 | 66% of requests rejected in the load test | Lambda concurrency limit of the account |
| **INC-2026-05** | SEV-3 | An execution showed `COMPLETED` a minute late | Two transactions met in one DynamoDB row |
| **INC-2026-06** | SEV-2 | No file could be read for about two minutes after an upload | A library in a format that Lambda does not load with `require()` |

---

## Incident INC-2026-01: Outbox Event Delivery Stagnation

### Summary
During integration testing, event publishing lag between DynamoDB event store writes and EventBridge event emission grew significantly under concurrent load.

### Root Cause Analysis (RCA)
- **Trigger**: Burst of concurrent writes creating `AssetRegistered` and `WorkflowExecutionStarted` events.
- **Mechanism**: The `outbox-publisher` SQS trigger was configured with `batch_size = 1`. SQS messages accumulated faster than Lambda execution concurrency permitted, causing queue backlog.
- **Impact**: Read models lagged behind command execution, though no data was lost (guaranteed by Transactional Outbox pattern).


### Resolution & Prevention
1. `outbox-publisher` takes up to 10 messages per batch (`sqs_batch_size` in `infra/environments/dev/main.tf`) and publishes them in one call.
2. It reports failed messages one by one (`ReportBatchItemFailures`), so one bad message no longer repeats the whole batch.
3. The alarm `hermes-dev-outbox-backlog` fires when the oldest message is older than 5 minutes for 5 minutes in a row.
4. `outbox-republisher` publishes events that are still `PENDING` after 5 minutes.

---

## Incident INC-2026-02: Out-of-Order Event Projection on Aggregate State

### Summary
`execution-read-model` occasionally reflected `ExecutionStatus = 'RUNNING'` after a workflow had already completed, causing transient stale read responses on `GET /executions/{id}`.

### Root Cause Analysis (RCA)
- **Trigger**: Rapid completion of simple workflows where `StepCompleted` and `WorkflowExecutionCompleted` events were fired in close succession.
- **Mechanism**: EventBridge delivers events asynchronously to target rules without guaranteeing a total order across distinct rule targets. `execution-projection` processed `WorkflowExecutionCompleted` before `StepCompleted`.
- **Impact**: Transient read model inconsistency (repaired automatically on subsequent event processing).

### Resolution & Prevention
1. Updated `execution-projection` handler (`services/event-projections/execution-projection/src/handler.ts`) to inspect `event.sequence` number on incoming events.
2. Implemented Optimistic Sequence Guard: ignore incoming events with `sequence < current_sequence` recorded in DynamoDB.
3. The update carries the condition, so DynamoDB itself rejects a late event.
4. Result: a late event never overwrites a newer state. Integration tests deliver events out of order and twice.

---

## Incident INC-2026-03: KMS Throttling Exception on DynamoDB Streams

### Summary
A review of `outbox-publisher` showed that it could run into the request limits of KMS under load.

### Root Cause Analysis (RCA)
- **Mechanism**: The tables and queues are encrypted with a customer-managed key. A new SDK client per invocation means a new connection each time, and no reuse of anything between invocations.
- **Impact**: Longer runtimes, and a risk of throttling errors at high rates. Errors are retried, so no event would be lost.

### Resolution & Prevention
1. Clients are created once, outside the handler, and reused by warm invocations.
2. SQS reuses a data key for 5 minutes by default, and DynamoDB caches table keys itself.
3. Key rotation is on (`enable_key_rotation = true` in `infra/modules/kms-key/main.tf`).

---

## Incident INC-2026-04: Requests Rejected in the Load Test

### Summary
On 26 August 2026, 132 of 200 requests to `POST /assets` failed with HTTP 503 at 10 parallel clients ([`LOAD_TEST.md`](screenshots/aws/tests/test-03/LOAD_TEST.md)).

### Root Cause Analysis (RCA)
- **Evidence**: CloudWatch shows throttled invocations of `command-api` and no function errors.
- **Mechanism**: The function had no concurrency limit of its own, so the limit of the whole account applied. New AWS accounts can start with a low one, such as 10, which all functions share. The value of this account was not recorded, so this is the most likely explanation and not a proven one. Every accepted request also starts workers and projections, which compete for the same slots.
- **Impact**: Two thirds of the requests were rejected. Accepted requests were processed.

### Resolution & Prevention
1. Before inviting people: check `aws lambda get-account-settings` and request the usual limit of 1,000 ([`RUNBOOK.md`](RUNBOOK.md), section 2). **Open: this needs the account owner.**
2. No function reserves concurrency. A reservation would take slots from the others while the limit is low.
3. Workers, projections and the publisher are retried by Step Functions, SQS and EventBridge, so throttling delays them and does not lose events.
4. The load test has to be repeated with the new limit.

---

## Incident INC-2026-05: Completed Execution Shown as Running

### Summary
On 23 December 2026 the first document on AWS was processed in 5 seconds, but `GET /executions/{id}` showed `RUNNING` for another 66 seconds. The smoke test gives up after 60 seconds, so it failed.

### Root Cause Analysis (RCA)
- **Trigger**: The last `StepCompleted` and `WorkflowExecutionCompleted` are written together. They were published 6 ms apart and reached `execution-projection` at the same time.
- **Mechanism**: Both add to the event counter of the tenant, which is one row, in a transaction. DynamoDB does not queue such writes. It refused one with `TransactionConflict`, and the AWS SDK does not repeat this error. The function failed, and Lambda repeats a failed event only after about a minute.
- **Impact**: One status was late. Nothing was lost, and the counters were right. More documents at once would have made it more frequent.
- **Why the tests missed it**: DynamoDB Local never reports these conflicts.

### Resolution & Prevention
1. `execution-projection` and `usage-projection` repeat a refused write at once, up to 14 times within about five seconds (`retryOnConflict` in `shared/event-store/src/conflict.ts`). Lambda's own retry is still there after that.
2. Unit tests make up the conflict. The smoke test passed on AWS on the same day, but no two updates met in that run.
3. On 27 December 2026, three documents were sent to AWS at the same moment. Two updates met and were repeated at once. Every status was right within a second.
4. On 31 December 2026, 50 documents were sent at the same moment. One of 420 events gave up after the 8 attempts of that version, and Lambda's retry handled it 59 seconds later. By the code, one document was missing from the list for that minute, because its start event had not been applied. Its result was right and nothing was lost. After that, the limit was raised to 14 attempts, and the document is now updated even while the counter is busy. The same test then ran without an error, and every document was in the list within 3 seconds.

---

## Incident INC-2026-06: File Reader Crashed after an Upload

### Summary
On 27 December 2026 `ocr-worker` got the new PDF reader and crashed when it started on AWS. A test PDF failed. The saved code of the function was put back after about two minutes. No user's document was affected.

### Root Cause Analysis (RCA)
- **Trigger**: `unpdf`, the PDF library, is only published as an ES module. The compiled worker loaded it with `require()`.
- **Mechanism**: Node.js 22 allows that, but the `nodejs22.x` runtime of Lambda refused it with `ERR_REQUIRE_ESM`. The library was loaded at the start of the file, so text files and photos failed as well.
- **Why the tests missed it**: They ran on plain Node.js 22, also the check that loads every bundle.

### Resolution & Prevention
1. `pdf-text.ts` loads the library with `import()` when a PDF arrives. A problem with it can no longer stop other files.
2. `scripts/bundle-lambdas.sh` loads every bundle with `--no-experimental-require-module`, like Lambda, and reads a small PDF with the finished `ocr-worker`. With the old code, this check fails.
3. The running code was saved before the upload, so this one function could be put back alone. Do this before every upload.
