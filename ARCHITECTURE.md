# Hermes: Architecture

Hermes is an **event-sourced, CQRS-based document workflow platform** built on AWS serverless services. A person uploads a document; Hermes checks it, reads its text, recognises its type and reads the fields of invoices and receipts. Commands append domain events to an immutable event store. Queries read from eventually consistent projections. AWS Step Functions runs the workflow, started by EventBridge without a Lambda in between.

The code described here is what `infra/environments/dev` deploys. What was observed on AWS, and at which commit, is in [`EVIDENCE.md`](EVIDENCE.md).

---

## Request Flow: Upload to Result

```mermaid
sequenceDiagram
    autonumber
    actor User as Browser or API client
    participant CF as CloudFront
    participant GW as API Gateway (JWT check)
    participant CMD as command-api λ
    participant S3 as S3 raw bucket
    participant ES as DynamoDB event-store
    participant PIPE as EventBridge Pipe
    participant SQS as SQS outbox
    participant PUB as outbox-publisher λ
    participant EB as EventBridge bus
    participant SFN as Step Functions
    participant W as validate, ocr, classify, extract λ
    participant PROJ as execution-projection λ
    participant RM as execution-read-model

    User->>CF: POST /api/uploads {fileName}
    CF->>GW: forward with the Cognito ID token
    GW->>CMD: invoke with verified claims
    Note over CMD: tenant and role check, daily upload limit
    CMD-->>User: 201 {assetId, s3Key, presigned S3 form}
    User->>S3: POST the file (size and type fixed by the signature)

    User->>CMD: POST /assets {assetId, s3Key}
    CMD->>ES: TransactWriteItems: AssetRegistered + WorkflowExecutionStarted + both META items
    CMD-->>User: 202 {executionId}

    ES->>PIPE: DynamoDB Stream (events with outboxStatus PENDING)
    PIPE->>SQS: SendMessage
    SQS->>PUB: batch of up to 10
    PUB->>EB: PutEvents
    PUB->>ES: outboxStatus = PUBLISHED

    EB->>SFN: StartExecution (native target)
    loop validate, ocr, classify, extract
        SFN->>W: invoke task
        W->>S3: read the document, write the step's result
        W->>ES: append StepCompleted
        W-->>SFN: output
    end

    EB->>PROJ: every execution event
    PROJ->>RM: update, guarded by sequence number
```

The workers append their own events. The last worker (`extract`) also appends `WorkflowExecutionCompleted` in the same transaction. Every event, from the API or from a worker, takes the same way out: stream, pipe, queue, `outbox-publisher`, bus. Nothing calls EventBridge directly from a command.

`POST /step-results` exists for workers outside AWS Lambda. It needs the `Service` role. The built-in workers do not use it.

---

## Request Flow: Query Side

```mermaid
sequenceDiagram
    actor User as Browser or API client
    participant GW as API Gateway (JWT check)
    participant QRY as query-api λ
    participant RM as execution-read-model
    participant S3 as S3 artifact bucket

    User->>GW: GET /executions/{executionId}
    GW->>QRY: invoke with verified claims
    QRY->>RM: GetItem PK=TENANT#<tenant> SK=EXEC#<id>
    QRY-->>User: 200 {status, steps, output}

    User->>GW: GET /executions/{executionId}/text
    QRY->>S3: read the OCR text
    QRY-->>User: 200 {text}
```

`GET /executions` lists the caller's documents. The tenant always comes from the token, so another tenant's execution is a 404.

---

## Failure & Recovery Flow 1: A Step Fails

```mermaid
sequenceDiagram
    autonumber
    participant SFN as Step Functions
    participant W as Worker λ
    participant ES as event-store
    participant SAGA as saga-compensator λ
    participant EB as EventBridge
    participant S3 as S3 artifact bucket

    SFN->>W: invoke task
    alt temporary error (throttling, network)
        W--xSFN: error
        SFN->>W: retry with backoff
    else the document itself is the problem (NonRetryableError)
        W->>ES: append StepFailed {retryable: false}
        W--xSFN: NonRetryableError, no retry
    end
    SFN->>SAGA: CompensateSaga state
    SAGA->>ES: WorkflowExecutionFailed + CompensationTriggered (last completed step)
    ES-->>EB: through the outbox
    loop one step at a time, last completed first
        EB->>SAGA: CompensationTriggered
        SAGA->>S3: delete the step's result
        SAGA->>ES: CompensationCompleted + CompensationTriggered (step before it)
    end
```

After a temporary failure the user can press "Try again", which calls `POST /executions/{id}/replay`. It starts a **new** execution linked by `replayOf`. With `fromStep`, the results of earlier steps are copied and marked `reusedFrom`, so they are neither run nor paid for again. Steps of a failed execution that were rolled back run again.

