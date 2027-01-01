# Hermes Platform  Architectural & Technical Reference

A reference for engineers: keys, components and where to find them in the code. Diagrams of the flows are in [`ARCHITECTURE.md`](../ARCHITECTURE.md) and [`DIAGRAMS.md`](DIAGRAMS.md).

---

## 1. System Overview

Hermes separates changing state from reading it: **Event Sourcing** on the command side, **CQRS** read models on the query side.

| Side | Path |
|---|---|
| Write | client → CloudFront → API Gateway → `command-api` → DynamoDB event store |
| Outbox | event store stream → EventBridge Pipe → SQS → `outbox-publisher` → EventBridge |
| Orchestration | EventBridge → Step Functions → `validate-worker`, `ocr-worker`, `classify-worker`, `extract-worker`, which append to the event store. On failure `saga-compensator` |
| Read | EventBridge → `execution-projection`, `usage-projection` → read models → `query-api` → client |

---

## 2. DynamoDB Single-Table Design Schema

Everything in `hermes-dev-event-store`:

| Item | `PK` | `SK` | Content |
|---|---|---|---|
| **Aggregate metadata** | `AGG#<type>#<id>` | `META` | `version`, checked and raised with every append |
| **Event** | `AGG#<type>#<id>` | `EVT#<10-digit seq>#<eventId>` | `eventType`, `eventVersion`, `tenantId`, `correlationId`, `occurredAt`, `payload`, `outboxStatus`, `publishedAt` |
| **Snapshot** | `AGG#<type>#<id>` | `SNAP#<10-digit seq>` | state after that event, `schemaVersion` |
| **Upload counter** | `QUOTA#<tenantId>#<userId>` | `UPLOADS#<date>` | files of that day, expires |
| **Dead letter** | `DLQ#<queue>` | `MSG#<messageId>` | body, reason, `status` (`OPEN`, `REDRIVEN`, `PURGED`), who closed it, expires after 90 days |

`<type>` is `Asset` or `WorkflowExecution`. There are no separate idempotency items: a repeated registration is recognised by the asset, a repeated step by its `StepCompleted` event.

**Index `GSI1`**: `TENANT#<tenantId>#<type>` / `occurredAt`, the events of a tenant in order of time.

Read models use `TENANT#<tenantId>` / `EXEC#<executionId>`; the index `ByStartedAt` lists a tenant's documents, newest first.

---

## 3. The 4 Core Platform Pillars

### Pillar 1: Replay and Time Travel
- **Replay** (`command-api`, `POST /executions/{id}/replay`): starts a new execution linked to the old one. Results of the steps before `fromStep` are taken over with their files, marked `reusedFrom`, and their workers return them instead of working again. Code: `handleReplayExecution` in [`shared/command-handlers`](../shared/command-handlers/src/index.ts).
- **Time travel** (`services/replay-service`, Java, optional): the state of an execution at any past event or moment, and which steps a replay would reuse. It reads the same table, including snapshots, and changes nothing. Fold: [`ExecutionStateProjector.java`](../services/replay-service/src/main/java/com/hermes/replay/application/ExecutionStateProjector.java).

### Pillar 2: Saga Compensation
- **Coordinator**: the Lambda [`saga-compensator`](../services/lambda-workers/saga-compensator/src/handler.ts), called by the state machine's `Catch` and then by each `CompensationTriggered` event.
- **Order**: completed steps are undone one at a time, last completed first.
- **Idempotency**: the aggregate knows which compensations are done, so a repeated event changes nothing.

### Pillar 3: Fluent Workflow SDK (`shared/sdk/typescript`)
- **TypeScript DSL**: [`WorkflowBuilder`](../shared/sdk/typescript/src/workflow.ts) programmatically constructs type-safe workflow definitions with retry policies, catch blocks, parallel branches, and saga configurations.
- **ASL Compiler**: [`AslCompiler`](../shared/sdk/typescript/src/workflow.ts) turns the model into Amazon States Language (ASL) JSON for the Step Functions `CreateStateMachine` API. The deployed templates in `workflows/templates/` are written by hand.
- **TypeScript Client**: [`client.ts`](../shared/sdk/typescript/src/client.ts) `HermesClient` without dependencies: upload and process a document, wait for the result, get the text, replay, and work with dead letters.
- **CLI**: `npx tsx shared/sdk/typescript/src/cli.ts --help`.

### Pillar 4: Workflow & Event Versioning
- **Version Registry**: [`WorkflowVersionRegistry.java`](../services/admin-service/src/main/java/com/hermes/admin/domain/WorkflowVersionRegistry.java) in `services/admin-service` (Java, optional) enforces the lifecycle `DRAFT` → `ACTIVE` → `DEPRECATED`.
- **Version Pinning**: Every execution records its workflow version. At the moment all executions run `document-pipeline-v1`; routing by version is not built yet.
- **Schema Upcaster**: [`upcaster.ts`](../shared/event-store/src/upcaster.ts) brings older events to the current version whenever they are read ([`SCHEMA_VERSIONING.md`](SCHEMA_VERSIONING.md)).

---

## 4. Why These Services

| Service | Role in Hermes | Why |
|---|---|---|
| **Lambda, TypeScript** | All 15 deployed functions | Short, I/O-bound work, no cost while idle, shared `@hermes/*` packages |
| **Step Functions** | Process manager | Durable retries and a visible run for every document, without servers |
| **EventBridge** | Event bus and pipe | Starts Step Functions directly, fans out with filters, keeps an archive for replays |
| **DynamoDB** | Event store and read models | Transactions, a change stream, no connections to manage, pay per request |
| **SQS** | Outbox buffer and dead letters | Retries message by message |
| **Amazon Textract** | Text, invoice and receipt fields | Pay per page, no model to host |
| **Cognito** | Accounts, groups, tokens | Free for the first 10,000 monthly users |
| **CloudFront + S3** | Web pages | One address for pages and API |
| **OpenSearch** (optional) | Search index | Only when people need to search across documents, billed by the hour |
| **Java 25 + Spring Boot** (optional) | `replay-service`, `admin-service` | Not deployed; would run on ECS Fargate with PostgreSQL for `admin-service` |

---

## 5. Operating Hermes

```bash
export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)
alias hermes="npx tsx shared/sdk/typescript/src/cli.ts"

hermes document process invoice.pdf                       # upload, wait, print the result
hermes execution status <executionId>
hermes replay trigger <executionId> --from-step classify
hermes dlq list                                           # group Admin
hermes dlq redrive <messageId>
hermes dlq purge <messageId> --reason "test data"
```

More in [`RUNBOOK.md`](../RUNBOOK.md).
