# Hermes — 10-15 Minute Live System Walkthrough Script

This script provides a structured guide for presenting a live demonstration of Hermes during technical interviews, portfolio presentations, or system design deep-dives.

---

## Walkthrough Timeline & Checklist

### 1. Project Overview (0:00 - 1:30)
- **Elevator Pitch**: "Hermes turns documents into data on AWS. You upload an invoice, and it reads the text, recognises the type and extracts the fields. Underneath it is an event-sourced workflow platform with CQRS, a transactional outbox and Step Functions, and it costs almost nothing while nobody uses it."
- **Key Problem Solved**: No event is lost between the database and the message bus, every step of every document can be explained afterwards, and a failed document can be tried again with one click.

### 2. Architecture & Design Patterns (1:30 - 3:30)
- Show [`ARCHITECTURE.md`](ARCHITECTURE.md) request flow diagram.
- Explain the **Transactional Outbox Pattern**:
  - `command-api` writes all events of a command in one transaction (`TransactWriteItems`). Every event is its own outbox entry.
  - The table's stream feeds an EventBridge Pipe, an SQS queue and `outbox-publisher`, which delivers the events to EventBridge at least once.
- Explain **CQRS**: Command side appends events; Query side reads exclusively from DynamoDB projections (`execution-read-model`).

### 3. Infrastructure & Terraform Deployment (3:30 - 5:00)
- Demonstrate `infra/environments/dev/main.tf` modular structure.
- Point out the KMS key with yearly rotation, the S3 lifecycle rules, the spending alert, and the options that are off by default because they have a fixed price (`enable_waf`, `enable_opensearch`).

### 4. Upload a Document (5:00 - 6:30)
- Open the web page (`terraform output -raw web_url`), sign in, and drop an invoice on it.
- The same from the command line:
  ```bash
  export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
  export AUTH_TOKEN=$(./scripts/get-token.sh)
  npx tsx shared/sdk/typescript/src/cli.ts document process invoice.pdf
  ```
- Demonstrate **authentication and tenant isolation**:
  ```bash
  curl -i "${BASE_URL%/}/executions"                                  # 401 without a token
  curl -i -X POST "${BASE_URL%/}/assets" -H "Authorization: Bearer $AUTH_TOKEN" \
    -d '{"s3Key":"x.pdf","tenantId":"tenant-beta"}'                   # 403 TenantIsolationError
  ```

### 5. EventBridge & Step Functions Orchestration (6:30 - 8:30)
- Show EventBridge bus `hermes-dev-events` routing `WorkflowExecutionStarted` to the state machine `document-pipeline-v1`.
- Walk through the execution graph in the AWS Console: `validate` → `ocr` → `classify` → `extract`.
- Upload a damaged file (a text file renamed to `.pdf`) and show that it fails at once with a readable reason and without retries.

### 6. CQRS Read Model & Query API (8:30 - 10:00)
- Show the result on the page: type, invoice fields, text, CSV download.
- Show the item behind it in `hermes-dev-execution-read-model`, and the events behind that in `hermes-dev-event-store`.

### 7. Observability & X-Ray Distributed Tracing (10:00 - 12:00)
- Show structured CloudWatch log entries containing correlated `traceId`, `correlationId`, `executionId`, `tenantId`, and `userId`.
- Show CloudWatch Observability Dashboard (`hermes-dev-observability-dashboard`) widgets.
- Show AWS X-Ray end-to-end trace map spanning API Gateway → Lambda → DynamoDB → EventBridge → Step Functions.

### 8. Automated Testing & Verification (12:00 - 13:30)
- Run the unit tests (314, about 6 seconds after the build):
  ```bash
  npm run build && npm test
  ```
- Run the smoke test against AWS:
  ```bash
  AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
  ```
- Without AWS: `npm run local` shows the same product on your machine ([`DEVELOPMENT.md`](DEVELOPMENT.md)).

### 9. Conclusion & Q&A (13:30 - 15:00)
- Summarise with what you can show: the tests, the smoke test, the cost per document ([`COST_ESTIMATES.md`](COST_ESTIMATES.md)), and the recorded load test with its throttling and what was learned from it ([`LOAD_TEST.md`](screenshots/aws/tests/test-03/LOAD_TEST.md)).
- Open floor for technical defense Q&A.