---

## Failure & Recovery Flow 2: An Event Cannot Be Published or Processed

```mermaid
sequenceDiagram
    autonumber
    participant SQS as SQS outbox
    participant PUB as outbox-publisher λ
    participant DLQ as SQS outbox-dlq
    participant H as dlq-handler λ
    participant ES as event-store
    participant OP as Operator (Admin)
    participant CRON as outbox-republisher λ
    participant EB as EventBridge

    SQS->>PUB: message
    PUB--xSQS: fails 5 times (maxReceiveCount)
    SQS->>DLQ: move
    DLQ->>H: invoke
    H->>ES: item DLQ#<queue> / MSG#<id>, status OPEN, kept 90 days
    Note over H: DLQMessageCount metric raises an alarm mail
    OP->>ES: GET /dlq, then redrive or discard with a reason

    loop every 5 minutes
        CRON->>ES: events still PENDING after 5 minutes
        CRON->>EB: PutEvents, then outboxStatus = PUBLISHED
    end
```

A projection or a compensation that keeps failing after Lambda's own retries lands in the same DLQ. Projections compare sequence numbers, so a second delivery or a late one changes nothing. To rebuild a read model for a period, replay the EventBridge archive ([`RUNBOOK.md`](RUNBOOK.md), section 11).

---

## Component Map

```mermaid
graph TD
    subgraph "Ingress"
        CF[CloudFront<br/>web pages and /api]
        APIGW[API Gateway HTTP API]
        COG[Cognito User Pool]
        WAF[AWS WAF<br/>optional]
    end

    subgraph "Command Side"
        CMD[command-api λ]
        ES[(DynamoDB event-store<br/>PK AGG#type#id<br/>SK META, EVT#seq#id, SNAP#seq)]
        SNAP[snapshot-trigger λ]
    end

    subgraph "Outbox"
        PIPE[EventBridge Pipe]
        SQS[(SQS outbox)]
        OB[outbox-publisher λ]
        REP[outbox-republisher λ<br/>every 5 minutes]
        DLQ[(SQS outbox-dlq)]
        DLQH[dlq-handler λ]
    end

    EB{{EventBridge<br/>hermes-dev-events}}

    subgraph "Orchestration"
        SFN[Step Functions<br/>document-pipeline-v1]
        VAL[validate-worker λ]
        OCR[ocr-worker λ]
        CLS[classify-worker λ]
        EXT[extract-worker λ]
        SAGA[saga-compensator λ]
        TX[Amazon Textract]
    end

    subgraph "Projections"
        PROJ[execution-projection λ]
        USE[usage-projection λ]
        OS[opensearch-projection λ<br/>optional]
        HOOK[webhook-dispatcher λ]
        RM[(6 read-model tables)]
    end

    QRY[query-api λ]

    WAF -.-> CF
    CF --> APIGW
    COG -.->|authorizes| APIGW
    APIGW --> CMD
    APIGW --> QRY
    CMD --> ES
    ES -->|Stream| PIPE --> SQS --> OB --> EB
    ES -->|Stream| SNAP --> ES
    REP --> EB
    SQS -->|5 failures| DLQ --> DLQH --> ES
    EB -->|WorkflowExecutionStarted| SFN
    SFN --> VAL & OCR & CLS & EXT
    SFN -->|on failure| SAGA
    EB -->|CompensationTriggered| SAGA
    OCR --> TX
    EXT --> TX
    VAL & OCR & CLS & EXT & SAGA --> ES
    EB --> PROJ & USE & OS & HOOK
    PROJ --> RM
    USE --> RM
    QRY --> RM
```

---

## Service Inventory

16 Lambda functions, all TypeScript on Node 22. `opensearch-projection` is created only with `enable_opensearch = true`.

| Service | Trigger | Role |
|---|---|---|
| `command-api` | API Gateway: `POST /uploads`, `/assets`, `/step-results`, `/executions/{id}/replay`; `GET /dlq`, `POST /dlq/{id}/redrive`, `DELETE /dlq/{id}` | Accept commands and append events. Admin operations on dead letters |
| `query-api` | API Gateway: `GET /executions`, `/executions/{id}`, `/executions/{id}/text` | Read from the read model and the artifact bucket |
| `validate-worker` | Step Functions | Check size, real file type, page count and damage |
| `ocr-worker` | Step Functions | Read the text: directly from text files and from PDFs that contain it, otherwise with Textract or Bedrock |
| `classify-worker` | Step Functions | Recognise the document type with English keyword rules |
| `extract-worker` | Step Functions | Read the fields of invoices and receipts with rules, Textract AnalyzeExpense or Bedrock, check them and look for duplicates (ADR-024) |
| `saga-compensator` | Step Functions, EventBridge `CompensationTriggered` | Record the failure and undo completed steps, last first |
| `outbox-publisher` | SQS `outbox` | Publish stored events to EventBridge |
| `outbox-republisher` | Schedule, every 5 minutes | Publish events that are still `PENDING` |
| `dlq-handler` | SQS `outbox-dlq` | File dead letters for the operator and raise a metric |
| `snapshot-trigger` | DynamoDB Stream | Write a snapshot every 50 events of an aggregate |
| `execution-projection` | EventBridge | Maintain the execution, workflow, asset, tenant, metrics and audit read models |
| `usage-projection` | EventBridge | Count executions, steps, failures and retries per tenant and month |
| `opensearch-projection` | EventBridge | Index executions for search (optional) |
| `webhook-dispatcher` | EventBridge | Send a signed webhook when an execution completes or fails |
| `sheets-connector` | EventBridge, `DeliveryRequested` | Add an approved invoice to the tenant's Google Sheet, record the outcome |

