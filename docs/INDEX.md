# Hermes: Where to Find What

This page lists the components, packages, infrastructure and documents of the repository.

---

## 1. Services (`services/`)

### `command-api/` (TypeScript, Lambda)
- [`handler.ts`](../services/command-api/src/handler.ts): `POST /uploads`, `POST /assets`, `POST /step-results`, `POST /executions/{executionId}/replay`.
- [`uploads.ts`](../services/command-api/src/uploads.ts): presigned upload forms and the daily limit per user.
- [`dlq.ts`](../services/command-api/src/dlq.ts): `GET /dlq`, `POST /dlq/{id}/redrive`, `DELETE /dlq/{id}` for the group `Admin`.

### `query-api/` (TypeScript, Lambda)
- [`handler.ts`](../services/query-api/src/handler.ts): `GET /executions`, `/executions/{executionId}`, `/executions/{executionId}/text`, `/assets/{assetId}`, `/workflows/{workflowName}`, `/tenants/{tenantId}`, `/tenants/{tenantId}/metrics`, `/tenants/{tenantId}/audit`.

### `replay-service/` (Java 25, Spring Boot, not deployed)
Answers what the state of an execution was at a past event. Starting a document again is part of `command-api`.
- [`ExecutionStateProjector.java`](../services/replay-service/src/main/java/com/hermes/replay/application/ExecutionStateProjector.java): folds events into a state.
- [`ReplayService.java`](../services/replay-service/src/main/java/com/hermes/replay/application/ReplayService.java): snapshot plus later events.
- [`ReplayController.java`](../services/replay-service/src/main/java/com/hermes/replay/api/ReplayController.java): `POST /api/v1/replay`, `POST /api/v1/replay/executions/{executionId}`.
- [`DynamoDbEventStoreReader.java`](../services/replay-service/src/main/java/com/hermes/replay/infrastructure/eventstore/DynamoDbEventStoreReader.java), [`SnapshotStore.java`](../services/replay-service/src/main/java/com/hermes/replay/infrastructure/eventstore/SnapshotStore.java), [`EventStoreKeys.java`](../services/replay-service/src/main/java/com/hermes/replay/infrastructure/eventstore/EventStoreKeys.java): read what the TypeScript side writes.
- **Tests**: [`ReplayEngineTest.java`](../services/replay-service/src/test/java/com/hermes/replay/application/ReplayEngineTest.java), [`ReplayServiceTest.java`](../services/replay-service/src/test/java/com/hermes/replay/application/ReplayServiceTest.java), [`ReplayApiTest.java`](../services/replay-service/src/test/java/com/hermes/replay/api/ReplayApiTest.java).

### `admin-service/` (Java 25, Spring Boot, not deployed)
- [`WorkflowVersionRegistry.java`](../services/admin-service/src/main/java/com/hermes/admin/domain/WorkflowVersionRegistry.java): Workflow definition version registry (DRAFT -> ACTIVE -> DEPRECATED).
- [`WorkflowRegistryController.java`](../services/admin-service/src/main/java/com/hermes/admin/api/WorkflowRegistryController.java): REST API: register, activate, deprecate workflows.
- [`ActivityRegistryController.java`](../services/admin-service/src/main/java/com/hermes/admin/api/ActivityRegistryController.java): REST API: register and list platform activities.
- [`TenantController.java`](../services/admin-service/src/main/java/com/hermes/admin/api/TenantController.java): REST API: create, list, suspend tenants.
- [`WebhookController.java`](../services/admin-service/src/main/java/com/hermes/admin/api/WebhookController.java): Webhook management.
- [`WorkflowTemplateLoader.java`](../services/admin-service/src/main/java/com/hermes/admin/application/WorkflowTemplateLoader.java): Startup classpath template scanner.
- **Tests**: [`VersioningTest.java`](../services/admin-service/src/test/java/com/hermes/admin/domain/VersioningTest.java), [`WorkflowDefinitionServiceTest.java`](../services/admin-service/src/test/java/com/hermes/admin/application/WorkflowDefinitionServiceTest.java), [`TenantServiceTest.java`](../services/admin-service/src/test/java/com/hermes/admin/application/TenantServiceTest.java).

### `lambda-workers/` (TypeScript, Lambdas)
- `outbox-publisher/`: takes new events from the outbox queue and publishes them to EventBridge.
- `outbox-republisher/`: publishes events that are still pending after 5 minutes.
- `snapshot-trigger/`: stores a snapshot after every 50 events of an aggregate.
- `saga-compensator/`: rolls back the finished steps of a failed execution.
- `dlq-handler/`: files dead letters with their reason.
- `webhook-dispatcher/`: sends signed webhooks when an execution ends.

