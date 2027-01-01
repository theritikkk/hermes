# Hermes — Runbook

This runbook covers every operational procedure needed to deploy, validate, and troubleshoot Hermes in a live AWS environment. A shorter playbook for alarms is in [`docs/RUNBOOK.md`](docs/RUNBOOK.md).

**Architecture reference:** [`ARCHITECTURE.md`](ARCHITECTURE.md)\
**Automated smoke test:** [`scripts/smoke-test.sh`](scripts/smoke-test.sh)

---

## Table of Contents

1. [Prerequisites](#1-prerequisites)
2. [First-Time Deployment](#2-first-time-deployment)
3. [Updating Lambda Code](#3-updating-lambda-code)
4. [Updating Infrastructure](#4-updating-infrastructure)
5. [Smoke Test — Validate the Deployment](#5-smoke-test--validate-the-deployment)
6. [Observability — Where to Look](#6-observability--where-to-look)
7. [Troubleshooting Playbooks](#7-troubleshooting-playbooks)
8. [DLQ Management](#8-dlq-management)
9. [Production Hardening & Disaster Recovery](#9-production-hardening--disaster-recovery)
10. [On-Call Escalation Matrix](#10-on-call-escalation-matrix)
11. [EventBridge Archive Replay](#11-eventbridge-archive-replay-operational-runbook)

---

## 1. Prerequisites

### Local tools (all environments)

| Tool | Version | Purpose |
|---|---|---|
| Terraform | ≥ 1.8.0 | Infrastructure provisioning |
| AWS CLI v2 | ≥ 2.15 | AWS API access, Lambda deploy |
| Node.js | ≥ 20 | TypeScript build |
| `jq` | ≥ 1.6 | JSON parsing in scripts |
| `curl` | any | HTTP testing |

### AWS credentials

```bash
aws configure            # or: export AWS_PROFILE=hermes-dev
aws sts get-caller-identity   # verify access
```

Required IAM permissions: `AdministratorAccess` or a custom policy covering Lambda, DynamoDB, Step Functions, EventBridge (with Pipes and Scheduler), SQS, SNS, S3, CloudFront, Cognito, IAM, KMS, API Gateway, Budgets and CloudWatch.

---

## 2. First-Time Deployment

> **Before you start:** a new AWS account may allow only 10 Lambda functions to run at the same time, which is too few. Check with `aws lambda get-account-settings --region ap-south-1` (`ConcurrentExecutions`) and, if it is below 1,000, request an increase under Service Quotas → AWS Lambda → Concurrent executions. It can take a day or more.
>
> A new account also needs two other things. **Textract** works only on the [Paid Plan](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.md) of AWS. On the free plan every scan and photo fails with "needs a subscription for the service". Remaining credits are kept, but the upgrade cannot be undone, and AWS bills you once the credits are used up. **CloudFront** may refuse with "Your account must be verified", which AWS Support has to lift.

### Step 1: Clone, install and build

```bash
git clone https://github.com/theritikkk/hermes
cd hermes
npm install
./scripts/bundle-lambdas.sh             # builds, packages, and loads every bundle once
```

This also creates `infra/environments/dev/placeholder.zip`, which Terraform needs to create the functions.

### Step 2: Settings

Create `infra/environments/dev/terraform.tfvars` (ignored by git):

```hcl
alert_email = "you@example.com"   # alarms and spending alerts
# monthly_budget_usd = 10         # when the alert mails are sent
# daily_upload_limit = 20         # files per user and day
# document_reader    = "bedrock"  # read scans with a model instead of Textract
# enable_waf         = true       # before public sign-up, about $7 a month
# enable_opensearch  = true       # about $40 a month
```

### Step 3: Create the infrastructure

```bash
cd infra/environments/dev
terraform init
terraform apply                         # read the plan before you confirm
cd ../../..
```

CloudFront takes a few minutes. With `enable_opensearch` the domain takes another 10 to 20. AWS sends a mail to `alert_email` that has to be confirmed before alarms arrive.

**Upgrading an environment from before December 2026:** read the plan carefully. It should change the user pool client and not replace the user pool or a table. OpenSearch and the old WAF are removed unless they are enabled. Users created before need the attribute `custom:tenantId`; create them again with `invite-user.sh`.

### Step 4: Deploy the code

```bash
AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev
```

Until this has run, every function answers with an error that names the script. `opensearch-projection` is reported as missing when OpenSearch is off.

The same can be started by hand on GitHub: Actions → "Deploy — Dev" → Run workflow. It needs the secret `AWS_DEPLOY_ROLE_DEV`. A merge to `main` does **not** deploy.

### Step 5: Create your account

```bash
GROUPS_TO_ADD="User Service Admin" ./scripts/invite-user.sh you@example.com my-workspace
(cd infra/environments/dev && terraform output -raw web_url)
```

Sign in on that page with the temporary password from the mail and choose your own. "Forgot password?" there mails a code for a new one, once the first password is set. `scripts/get-token.sh` in step 6 can do the same, without the page.

### Step 6: Validate

```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```

Expected output: `ALL SMOKE TEST LAYERS PASSED` with exit code 0.

### Step 7: Invite people

```bash
./scripts/invite-user.sh person@example.com            # a workspace of their own
./scripts/invite-user.sh person@example.com acme       # shares the workspace "acme"
```

To block someone: `aws cognito-idp admin-disable-user --user-pool-id <id> --username person@example.com`.

---

### Step 8: Connect a Google Sheet (optional)

Once for the installation: in the [Google Cloud console](https://console.cloud.google.com/), create a project, enable the Google Sheets API, create a service account without any roles, and download a JSON key for it. Create a sheet, then run:
```bash
./scripts/connect-sheet.sh TENANT
```
It finds the key in `~/Downloads`, shows the address to share the sheet with, asks for the sheet's link, and stores both. The same by hand:
```bash
aws ssm put-parameter --region ap-south-1 --type SecureString \
  --name /hermes/dev/googleServiceAccount --value file://key.json
rm key.json
```
For each tenant: share the sheet with the `client_email` of the key as an editor, and store the id from the sheet's address (`/spreadsheets/d/<id>/`).
```bash
aws ssm put-parameter --region ap-south-1 --type String \
  --name /hermes/dev/tenants/TENANT/googleSheetId --value SHEET_ID
```
Rows go to the first tab, and an empty tab gets a header first. The page of an invoice shows whether it arrived, and "Send to Google Sheets" tries again. Hermes has access only to sheets that are shared with that address.

## 3. Updating Lambda Code

Whenever TypeScript source changes:

```bash
./scripts/bundle-lambdas.sh
AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev
```

Then run the smoke test to verify:

```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```

### How bundling works

`bundle-lambdas.sh`:
1. Runs `npm run build` — compiles all TypeScript packages in the right order.
2. For each Lambda, copies `dist/*` and `package.json` into `infra/.build/<name>/`.
3. Runs `scripts/copy-deps.js` to vendor npm dependencies into `infra/.build/<name>/node_modules/`.
4. Zips the contents of `infra/.build/<name>/` (files at archive root — `handler.js` must be at `/`).
5. Loads every bundle the way Lambda does, so a missing dependency shows up before the deploy.

`deploy-lambdas.sh`:
1. Calls `aws lambda update-function-code --zip-file` for each Lambda.
2. Calls `aws lambda wait function-updated` before moving to the next.

### Adding a new Lambda to the bundle pipeline

1. Add a `bundle <name> <path>` line to `scripts/bundle-lambdas.sh`.
2. Add the name to the `LAMBDAS` array in `scripts/deploy-lambdas.sh`.
3. Add a `lambda-function` module to `infra/environments/dev/main.tf` with `filename = local.placeholder_zip` and its own `policy_json`.
4. Run `bundle-lambdas.sh` → `terraform apply` → `deploy-lambdas.sh` → `smoke-test.sh`.

---

## 4. Updating Infrastructure

```bash
cd infra/environments/dev
terraform plan    # review changes
terraform apply   # apply
```

After any IAM policy change, re-run the smoke test — IAM propagation can take up to 10 seconds.

> **Note:** Terraform manages the configuration of the functions, not their code. A function that Terraform creates new starts with the placeholder, so run `deploy-lambdas.sh` after an apply that created one.

### Adding KMS permissions to a Lambda

If a Lambda accesses an encrypted DynamoDB table or SQS queue, its `policy_json` must include:

```hcl
{
  Effect   = "Allow"
  Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
  Resource = module.kms.key_arn
}
```

`kms:Decrypt` — required for reads (DynamoDB `GetItem`, `Query`, SQS `ReceiveMessage`).  
`kms:GenerateDataKey` — required for writes (DynamoDB `PutItem`, `UpdateItem`, SQS `SendMessage`).

---

## 5. Smoke Test — Validate the Deployment

### Run (auto-resolve from Terraform outputs)

```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```

### Run (explicit env vars)

```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 \
API_URL=https://<id>.execute-api.ap-south-1.amazonaws.com \
SFN_ARN=arn:aws:states:ap-south-1:<account>:stateMachine:hermes-dev-document-pipeline-v1 \
DLQ_URL=https://sqs.ap-south-1.amazonaws.com/<account>/hermes-dev-outbox-dlq \
./scripts/smoke-test.sh
```

### What it tests

| Layer | Check |
|---|---|
| 0 | A request without a token gets HTTP 401 |
| 1 | A small invoice is uploaded through `POST /uploads` and S3, and `POST /assets` returns HTTP 202 with `executionId` |
| 2+3 | The Step Functions execution reaches `SUCCEEDED` within 60 s |
| 5 | `execution-read-model` shows `COMPLETED`, and the file was classified as an invoice |
| 8 | `GET /executions/{id}` and `GET /executions/{id}/text` return the result and the text |
| 7 | The dead-letter queue is empty |

The test uses a text file, so it does not call Textract. Upload a scanned page in the browser to check that part.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | All layers passed |
| `1` | At least one assertion failed — see output for which layer and why |

---

## 6. Observability — Where to Look

### CloudWatch Logs

| Lambda | Log Group |
|---|---|
| command-api | `/aws/lambda/hermes-dev-command-api` |
| query-api | `/aws/lambda/hermes-dev-query-api` |
| validate-worker | `/aws/lambda/hermes-dev-validate-worker` |
| ocr-worker | `/aws/lambda/hermes-dev-ocr-worker` |
| classify-worker | `/aws/lambda/hermes-dev-classify-worker` |
| extract-worker | `/aws/lambda/hermes-dev-extract-worker` |
| saga-compensator | `/aws/lambda/hermes-dev-saga-compensator` |
| execution-projection | `/aws/lambda/hermes-dev-execution-projection` |
| outbox-publisher | `/aws/lambda/hermes-dev-outbox-publisher` |
| dlq-handler | `/aws/lambda/hermes-dev-dlq-handler` |

Tail logs in real time:

```bash
aws logs tail /aws/lambda/hermes-dev-command-api \
  --region ap-south-1 --follow
```

Filter for errors only:

```bash
aws logs tail /aws/lambda/hermes-dev-command-api \
  --region ap-south-1 --filter-pattern '"level":"ERROR"'
```

### Step Functions — execution history

```bash
# List recent executions
aws stepfunctions list-executions \
  --state-machine-arn arn:aws:states:ap-south-1:<account>:stateMachine:hermes-dev-document-pipeline-v1 \
  --region ap-south-1 --max-results 5

# Get full execution history
aws stepfunctions get-execution-history \
  --execution-arn <execution-arn> \
  --region ap-south-1
```

### DynamoDB — inspect event store

```bash
# List events for an execution
aws dynamodb query \
  --table-name hermes-dev-event-store \
  --region ap-south-1 \
  --key-condition-expression "PK = :pk" \
  --expression-attribute-values '{":pk":{"S":"AGG#WorkflowExecution#<executionId>"}}' \
  --output json | jq '.Items[] | {key: .SK.S, type: .eventType.S, outbox: .outboxStatus.S}'
```

### DynamoDB — inspect read model

```bash
aws dynamodb get-item \
  --table-name hermes-dev-execution-read-model \
  --region ap-south-1 \
  --key '{"PK":{"S":"TENANT#<tenantId>"},"SK":{"S":"EXEC#<executionId>"}}'
```

### DLQ depth

```bash
aws sqs get-queue-attributes \
  --queue-url https://sqs.ap-south-1.amazonaws.com/<account>/hermes-dev-outbox-dlq \
  --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible \
  --region ap-south-1
```

---

## 7. Troubleshooting Playbooks

### `Runtime.ImportModuleError: Cannot find module 'handler'`

**Cause:** Lambda zip was built with files nested inside a subdirectory (e.g., `command-api/handler.js`) instead of at the archive root (`handler.js`).

**Fix:**

```bash
./scripts/bundle-lambdas.sh
AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev
```

Check the zip structure before deploying:

```bash
unzip -l infra/.build/command-api.zip | grep handler.js
# Correct:   3795  handler.js
# Wrong:     3795  command-api/handler.js
```

---

### `AccessDeniedException` from KMS

**Cause:** A Lambda is reading or writing a KMS-encrypted DynamoDB table or SQS queue, but its execution role lacks `kms:Decrypt` or `kms:GenerateDataKey` on the CMK.

**Symptom in CloudWatch Logs:**
```
AccessDeniedException: User: ...assumed-role/hermes-dev-command-api-role/...
is not authorized to perform: kms:Decrypt on resource: arn:aws:kms:...
```

**Fix:** Add to the Lambda's `policy_json` in `infra/environments/dev/main.tf`:

```hcl
{
  Effect   = "Allow"
  Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
  Resource = module.kms.key_arn
}
```

Then:

```bash
cd infra/environments/dev && terraform apply
```

---

### `POST /assets` returns HTTP 500 `{"error":"internal error"}`

1. Check CloudWatch Logs for `command-api`:
   ```bash
   aws logs tail /aws/lambda/hermes-dev-command-api --region ap-south-1 --since 5m
   ```

2. Common causes:

   | Log message | Cause | Fix |
   |---|---|---|
   | `Cannot find module 'handler'` | Wrong zip structure | Re-bundle (`bundle-lambdas.sh`) |
   | `AccessDeniedException` (KMS) | Missing KMS IAM grant | Add `kms:Decrypt`/`kms:GenerateDataKey` to role |
   | `ResourceNotFoundException` (DynamoDB) | Wrong table name env var | Check `EVENT_STORE_TABLE` Lambda env var |
   | `AccessDeniedException` (DynamoDB) | Missing table action in policy | Add `dynamodb:PutItem`/`dynamodb:Query` |
   | `TooManyRequestsException`, HTTP 503 without a log line | Lambda concurrency of the account is used up | Raise the quota (section 2) |

---

### Step Functions execution not starting

1. Confirm EventBridge rule is `ENABLED`:
   ```bash
   aws events list-rules \
     --event-bus-name hermes-dev-events \
     --region ap-south-1 \
     --query 'Rules[*].{Name:Name,State:State}' --output table
   ```

2. Check the EventBridge rule target is the correct SFN ARN:
   ```bash
   aws events list-targets-by-rule \
     --rule hermes-dev-workflow-execution-started \
     --event-bus-name hermes-dev-events \
     --region ap-south-1
   ```

3. See whether the event left the outbox. If the event store shows `outboxStatus = PENDING`:
   ```bash
   aws pipes describe-pipe --name hermes-dev-outbox --region ap-south-1 --query '[CurrentState,StateReason]'
   aws logs tail /aws/lambda/hermes-dev-outbox-publisher --region ap-south-1 --since 15m
   ```
   `outbox-republisher` publishes stranded events within 10 minutes once the cause is gone.

---

### `InvalidParameterValueException` during `terraform apply` (Lambda creation)

**Cause:** Lambda execution role lacks `sqs:SendMessage` on its DLQ at `CreateFunction` time. AWS validates DLQ permissions synchronously.

**Symptom:** `Still creating...` repeated every 10s in the Terraform CLI.

**Fix:** Ensure `aws_iam_role_policy.dlq` exists in the Lambda module with `sqs:SendMessage` on `var.dlq_arn` and that `aws_lambda_function` has `depends_on` referencing it. The module at `infra/modules/lambda-function/main.tf` already includes this.

---

### Execution projection not writing to read model

1. Check `execution-projection` logs for errors:
   ```bash
   aws logs tail /aws/lambda/hermes-dev-execution-projection \
     --region ap-south-1 --since 10m
   ```

2. Verify the EventBridge rule targeting `execution-projection` exists and is `ENABLED`:
   ```bash
   aws events list-rules \
     --event-bus-name hermes-dev-events \
     --region ap-south-1
   ```

3. Look for the missed events in the dead letters (section 8). After Lambda's own retries they are filed there and can be redriven.

---

## 8. DLQ Management

`dlq-handler` empties the dead-letter queue within seconds and files every message in the event store table (`DLQ#<queue>` / `MSG#<id>`, kept 90 days). So the queue itself is normally empty, and the alarm `hermes-dev-dlq-outbox-messages` tells you that something arrived. Work with the filed messages through the API. The caller must be in the `Admin` group.

```bash
export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)
```

### List

```bash
curl -s -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/dlq?maxMessages=20" | jq
```

Look at `failureReason` and `eventType`. `isPoisonMessage` means that it failed 5 deliveries or more, so find the cause before you send it again. `canRedrive: false` means that there is nothing to send, for example because it is only the note that a batch of a stream failed; `outbox-republisher` publishes the events it was about.

### Send again, after the cause is fixed

```bash
curl -s -X POST -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/dlq/<id>/redrive"
```

### Discard

```bash
curl -s -X DELETE -H "Authorization: Bearer $AUTH_TOKEN" \
  -d '{"reason":"test data"}' "${BASE_URL%/}/dlq/<id>"
```

The message stays on file with who closed it, when and why. The same three actions exist in the CLI: `npx tsx shared/sdk/typescript/src/cli.ts dlq list`.

### The queue itself is not empty

Then `dlq-handler` is failing, and the alarm `hermes-dev-dlq-outbox-depth` fires as well. Check its log. The queue keeps messages for 14 days.

---

## 9. Production Hardening & Disaster Recovery

### Security & Hardening Controls

| Component | Protection Mechanism | Specification |
|---|---|---|
| **API Gateway** | Throttling | 50 requests per second, bursts of 100. JWT check on every route |
| **AWS WAF** (off by default, `enable_waf`) | Web ACL `hermes-dev-web-waf` on CloudFront | Rate limit per IP, AWS managed rules |
| **S3 Buckets** | Public Access Block & Lifecycle Configuration | Block all public access; non-current versions transition to `STANDARD_IA` at 30 days, `GLACIER` at 90 days, expire at 180 days |
| **KMS Customer Keys** | Automatic CMK Key Rotation | `enable_key_rotation = true` enabled on KMS Customer Managed Key |
| **Tenant Isolation** | Strict Application-Level Enforcer | The tenant comes from the token; another tenant's execution gets the same 404 as an unknown one, anything else a 403 (`TenantIsolationError`) |
| **Role-Based Access** | Cognito User Pool Groups (`Admin`, `User`, `Service`) | Role checks in every handler (`RBACError`) |

### Disaster Recovery

Hermes runs in one region.

| | Target | Based on |
|---|---|---|
| **RPO** (data that may be lost) | 5 minutes | DynamoDB point-in-time recovery restores to any second up to about 5 minutes ago. S3 buckets are versioned |
| **RTO** (time until it works again) | 4 hours | Restore the table, point Terraform at it, replay the EventBridge archive |

The first half was practised on 31 December 2026: a copy of the event store was ready after 4 minutes and equal to the original ([`EVIDENCE.md`](EVIDENCE.md)). Switching the platform to a restored table has not been tried. `infra/modules/multi-region-dr` is a building block for a second region and is not used by any environment.

### DynamoDB Point-in-Time Recovery (PITR)

The event store and all read models have PITR enabled. To restore:

```bash
aws dynamodb restore-table-to-point-in-time \
  --source-table-name hermes-dev-event-store \
  --target-table-name hermes-dev-event-store-restored \
  --restore-date-time 2026-08-11T12:00:00Z \
  --region ap-south-1
```

The copy has the items, keys, indexes and encryption of the original. Its stream, point-in-time recovery and TTL are **off**, so after a restore:

1. Turn all three on (stream with new and old images, as in `infra/modules/dynamodb-table`).
2. Point the outbox Pipe and `snapshot-trigger` at the new stream. Without this, no event leaves the table.
3. Set the new name as `EVENT_STORE_TABLE` on the functions, or swap the table in Terraform.

> The read models can be rebuilt from events, so only the event store has to be restored.

### Rebuild a Read Model from Events

For the last 90 days, replay the EventBridge archive (section 11). Older events are only in the event store; republishing those needs a small script that does not exist yet.

---

## 10. On-Call Escalation Matrix

| Severity | Condition | Response SLA | Action |
|---|---|---|---|
| **SEV-1** | More than 100 open dead letters **or** `command-api` error rate > 5% **or** Step Functions execution failures > 10% | 15 minutes | Page primary on-call. Stop all releases. |
| **SEV-2** | Dead letters arriving repeatedly **or** events `PENDING` for more than 10 minutes | 1 hour | List the dead letters (section 8). Check the EventBridge rules and the outbox pipe. |
| **SEV-3** | Any single Lambda `AccessDeniedException` | 4 hours | Add missing IAM/KMS grant, `terraform apply`, redeploy Lambda. |
| **SEV-4** | Smoke test failing after a deploy | Next business day | Run `bundle-lambdas.sh` + `deploy-lambdas.sh`. Check CloudWatch Logs. |

### First 5 minutes checklist (any incident)

```bash
# 1. Is the API responding?
curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/executions"

# 2. Are Lambda functions running the latest code?
aws lambda get-function-configuration \
  --function-name hermes-dev-command-api \
  --region ap-south-1 \
  --query '[CodeSha256, LastModified]'

# 3. Are there dead letters?
curl -s -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/dlq" | jq '.messages | length'

# 4. Did the last Step Functions execution succeed?
aws stepfunctions list-executions \
  --state-machine-arn arn:aws:states:ap-south-1:<account>:stateMachine:hermes-dev-document-pipeline-v1 \
  --region ap-south-1 --max-results 1 \
  --query 'executions[0].{status:status,startDate:startDate}'
```

---

## 11. EventBridge Archive Replay Operational Runbook

Hermes provisions an immutable 90-day EventBridge Event Archive (`hermes-dev-events-archive`) attached to the `hermes-dev-events` bus (`infra/modules/eventbridge/main.tf`).

### When to Initiate an Event Replay

Use event replay when:
1. A downstream projection Lambda (e.g. `execution-projection`, `opensearch-projection`) was down or misconfigured and missed event delivery.
2. A bug in a projection function was fixed, requiring historical read model state to be re-computed.
3. A disaster recovery or new region bring-up requires populating CQRS read models from historical integration events.

### Step 1 — Choose the Time Window and the Rules

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUS_ARN="arn:aws:events:ap-south-1:$ACCOUNT:event-bus/hermes-dev-events"
ARCHIVE_ARN="arn:aws:events:ap-south-1:$ACCOUNT:archive/hermes-dev-events-archive"

# The rule of the projection to rebuild
RULE_ARN=$(aws events list-rules --event-bus-name hermes-dev-events --region ap-south-1 \
  --query "Rules[?contains(Name,'execution-projection')].Arn" --output text)
```

> **Always name the rules.** A replay without `FilterArns` reaches every rule on the bus. It would start the state machine again for each old document and send old webhooks a second time.

### Step 2 — Start the Replay

```bash
aws events start-replay \
  --replay-name "projection-recovery-$(date +%Y%m%d%H%M%S)" \
  --event-source-arn "$ARCHIVE_ARN" \
  --event-start-time 2026-08-12T00:00:00Z \
  --event-end-time 2026-08-12T14:00:00Z \
  --destination "{\"Arn\":\"$BUS_ARN\",\"FilterArns\":[\"$RULE_ARN\"]}" \
  --region ap-south-1
```

### Step 3 — Monitor Replay Progress

Check replay status (`RUNNING`, `COMPLETED`, or `FAILED`):

```bash
aws events describe-replay \
  --replay-name "projection-recovery-<timestamp>" \
  --region ap-south-1
```

Or list all active replays:

```bash
aws events list-replays \
  --event-source-arn "$ARCHIVE_ARN" \
  --region ap-south-1
```

### What to Expect

- The events arrive with their original content, minute by minute, not in exact order.
- `execution-projection` compares sequence numbers, `usage-projection` remembers event ids, and `opensearch-projection` overwrites by execution id. So nothing is counted twice and nothing newer is overwritten.
- If a read model holds wrong data, delete the affected items first. Otherwise the sequence check skips the old events.
