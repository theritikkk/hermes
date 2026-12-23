# Hermes — Developer Guide

Welcome to the Hermes Developer Guide! This document explains how the request flow works, how to run local development tasks, and how to debug system components.

---

## Request & Event Flow Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Client as API Client / User
    participant GW as API Gateway (HTTP API + JWT)
    participant CmdAPI as Command API Lambda
    participant EventStore as DynamoDB Event Store
    participant Outbox as Outbox Publisher (SQS)
    participant Bus as EventBridge (hermes-events)
    participant SFN as Step Functions Orchestrator
    participant Worker as Activity Worker Lambdas
    participant Proj as Execution Projection Lambda
    participant ReadModel as DynamoDB Read Model
    participant QueryAPI as Query API Lambda

    Client->>GW: POST /assets (JWT bearer)
    GW->>CmdAPI: Route request with claims
    Note over CmdAPI: Extract AuthContext & Enforce RBAC/Tenant Isolation
    CmdAPI->>EventStore: TransactWrite (AssetRegistered + WorkflowExecutionStarted)
    CmdAPI-->>Client: HTTP 202 Accepted (executionId)
    
    EventStore->>Outbox: SQS Stream Trigger
    Outbox->>Bus: PutEvents to EventBridge
    
    Bus->>SFN: Trigger State Machine (document-pipeline-v1)
    loop Workflow Steps (Validate -> OCR -> Classify)
        SFN->>Worker: Invoke worker function
        Worker-->>SFN: Return step status
        Worker->>GW: POST /step-results
        GW->>CmdAPI: RecordStepResult
        CmdAPI->>EventStore: Append StepCompleted event
    end
    
    Bus->>Proj: Consume WorkflowExecutionCompleted event
    Proj->>ReadModel: Update execution-read-model state
    
    Client->>GW: GET /executions/{executionId}
    GW->>QueryAPI: Fetch execution state
    QueryAPI->>ReadModel: GetItem (TENANT#<id>, EXEC#<id>)
    QueryAPI-->>Client: HTTP 200 OK (execution state)
```

---

## Interactive Developer Script (`scripts/dev.sh`)

Hermes includes a developer shortcut script for local tasks:

```bash
./scripts/dev.sh
```

> **Note:** Option 1 below runs `npm test` only — it does **not** run `npm run build` first, and it does not cover the Java or Python suites. For a first-time run, or after pulling changes to `shared/*`, run `npm run build` manually before using this option. See [`TESTING.md`](TESTING.md) for the complete testing guide.

### Script Options

1. **`1` — Run Unit Tests**: Executes `npm test` (TypeScript workspaces only) across all monorepo workspaces.
2. **`2` — Build & Bundle**: Compiles TypeScript and packages Lambda zips in `infra/.build/`.
3. **`3` — Deploy to AWS**: Uploads zip archives to AWS Lambda in `ap-south-1`.
4. **`4` — Run Smoke Test**: Executes the 8-layer critical path smoke test against live AWS infrastructure.
5. **`5` — Tail CloudWatch Logs**: Streams logs for `command-api`, `execution-projection`, or workers.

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

### Getting a token
Every API route needs a Cognito ID token. The API reads the tenant and the role from it and from nowhere else.

```bash
cd infra/environments/dev
POOL_ID=$(terraform output -raw cognito_user_pool_id)
CLIENT_ID=$(terraform output -raw cognito_client_id)
read -rs DEV_PASSWORD   # at least 12 characters: upper and lower case, a number and a symbol

# Once: create a user in the tenant "tenant-alpha" with the User role
aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username dev-tester \
  --user-attributes Name=custom:tenantId,Value=tenant-alpha --message-action SUPPRESS
aws cognito-idp admin-set-user-password --user-pool-id "$POOL_ID" --username dev-tester \
  --password "$DEV_PASSWORD" --permanent
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL_ID" --username dev-tester \
  --group-name User

# Every hour: the token is valid for one hour
export AUTH_TOKEN=$(aws cognito-idp initiate-auth --client-id "$CLIENT_ID" \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=dev-tester,PASSWORD=$DEV_PASSWORD" \
  --query AuthenticationResult.IdToken --output text)
```

Use the ID token, not the access token: only the ID token carries `custom:tenantId`.

### Manually Testing Security Boundaries
```bash
# No login: expected output HTTP 401
curl -i "https://<api-id>.execute-api.ap-south-1.amazonaws.com/executions/any"

# Tenant Isolation Violation Test, with a token for tenant-alpha
curl -i -X POST "https://<api-id>.execute-api.ap-south-1.amazonaws.com/assets" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  -d '{"s3Key":"test.pdf","tenantId":"tenant-beta"}'
```
Expected output: `HTTP 403 Forbidden` (`TenantIsolationError`).