### `activity-workers/` (TypeScript, Lambdas)
- `validate-worker/`: checks the file, its size and type.
- `ocr-worker/`: reads the text with Amazon Textract. Text files are read directly.
- `classify-worker/`: recognises the type with keyword rules.
- `extract-worker/`: reads the fields of invoices and receipts with Textract AnalyzeExpense.

### `event-projections/` (TypeScript, Lambdas)
- `execution-projection/`: fills the read models of executions, workflows, assets, tenants and the audit trail.
- `usage-projection/`: counts executions and pages per tenant.
- `opensearch-projection/`: fills the search index. Only with `enable_opensearch = true`.

### `ai-workers/` (Python, reference implementations, not deployed)
- `ai_gateway/`: one interface for several AI providers.
- `embed_worker/`: embeddings.
- `ner_worker/`: named entities.

---

## 2. Shared Packages (`shared/`)

- [`domain/`](../shared/domain/src/index.ts): events, keys, and the sign-in and role checks. The rules of an execution are in [`aggregates.ts`](../shared/domain/src/aggregates.ts).
- [`event-store/`](../shared/event-store/src/index.ts): `DynamoEventStore` with transactions, optimistic concurrency, snapshots and upcasting.
- [`command-handlers/`](../shared/command-handlers/src/index.ts): registering a document, recording step results, replay.
- [`activity-runner/`](../shared/activity-runner/src/index.ts): wraps the workers; returns the recorded result if a step runs again.
- [`textract/`](../shared/textract/src/index.ts): calls Textract, also for PDFs with several pages.
- [`observability/`](../shared/observability/src/index.ts): structured JSON logs and metrics.
- `event-schemas/`: JSON Schemas of the event payloads (`StepCompleted.v1.json`, `WorkflowExecutionStarted.v1/v2/v3.json`).
- `sdk/typescript/`: [`client.ts`](../shared/sdk/typescript/src/client.ts) (`HermesClient`), [`cli.ts`](../shared/sdk/typescript/src/cli.ts) (`hermes`), [`workflow.ts`](../shared/sdk/typescript/src/workflow.ts) (`WorkflowBuilder`, `AslCompiler`).

---

## 3. Workflow ASL Templates (`workflows/templates/`)

- [`document-pipeline-v1.json`](../workflows/templates/document-pipeline-v1.json): the pipeline in use (validate, ocr, classify, extract).
- [`document-pipeline-v2.json`](../workflows/templates/document-pipeline-v2.json): template with skipped steps, parallel branches and compensation. It is deployed, but nothing starts it, and some of its workers do not exist.
- [`approval-flow-v1.json`](../workflows/templates/approval-flow-v1.json): template with a manual approval.
- [`batch-etl-v1.json`](../workflows/templates/batch-etl-v1.json): template for batches.

---

## 4. Activity Registry (`workflows/activities/`)

- [`registry.json`](../workflows/activities/registry.json): schemas, timeouts and retry rules of the activities.

---

## 5. Automation & Validation Scripts (`scripts/`)

| Script | Purpose |
|---|---|
| [`local/app.ts`](../scripts/local/app.ts) (`npm run local`) | The whole product on one machine |
| [`integration-tests.sh`](../scripts/integration-tests.sh) (`npm run test:integration`) | Tests against DynamoDB Local and moto |
| [`verify-all.sh`](../scripts/verify-all.sh) | All unit tests, Terraform and the TypeScript build |
| [`terraform-validate.sh`](../scripts/terraform-validate.sh) | Format and validity of `dev` and `staging` |
| [`system-component-verifier.ts`](../scripts/system-component-verifier.ts) | 53 checks that the parts of the repository fit together |
| [`bundle-lambdas.sh`](../scripts/bundle-lambdas.sh), [`deploy-lambdas.sh`](../scripts/deploy-lambdas.sh) | Build the 15 bundles, deploy them |
| [`invite-user.sh`](../scripts/invite-user.sh), [`get-token.sh`](../scripts/get-token.sh) | Invite a user, get a token for the other scripts |
| [`smoke-test.sh`](../scripts/smoke-test.sh) | Critical path on AWS |
| [`load-test.ts`](../scripts/load-test.ts) (`npm run test:load`) | Load test on AWS. The k6 version is in `benchmarks/k6/` |
| [`dev.sh`](../scripts/dev.sh) | Menu for the common tasks |
| [`e2e-validation.ts`](../scripts/e2e-validation.ts), [`runtime-worker-tests.ts`](../scripts/runtime-worker-tests.ts), [`load-benchmark-suite.ts`](../scripts/load-benchmark-suite.ts), [`chaos-load-suite.py`](../scripts/chaos-load-suite.py), [`localstack-test.sh`](../scripts/localstack-test.sh) | Older checks with simulated services |

