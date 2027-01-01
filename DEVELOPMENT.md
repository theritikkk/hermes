# Hermes — Developer Guide

Welcome to the Hermes Developer Guide! This document explains how the request flow works, how to run local development tasks, and how to debug system components.

---

## Run Hermes on Your Machine

```bash
npm install && npm run build
docker run --rm -d -p 5000:5000 motoserver/moto:5.2.7
npm run local
```

Open the printed address and sign in with the printed demo account. The pages, the Lambda handlers, the workflow template and the outbox are the real ones. AWS itself is replaced:

| AWS | Locally |
|---|---|
| Cognito, S3, DynamoDB, SQS, EventBridge | [moto](https://github.com/getmoto/moto) |
| Step Functions | `scripts/local/state-machine.ts`, which runs `workflows/templates/document-pipeline-v1.json` |
| EventBridge rules, stream and pipe | `scripts/local/platform.ts` |
| Textract | `scripts/local/sample-textract.ts`: **a fixed sample invoice for every image and PDF**. Text files are really read |

Data lives in moto's memory and is gone when it stops. `MOTO_URL` and `PORT` change the addresses.

---

## Request & Event Flow

A command (`POST /assets`) writes its events in one transaction and returns. The event store's stream carries them through a pipe, a queue and `outbox-publisher` to EventBridge, which starts Step Functions and the projections. Each worker appends its own result to the event store, and that event takes the same way. Diagrams: [`ARCHITECTURE.md`](ARCHITECTURE.md).

### Where to change what

| I want to | Look at |
|---|---|
| add or change a command | `shared/command-handlers`, then the route in `services/command-api` and `infra/environments/dev/main.tf` |
| add a step | a worker in `services/activity-workers` that uses `runActivity`, `workflows/templates/document-pipeline-v1.json`, `shared/domain/src/workflow-definitions.ts`, Terraform, and the two lists in `scripts/bundle-lambdas.sh` and `scripts/deploy-lambdas.sh` |
| recognise another type of document | `services/activity-workers/classify-worker/src/classifier.ts` |
| change an event | [`docs/SCHEMA_VERSIONING.md`](docs/SCHEMA_VERSIONING.md) |
| show something new on the page | the projection that stores it, `services/query-api`, `web/app` |

---

## Interactive Developer Script (`scripts/dev.sh`)

Hermes includes a developer shortcut script for local tasks:

```bash
./scripts/dev.sh
```

### Script Options

1. **`1` — Run Unit Tests**: Builds and runs `npm test` across the TypeScript workspaces. Java, Python and integration tests: [`TESTING.md`](TESTING.md).
2. **`2` — Build & Bundle**: Compiles TypeScript and packages Lambda zips in `infra/.build/`.
3. **`3` — Deploy to AWS**: Uploads zip archives to AWS Lambda in `ap-south-1`.
4. **`4` — Run Smoke Test**: Runs `scripts/smoke-test.sh` against the deployed environment. Needs `AUTH_TOKEN`.
5. **`5` — Tail CloudWatch Logs**: Streams the log of `command-api`.

---

## Local Debugging Tips

### Tailing Lambda Logs
```bash
aws logs tail /aws/lambda/hermes-dev-command-api --region ap-south-1 --follow
```

### Querying Event Store Directly
```bash
aws dynamodb query \
  --table-name hermes-dev-event-store \
  --region ap-south-1 \
  --key-condition-expression "PK = :pk" \
  --expression-attribute-values '{":pk":{"S":"AGG#WorkflowExecution#<executionId>"}}'
```

### Manually Testing Security Boundaries
```bash
export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)     # a user who is not in the group Admin

# Without a token: HTTP 401
curl -i "${BASE_URL%/}/executions"

# Another tenant's data: HTTP 403 (TenantIsolationError)
curl -i -X POST "${BASE_URL%/}/assets" \
  -H "Authorization: Bearer $AUTH_TOKEN" -H "Content-Type: application/json" \
  -d '{"s3Key":"test.pdf","tenantId":"tenant-beta"}'
```
Headers such as `x-tenant-id` and `x-role` are ignored by deployed functions.
