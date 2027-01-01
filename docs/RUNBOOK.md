# Hermes: Alarm Playbook

What to do when an alarm mail arrives. Deployment, inspection commands and recovery are in the main [`RUNBOOK.md`](../RUNBOOK.md).

---

## 1. Alarms

They are defined in `infra/modules/cloudwatch-alarms` and mail the address in `alert_email`.

| Alarm (prefix `hermes-dev-`) | Fires when | Playbook |
|---|---|---|
| `dlq-outbox-messages` | A message ran out of retries and was filed | A |
| `dlq-outbox-depth` | Messages stay in the dead-letter queue, so `dlq-handler` itself is failing | A |
| `outbox-backlog` | The oldest message in the outbox queue is older than 5 minutes, for 5 minutes in a row | B |
| `eventbridge-failed-invocations` | EventBridge could not reach a target | B |
| `sfn-executions-failed` | More than 5 workflows failed within 5 minutes | C |
| `lambda-errors` | A function ended with an error | C |
| `dynamodb-event_store-errors`, `dynamodb-execution_read_model-errors` | DynamoDB answered with a system error | D |

A budget mail (50%, 80%, or a forecast of 100%) belongs to playbook E.

---

## 2. Playbooks

```bash
export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)     # a user in the group Admin
```

### A: Dead letters

1. List them: `curl -s -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/dlq" | jq`
2. Read `failureReason` and fix the cause.
3. Send each one again: `curl -s -X POST -H "Authorization: Bearer $AUTH_TOKEN" "${BASE_URL%/}/dlq/<id>/redrive"`
4. A message with `canRedrive: false` contains no event to send. The events it was about are published by `outbox-republisher`. Discard it with a reason: `curl -s -X DELETE -H "Authorization: Bearer $AUTH_TOKEN" -d '{"reason":"..."}' "${BASE_URL%/}/dlq/<id>"`
5. If the list is empty but the queue is not, look at the log of `dlq-handler`.

### B: Events do not arrive

1. Is the pipe running? `aws pipes describe-pipe --name hermes-dev-outbox --region ap-south-1`
2. Check the log of `outbox-publisher`, and look for throttled functions in the Lambda console.
3. Nothing is lost: the events are in the event store with `outboxStatus = PENDING`, and `outbox-republisher` publishes them within 10 minutes once the cause is gone.

### C: Workflows fail

1. Damaged or unsupported files fail on purpose, with a reason that the user sees. A few of them are normal.
2. Look at the failed executions in the Step Functions console, or `failureReason` in `GET /executions/<id>`.
3. If a worker or Textract had a problem, fix it. Users can then press "Try again", or run `npx tsx shared/sdk/typescript/src/cli.ts replay trigger <executionId>`.
4. Compensation problems show up as dead letters of the type `CompensationTriggered`. Redriving one continues the rollback.

### D: DynamoDB errors

1. System errors are on the side of AWS. Check the AWS Health Dashboard.
2. `TransactionCanceledException` in a log is something else: two writers met, one of them lost, and the caller retried or got HTTP 409. That is normal in small numbers.

### E: Spending

1. Open Cost Explorer, group by service. Textract should be the largest.
2. `usage-projection` counts executions per tenant and month: item `USAGE#<tenant>` / `MONTH#<yyyy-mm>` in `hermes-dev-execution-read-model`.
3. To slow things down at once, lower `daily_upload_limit` and apply, or disable the user: `aws cognito-idp admin-disable-user --user-pool-id <id> --username <email>`.

---

## 3. Process a Document Again

```bash
curl -s -X POST -H "Authorization: Bearer $AUTH_TOKEN" \
  -d '{"fromStep":"classify","reason":"new keyword rules"}' \
  "${BASE_URL%/}/executions/<executionId>/replay"
```

This starts a new execution that is linked to the old one. Without `fromStep` it continues at the first step without a usable result. Results of earlier steps are taken over if they still exist, so Textract is not paid again for them. The rollback of a failed execution deletes the recognised text, so `ocr` runs again after a failure. The caller must belong to the tenant of the execution, or be in `Admin` and add `"tenantId"`.