---

## 6. Infrastructure & Terraform (`infra/`)

### Modules (`infra/modules/`)
Used by `dev` and `staging`:
- `web-app/`: S3 and CloudFront for the web pages.
- `http-api/`: API Gateway with the Cognito authorizer and throttling.
- `cognito-user-pool/`: accounts, groups and app client.
- `lambda-function/`: a Lambda function with its role, logs and triggers.
- `dynamodb-table/`: event store and read models.
- `outbox-pipe/`: EventBridge Pipe from the stream of the event store to the outbox queue.
- `sqs-queue/`: queue with dead-letter queue.
- `eventbridge/`, `eventbridge-sfn-role/`, `eventbridge-sfn-target/`: event bus, archive, and the rule that starts the pipeline.
- `workflow-registry/`, `sfn-exec-role/`: state machines and their role.
- `s3-bucket/`: uploads and results.
- `kms-key/`: encryption key with yearly rotation.
- `cloudwatch-alarms/`, `sns-topic/`: alarms and alarm mails.
- `opensearch/`: search index, off by default.

Not used by any environment: `lambda/`, `multi-region-dr/`, `rds-postgres/`.

### Environments (`infra/environments/`)
- [`dev/main.tf`](../infra/environments/dev/main.tf): Dev environment configuration.
- [`staging/main.tf`](../infra/environments/staging/main.tf): Staging environment configuration.

---

## 7. CI/CD Workflows (`.github/workflows/`)

- [`ci.yml`](../.github/workflows/ci.yml): build, unit and integration tests, bundles, Terraform.
- [`app-ci.yml`](../.github/workflows/app-ci.yml): TypeScript, Java and Python tests, secret scan.
- [`infra-ci.yml`](../.github/workflows/infra-ci.yml): Terraform format, validation and a plan as a comment on the pull request. It never applies changes.
- [`deploy-dev.yml`](../.github/workflows/deploy-dev.yml): deploys the Lambda code to `dev`. Started by hand.
- [`security-scan.yml`](../.github/workflows/security-scan.yml): `npm audit` and a secret scan with TruffleHog, every week.

---

## 8. Web Pages (`web/`)

- [`app/`](../web/app/index.html): the product. Sign in, upload, results, fields, CSV, "Try again".
- [`dashboard.html`](../web/dashboard.html): a static demonstration with sample data. It is not connected to the API.

---

## 9. Documentation (`docs/`)

- [`hermes-design.md`](hermes-design.md): the original design, with a list of what was built differently.
- [`ARCHITECTURE_SUMMARY.md`](ARCHITECTURE_SUMMARY.md): tables, keys, API, SDK and CLI at a glance.
- [`DIAGRAMS.md`](DIAGRAMS.md): diagrams.
- [`RUNBOOK.md`](RUNBOOK.md): what to do for each alarm.
- [`INTERVIEW_CHEAT_SHEET.md`](INTERVIEW_CHEAT_SHEET.md): questions and answers about the design.
- [`INDEX.md`](INDEX.md): this page.
- [`known-issues.md`](known-issues.md): limits and known issues.
- [`build-investigation.md`](build-investigation.md): report on the upgrade to Java 25 (August 2026).
- [`adr/`](adr/README.md): 21 architecture decision records.
- [`SCHEMA_VERSIONING.md`](SCHEMA_VERSIONING.md): how events change over time.

In the main folder: [`README.md`](../README.md), [`ARCHITECTURE.md`](../ARCHITECTURE.md), [`DEVELOPMENT.md`](../DEVELOPMENT.md), [`TESTING.md`](../TESTING.md), [`RUNBOOK.md`](../RUNBOOK.md) (deploying, inviting users), [`COST_ESTIMATES.md`](../COST_ESTIMATES.md), [`THREAT_MODEL.md`](../THREAT_MODEL.md), [`EVIDENCE.md`](../EVIDENCE.md), [`CHANGELOG.md`](../CHANGELOG.md).