Not deployed by this environment:

| Service | Language | What it is |
|---|---|---|
| `replay-service` | Java 25, Spring Boot | Read-only: the state of an execution at any past point, and which steps a replay would reuse. The replay itself is started by `command-api` |
| `admin-service` | Java 25, Spring Boot, PostgreSQL | Registry of workflow definitions and versions |
| `ai-workers` | Python | Reference workers for embeddings and entity recognition |

These need servers that cost money around the clock, so they stay optional ([ADR-022](docs/adr/022-ecs-fargate-for-java-apis.md)).

---

## AWS Infrastructure (dev)

| Resource | Name | Purpose |
|---|---|---|
| CloudFront + S3 | `hermes-dev-web` | Sign-in, upload and results pages; forwards `/api` to API Gateway |
| API Gateway HTTP API | `hermes-dev-api` | JWT check on every route, 50 requests per second with bursts of 100 |
| Cognito | `hermes-dev-users` | Accounts created by an administrator, groups `Admin`, `User`, `Service` |
| DynamoDB | `hermes-dev-event-store` | Events, snapshots, upload counters, dead letters |
| DynamoDB | six `hermes-dev-*-read-model` tables | Projections |
| EventBridge Pipe | `hermes-dev-outbox` | Event store stream to the outbox queue |
| SQS | `hermes-dev-outbox`, `hermes-dev-outbox-dlq` | Outbox buffer; dead letters, kept 14 days |
| EventBridge bus | `hermes-dev-events` | Event backbone with a 90-day archive |
| Step Functions | `hermes-dev-document-pipeline-v1` | The workflow in use |
| Step Functions | `hermes-dev-document-pipeline-v2`, `approval-flow-v1`, `batch-etl-v1` | Templates. They are deployed, but nothing starts them and some of their workers do not exist |
| S3 | `hermes-dev-raw-<account>` | Uploaded documents |
| S3 | `hermes-dev-artifacts-<account>` | Results of the steps, including the text |
| S3 | `hermes-dev-replay-checkpoints-<account>` | Reserved for `replay-service` |
| KMS key | `alias/hermes-dev/main` | Encrypts the tables and queues, rotates every year |
| SNS + AWS Budgets | `hermes-dev-ops-alerts` | Alarm mails and spending alerts to `alert_email` |
| OpenSearch | `hermes-dev-search` | Only with `enable_opensearch = true` |
| AWS WAF | `hermes-dev-web-waf` | Only with `enable_waf = true` |

---

## Key Design Decisions

### Event Sourcing over CRUD
State is never updated in place. `AssetRegistered`, `WorkflowExecutionStarted` and `StepCompleted` are facts appended to the event store, and the state of an aggregate is a fold over its events. That gives an audit trail, replay, and the state at any past moment.

### One transaction per command
All events of a command, for all aggregates it touches, are written with one `TransactWriteItems` call together with the version check on each `META` item. Two writers cannot both win, and an asset can never exist without its execution.

### The outbox is the only way to the bus
An event is stored with `outboxStatus = PENDING`, and the table's own stream carries it out. There is no second write that could fail on its own. Delivery is at least once, so consumers are idempotent.

### EventBridge starts Step Functions directly
The rule's target is `StartExecution`. If EventBridge delivers an event twice, a second run starts, and its workers find the recorded results and return them without doing the work again.

### Reads never touch the event store
`query-api` reads projections. Query load and write load do not compete.

### Pay per use
Nothing in the default setup is billed by the hour. OpenSearch, WAF and the Java services are the parts with fixed prices, and all of them are off ([`COST_ESTIMATES.md`](COST_ESTIMATES.md)).

### Least privilege
Each function has its own role with the actions and tables it needs, plus `kms:Decrypt` and `kms:GenerateDataKey` on the one key.
