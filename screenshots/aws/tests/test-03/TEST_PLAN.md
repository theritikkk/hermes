# Hermes — Comprehensive Test Plan & Verification Strategy

**Version:** 1.0.0  
**Target Environment:** AWS (`ap-south-1`)  
**Scope:** Event-Sourced Workflow Orchestration Platform across TypeScript, Java, Python, and Terraform Infrastructure  

> The plan describes the current version. Results are in [`TEST_CASES.md`](TEST_CASES.md), and how to run the tests is in [`TESTING.md`](../../../../TESTING.md).

---

## 1. Testing Objectives

The tests have to show that:

1. **No event is lost.** An event is stored together with its outbox state in one transaction and is published later, even if publishing fails at first.
2. **Events of an aggregate have one order.** Two writers can never store the same version.
3. **Read models become correct**, also when events arrive twice or out of order.
4. **Repeating a step does no harm.** A step that runs again returns the recorded result, and a failed workflow rolls back its finished steps.
5. **Tenants are separated**, and every route needs a valid token and the right role.
6. **The infrastructure code is valid** for `dev` and `staging`.

---

## 2. System Under Test (SUT)

```mermaid
flowchart TD
    Client["Web page / SDK / CLI"] -->|POST /uploads, /assets| CmdAPI["command-api"]
    CmdAPI -->|TransactWriteItems| EventStore[("Event store, outboxStatus = PENDING")]
    EventStore -->|DynamoDB stream| Pipe["EventBridge Pipe"]
    Pipe --> Queue["SQS outbox queue"]
    Queue --> Publisher["outbox-publisher"]
    Publisher -->|PutEvents| EventBridge["EventBridge hermes-dev-events"]
    EventBridge --> SFN["Step Functions document-pipeline-v1"]
    EventBridge --> ProjWorker["Projections"]
    ProjWorker --> ReadModel[("6 read models")]

    subgraph Pipeline
        SFN --> Validate["validate-worker"]
        Validate --> OCR["ocr-worker (Textract)"]
        OCR --> Classify["classify-worker"]
        Classify --> Extract["extract-worker (invoices, receipts)"]
    end
    Pipeline -->|StepCompleted| EventStore

    QueryClient["Web page / SDK / CLI"] -->|GET /executions| QueryAPI["query-api"]
    QueryAPI --> ReadModel
```

The system has 14 Lambda functions in its default configuration (15 with OpenSearch), 7 DynamoDB tables, one event bus with an archive, the outbox queue with its dead-letter queue, and the Step Functions pipeline. The two Java services and the Python workers are tested but not deployed.

---

## 3. Test Environments

