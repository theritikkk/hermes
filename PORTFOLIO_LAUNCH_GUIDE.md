# Hermes: Launch Guide for Your Portfolio

This step-by-step guide walks you through running the Hermes platform, executing tests and benchmarks, capturing genuine engineering evidence screenshots, updating the repository, and posting a high-impact architectural showcase on LinkedIn.

---

## Phase 1: Local Environment & Verification

First, verify that your local Node.js environment, dependencies, and unit/integration test suites are completely passing.

### 1. Install Dependencies & Build Workspaces
```bash
npm ci
npm run build
```

### 2. Run the Tests
```bash
npm test
docker compose -f docker-compose.test.yml up -d
npm run test:integration
```
*Expected: 362 unit tests and 27 integration tests pass.*

### 3. Try It Without AWS
```bash
docker run --rm -d -p 5000:5000 motoserver/moto:5.2.7
npm run local
```
*Open the printed address and sign in with the printed account.*

---

## Phase 2: Deploy to AWS

This creates resources that can cost money ([`COST_ESTIMATES.md`](COST_ESTIMATES.md)). All steps, including the settings file, are in [`RUNBOOK.md`](RUNBOOK.md).

### 1. Check the Lambda Concurrency Limit
```bash
aws lambda get-account-settings --region ap-south-1 --query AccountLimit.ConcurrentExecutions
```
*If it is below 1,000, request an increase first. A low limit is the most likely reason for the rejected requests in August's load test.*

### 2. Bundle the Code and Deploy
```bash
./scripts/bundle-lambdas.sh
cd infra/environments/dev
terraform init
terraform plan -out=tfplan   # read the plan before the next command
terraform apply tfplan
cd ../../..
AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev
```

---

## Phase 3: Run Live Operations & Benchmarks

Generate real operational activity to populate CloudWatch, X-Ray, DynamoDB, and Step Functions console views.

### 1. Interactive Developer CLI
```bash
./scripts/dev.sh
```
*Option 4 runs the smoke test, option 5 shows the logs.*

### 2. Execute Critical Path Smoke Test
```bash
# A user in the groups User and Service, see RUNBOOK.md
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```
*Uploads a file, starts the pipeline and reads the result through the API. Upload an invoice as a PDF on the web page as well, because the smoke test uses a text file.*

### 3. Run k6 Load Test (Generates CloudWatch & Latency Metrics)
```bash
export TARGET_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)

# Run the test and write the summary to benchmarks/k6/results.json
k6 run --env TARGET_URL=$TARGET_URL --env AUTH_TOKEN=$AUTH_TOKEN \
  --summary-export=benchmarks/k6/results.json benchmarks/k6/load-test.js
```

---

## Phase 4: Screenshot Capture Checklist

Capture the following 11 screenshots from the AWS Console & Terminal. Save them directly into the designated screenshots/ subdirectories.

| # | Target Console / View | Action / Detail | Save Path |
|---|---|---|---|
| 1 | **CloudWatch Dashboard** | Open hermes-dev-observability-dashboard. Capture metrics graphs. | `screenshots/cloudwatch/dashboard.png` |
| 2 | **X-Ray Service Map** | AWS X-Ray -> Traces -> Service Map (shows API Gateway -> Lambda -> DynamoDB -> EventBridge). | `screenshots/xray/service-map.png` |
| 3 | **X-Ray Trace Timeline** | AWS X-Ray -> Select a POST /assets trace -> Capture full duration timeline. | `screenshots/xray/trace-timeline.png` |
| 4 | **Step Functions Graph** | Step Functions -> hermes-dev-document-pipeline-v1 -> Capture green execution graph. | `screenshots/step-functions/execution-graph.png` |
| 5 | **DynamoDB Event Store** | DynamoDB -> Tables -> hermes-dev-event-store -> View Items (PK & SK zero-padded sequence). | `screenshots/dynamodb/event-store.png` |
| 6 | **DynamoDB Read Model** | DynamoDB -> Tables -> hermes-dev-execution-read-model -> View projected COMPLETED state. | `screenshots/dynamodb/read-model.png` |
| 7 | **EventBridge Rules** | EventBridge -> Event Buses -> hermes-dev-events -> View rule targets. | `screenshots/eventbridge/rules.png` |
| 8 | **Smoke Test Terminal** | Terminal output of ./scripts/smoke-test.sh showing green checkmarks. | `screenshots/api/smoke-test.png` |
| 9 | **Unit & Integration Tests** | Terminal output of `npm test` and `npm run test:integration`. | `screenshots/api/unit-tests.png` |
| 10 | **Web Page** | Result of an invoice with its fields. Use an invented invoice, not a real one. | `screenshots/web/result.png` |
| 11 | **Terraform State** | Terminal output of cd infra/environments/dev && terraform plan showing No changes. | `screenshots/api/terraform-plan.png` |

---

## Phase 5: Commit & Tag Release

Once screenshots are saved and benchmarks/k6/results.json is updated:

```bash
git add screenshots/ benchmarks/k6/results.json PORTFOLIO_LAUNCH_GUIDE.md
git commit -m "docs: attach live AWS evidence screenshots, k6 benchmark results, and portfolio launch guide"
git tag -a v1.1.0 -m "Hermes v1.1.0: private beta"
git push origin main
git push origin v1.1.0
```

---

## Phase 6: LinkedIn Post Template

Copy, customize, and post the following update to LinkedIn to announce your project:

```text
I built Hermes, a serverless platform that reads documents: you upload an invoice, receipt or letter, and you get its text, its type and, for invoices and receipts, its fields as a CSV file.

What made it interesting is everything that can go wrong in between:

1. No lost events. Saving data and then publishing a message can fail halfway. Hermes stores both in one DynamoDB transaction and publishes from the table's stream (transactional outbox).
2. Full history. Every step is an event. A document can be processed again from any step, and every attempt stays on record.
3. Rollback. If a step fails for good, the finished ones are undone in reverse order (saga).
4. Separate tenants. Cognito sign-in on every route, and the tenant comes only from the verified token.
5. Almost no fixed costs (about $1 a month). Lambda, DynamoDB, Step Functions and Textract are paid per use: by my calculation about 0.2 US cents for the text of a page and 1.2 cents with invoice fields.

Tested with 362 unit tests, 27 integration tests against DynamoDB Local, 42 Java tests, and Terraform for everything on AWS.

Code: https://github.com/theritikkk/hermes

I would love your feedback, especially if you have built event-sourced systems yourself.

#AWS #Serverless #EventSourcing #SystemDesign #TypeScript #Terraform
```

*Add the load test numbers only after a run on AWS without rejected requests.*

---

## Summary Checklist

- [ ] `npm test` and `npm run test:integration` pass
- [ ] Lambda concurrency limit checked
- [ ] Terraform applied & Lambdas deployed
- [ ] smoke-test.sh executed
- [ ] k6 load test executed & results.json updated
- [ ] 11 screenshots captured & saved in screenshots/
- [ ] Pushed with the tag v1.1.0
- [ ] LinkedIn post published with GitHub repo link
