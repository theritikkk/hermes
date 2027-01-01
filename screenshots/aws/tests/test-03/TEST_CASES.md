# Hermes: Test Case Matrix

> **Recorded in August 2026, before the private-beta changes** (up to commit `f486f06`). Since then, sign-in is required, uploads, text recognition with Textract and the fields of invoices were added, and events are stored and published differently. The screenshots show the older version. What has to be recorded again is listed in [`EVIDENCE.md`](../../../../EVIDENCE.md#to-record-again-on-aws).

Two things are listed for every case: the automatic test that checks it now, and what August's AWS run recorded.

- **Automatic**: `PASS` means that the named test passed on 23 December 2026, on the current code, without AWS.
- **AWS, August 2026**: what was seen on the older version. `to do` means that the case has not been seen on AWS.

---

## 1. Matrix

| ID | Scenario | Expected result | Automatic test | Status | AWS, August 2026 |
|---|---|---|---|:---:|---|
| **TC-001** | Upload a file, then `POST /assets` | HTTP 202 with `executionId`; `AssetRegistered` and `WorkflowExecutionStarted` stored in one transaction | `pipeline.integration.test.ts`, `command-handlers` | PASS | Events seen ([07](evidence/07-aws-dynamodb-event-store.png)); one transaction only since December |
| **TC-002** | `POST /assets` without `s3Key` or with broken JSON | HTTP 400, nothing stored | `command-api/handler.test.ts` | PASS | to do |
| **TC-003** | 100 writers append to the same version | 1 succeeds, 99 get `ConcurrencyError` | `concurrency.integration.test.ts` (DynamoDB Local) | PASS | not an AWS test ([16](evidence/16-event-store-concurrency-tests.png)) |
| **TC-004** | An append stores the event and its outbox state together | Every event has `outboxStatus = PENDING` and is published later | `event-store.test.ts`, `pipeline.integration.test.ts` | PASS | Queue exists ([09](evidence/09-aws-sqs-queues.png)); path new since December |
| **TC-005** | `outbox-publisher` sends events to EventBridge | Event on the bus, `outboxStatus = PUBLISHED` | `outbox-publisher` tests, `pipeline.integration.test.ts` | PASS | Bus exists ([04](evidence/04-aws-eventbridge-bus.png)) |
| **TC-006** | EventBridge starts Step Functions | One execution per `WorkflowExecutionStarted` | none: the rule exists only on AWS | | Rule seen ([05](evidence/05-aws-eventbridge-rules.png)) |
| **TC-007** | `document-pipeline-v1` runs | `validate` → `ocr` → `classify` → `extract` → succeeded | `pipeline.integration.test.ts` runs the real template | PASS | 3 steps seen ([03](evidence/03-aws-step-functions.png)); `extract` is new |
| **TC-008** | `validate-worker` checks the file | Damaged, empty, oversized and unsupported files are refused with a reason | `validate-worker/handler.test.ts` | PASS | to do |
| **TC-009** | `ocr-worker` reads the text | Text in S3, pages and confidence in the event | `ocr-worker/handler.test.ts` with recorded Textract answers | PASS | to do with real Textract |
| **TC-010** | `classify-worker` recognises the type | Type and confidence | `classify-worker/handler.test.ts` | PASS | to do |
| **TC-011** | Projections update the read models | Status `COMPLETED` with all steps, also with repeated and late events | `execution-projection.integration.test.ts` | PASS | Item seen ([08](evidence/08-aws-dynamodb-execution-read-model.png)) |
| **TC-012** | `GET /executions/{id}` | HTTP 200 with status, steps and output | `query-api/handler.test.ts`, `pipeline.integration.test.ts` | PASS | to do |
| **TC-013** | A step fails for good | `WorkflowExecutionFailed`, finished steps rolled back in reverse order | `pipeline.integration.test.ts`, `saga-compensator` | PASS | to do |
| **TC-014** | Past state of an execution (`replay-service`) | Same state as a full fold, at every event | JUnit, 23 tests | PASS | not deployed ([18](evidence/18-java-replay-service-tests.png)) |
| **TC-015** | Workflow versions and tenants (`admin-service`) | Lifecycle rules hold | JUnit, 19 tests | PASS | not deployed ([17](evidence/17-java-admin-service-tests.png)) |
| **TC-016** | Python reference workers | Embedding, NER and gateway answer | pytest, 9 tests | PASS | not deployed ([19](evidence/19-python-tests-pass.png)) |
| **TC-017** | A message fails 5 times | Filed as a dead letter, alarm, can be sent again or discarded | `dlq-handler`, `dlq.test.ts`, `pipeline.integration.test.ts` | PASS | Queue empty ([10](evidence/10-aws-sqs-dlq.png)); rest to do |
| **TC-018** | Structured logs and metrics | Log lines with `level`, `service`, `tenantId`; dashboard shows data | `observability` tests for the logs | PASS | Dashboard seen ([11](evidence/11-aws-cloudwatch-dashboard.png)); some graphs were empty and are corrected |
| **TC-019** | Alarms | Fire on dead letters, old outbox messages, failed workflows, Lambda errors | none: AWS only | | Alarms exist ([12](evidence/12-aws-cloudwatch-alarms.png)); firing not tested |
| **TC-020** | A tenant asks for another tenant's data | 403 or 404 | `auth.test.ts`, `property.test.ts`, `pipeline.integration.test.ts` | PASS | to do |
| **TC-021** | SDK and CLI | Upload, wait, text, replay, dead letters | `sdk.test.ts` | PASS | Help screen seen ([13](evidence/13-hermes-cli-help.png)); commands changed |
| **TC-022** | Terraform | `dev` and `staging` with their modules are valid | `terraform-validate.sh` | PASS | [20](evidence/20-terraform-validation-pass.png) |
| **TC-023** | `verify-all.sh` | Every part passes | see section 2 | PASS | [01](evidence/01-monorepo-verification-pass.png) |
| **TC-024** | Load test, smoke (2 clients, 20 requests) | No errors | AWS only | | **DEGRADED**: 18 of 20 accepted ([`LOAD_TEST.md`](LOAD_TEST.md)) |
| **TC-025** | Load test, baseline (10 clients, 200 requests) | No errors | AWS only | | **DEGRADED**: 68 of 200 accepted, the rest HTTP 503 |
| **TC-026** | Load test, stress (25 clients, 1,000 requests) | No errors | AWS only | | **NOT RUN**, stopped after TC-025 |
| **TC-027** | Sign-in | 401 without a token, web page signs in and out | `auth.test.ts`; checked in a browser against the local version | PASS | to do |
| **TC-028** | Fields of an invoice | Total, date, vendor and items; CSV download | `extract-worker/handler.test.ts` with recorded answers | PASS | to do with real Textract |
| **TC-029** | Try a failed document again | New linked execution, earlier results reused | `pipeline.integration.test.ts` | PASS | to do |
| **TC-030** | Daily upload limit | HTTP 429 after 20 files | `uploads.test.ts` | PASS | to do |

---

## 2. Automatic Checks

| | August 2026 | 23 December 2026 |
|---|---:|---:|
| TypeScript unit tests | 260 | 314 |
| TypeScript integration tests | | 24 |
| Java `admin-service` | 19 | 19 |
| Java `replay-service` | 23 | 23 |
| Python `ai-workers` | 9 | 9 |
| **Tests** | **311** | **389** |

The old tests of `replay-service` used a snapshot format and event names that the platform never wrote. They were replaced by tests that start the service and read data in the real format.