| Environment | Purpose | What it uses |
|---|---|---|
| **Unit tests** | Quick feedback | Node.js 20 or newer, Java 25, Python 3.13; AWS clients are mocked |
| **Integration tests** (`npm run test:integration`) | Real reads and writes, the complete pipeline | DynamoDB Local (Amazon's engine) and moto for S3, SQS and Cognito |
| **Local product** (`npm run local`) | Trying the web pages and the API | The same, with a sample answer in place of Textract |
| **AWS dev** (`ap-south-1`) | Smoke test, load test, evidence | `infra/environments/dev` |
| **AWS staging** (`ap-south-1`) | Not deployed so far | `infra/environments/staging` |

---

## 4. Functional Testing

Functional testing validates domain invariants, aggregate behavior, command handling, and query resolution:

- **Command API Handlers**: Validates request parsing, token claims (tenant, groups), input checks, and 202 Accepted response formatting.
- **Query API Handlers**: Verifies lookups of executions, recognised text, assets, workflows, tenants, metrics and the audit trail.
- **Domain Aggregates (`ExecutionAggregate`, `AssetAggregate`)**: Verifies state mutation rules (for example, a finished execution accepts no further results).
- **Property-Based Testing**: Utilizes `fast-check` in `shared/domain/src/property.test.ts` and `shared/event-store/src/property-replay.test.ts` to generate random event streams. A failing stream is reduced to the smallest one that still fails.

---

## 5. Integration Testing

- **Concurrency** (`concurrency.integration.test.ts`): 100 writers race for one version on DynamoDB Local.
- **Projections** (`execution-projection.integration.test.ts`, `usage-projection.integration.test.ts`): events delivered twice, late and out of order lead to the same read model.
- **Pipeline** (`scripts/local/pipeline.integration.test.ts`): sign-in, upload, the real state machine template with the real workers, results, a failing step with rollback, replay, dead letters and tenant separation.

---

## 6. Contract Testing & Schema Evolution

Old events must stay readable:

- **Schema Validation**: JSON Schemas in `shared/event-schemas/` describe the payloads. The contract tests compare them with the events that the code writes.
- **Event Upcasting Pipeline**: Events are lifted to the current version whenever they are read (`WorkflowExecutionStarted` v1 → v2 → v3).
- **Compatibility Matrix**: Contract tests in `shared/event-schemas/event-schemas.test.ts` assert that older payloads can be deserialized by current handlers without runtime exceptions.

---

## 7. Infrastructure-as-Code Validation

Infrastructure is strictly managed via Terraform modules:

- **Static Analysis**: `terraform validate` runs for `dev` and `staging`, which checks the 17 modules they use, and `terraform fmt` runs for all files. The modules `lambda`, `multi-region-dr` and `rds-postgres` are not used by either.
- **Module Coverage**: Validates SQS DLQs, DynamoDB tables with PITR (Point-In-Time Recovery), KMS customer managed keys, EventBridge archive retention rules, IAM least-privilege policies, and CloudWatch alarm thresholds.
- **Automated Validation Script**: `./scripts/terraform-validate.sh` runs both checks without access to AWS.

---

## 8. End-to-End Testing

The critical path is validated via automated end-to-end suites:

- **Smoke test (`scripts/smoke-test.sh`)** on AWS, with a token from `scripts/get-token.sh`: uploads a file, starts the pipeline, waits for the result, reads it through the API, and checks that the dead-letter queue is empty and that the API refuses requests without a token.
- **Without AWS**: `pipeline.integration.test.ts` covers the same path.

---

## 9. Failure & Saga Compensation Testing

Distributed workflow resilience is tested against synthetic faults:

- **Retries**: Step Functions repeats a step after temporary errors, with growing pauses.
- **Permanent errors**: a damaged or unsupported file fails at once with a reason that the user sees.
- **Rollback**: `WorkflowExecutionFailed` starts `saga-compensator`, which undoes the finished steps in reverse order and records each one.

---

## 10. Replay & Time Travel Testing

- **Try again** (`POST /executions/{id}/replay`, TypeScript): a new, linked execution takes over the results of earlier steps. The old history stays as it is.
- **Past states** (`replay-service`, Java): the state of an execution at any event, from a snapshot plus the later events. The tests compare it with a complete fold at every event.

---

## 11. Dead Letter Queue (DLQ) & Poison Pill Handling

- **Dead-letter queue**: a message that failed 5 times moves to `hermes-dev-outbox-dlq`.
- **`dlq-handler`** files it with the reason and raises an alarm. Admins list, send again or discard it through `/dlq`.
- **`outbox-republisher`** publishes events that are still pending after 5 minutes.

---

## 12. Observability & Telemetry Testing

- **Structured JSON Logging**: `@hermes/observability` standardizes log outputs with `level`, `service`, `message`, `timestamp`, `traceId`, `tenantId` and `executionId`.
- **CloudWatch Dashboards**: `hermes-dev-observability-dashboard` aggregates API request rates, Step Function execution success/failure ratios, and Lambda durations.
- **CloudWatch Alarms**: Dead letters, the age of the oldest outbox message, failed workflows and Lambda errors. That they fire has to be tested on AWS.

---

## 13. Load & Performance Testing

- **Safety-First Load Harness**: Node.js/TypeScript harness (`scripts/load-test.ts`) and k6 script (`benchmarks/k6/load-test.js`) test API throughput without overloading cloud dependencies.
- **Test Profiles**:
  - `smoke`: Concurrency 2, 20 requests.
  - `baseline`: Concurrency 10, 200 requests.
  - `stress`: Concurrency 25, 1000 requests.
- **Targets** (not measured yet with the current version):
  - Ingestion `POST /assets` p95 $< 300\text{ms}$, p99 $< 500\text{ms}$.
  - Read Model `GET /executions/{id}` p99 $< 50\text{ms}$.
  - 5xx Error Rate $< 0.1\%$.

---

## 14. Security & Tenant Isolation Validation

- **Tenants**: the tenant comes only from the verified token. Headers are ignored. Access to another tenant is refused.
- **Role-Based Access Control (RBAC)**: Enforces `Admin`, `User`, and `Service` role permissions on API endpoints.
- **IAM**: every function has its own role with the tables, queues, buckets and keys it needs. Textract does not support permissions per resource.

---

## 15. Test Evidence Policy

1. **Strict Empirical Verification**: Only tests that have been executed and verified against actual repository code or live AWS resources are marked as `PASS`.
2. **Pending Tests**: Any test scenario or load profile that has not yet been executed against live infrastructure is explicitly marked as `PENDING EXECUTION`.
3. **Artifact Provenance**: All screenshot artifacts are cataloged in `evidence/README.md` with source traceability.
