# Hermes — Production-Inspired Serverless Workflow Platform

[![Hermes Platform CI](https://github.com/theritikkk/hermes/actions/workflows/ci.yml/badge.svg)](https://github.com/theritikkk/hermes/actions/workflows/ci.yml)
![AWS Serverless](https://img.shields.io/badge/AWS-Serverless-orange?style=flat&logo=amazon-aws)
![Event Sourcing](https://img.shields.io/badge/Pattern-Event%20Sourcing-blue)
![CQRS](https://img.shields.io/badge/Pattern-CQRS-green)
![Release v1.0.0](https://img.shields.io/badge/Release-v1.0.0-success)

Hermes is a **serverless document workflow platform** on AWS. A signed-in person uploads a PDF, image or text file. Hermes reads the text, recognises the type of document, and reads the fields of invoices and receipts. It checks that the numbers agree, finds invoices that were uploaded twice, and lets a person correct, approve or reject each one. Approved invoices go to a Google Sheet and to a signed webhook, and everything can be downloaded as CSV.

A PDF that contains its text, as most mailed invoices do, is read for free. Scans and photos need Amazon Textract or a model on Amazon Bedrock (`document_reader` in Terraform).

Underneath it is a worked example of Event Sourcing, CQRS, the Transactional Outbox pattern, saga compensation, Step Functions orchestration, distributed observability, multitenant security, and Infrastructure-as-Code. Everything in the default setup is **pay per use**: nothing runs, and nothing is billed by the hour, while nobody uploads.

**Status:** being prepared for a private beta with invited users. There is no public sign-up.

## Runtime Architecture & Service Matrix

| Runtime | Status | Implementation |
|---|---|---|
| **TypeScript / Node 22** | **The deployed platform** | 16 Lambda functions: `command-api`, `query-api`, `validate-worker`, `ocr-worker`, `classify-worker`, `extract-worker`, `saga-compensator`, `execution-projection`, `usage-projection`, `opensearch-projection` (optional), `outbox-publisher`, `outbox-republisher`, `dlq-handler`, `snapshot-trigger`, `webhook-dispatcher`, `sheets-connector`, on shared packages (`@hermes/*`). Web pages in `web/app` |
| **Java 25 + Spring Boot** | *Optional, tested, not deployed* (ADR-014) | `replay-service` (state of an execution at any past point), `admin-service` (registry of workflow versions) |
| **Python** | *Reference, tested, not deployed* (ADR-023) | `embed_worker`, `ner_worker`, `ai_gateway` |

---

## Architecture

```text
 Browser / API client
        │  Cognito ID token
        ▼
 CloudFront (AWS WAF optional) ──► API Gateway HTTP API (JWT check, throttling)
                                      │                    │
                                      ▼                    ▼
                                 command-api           query-api ◄── read models
                                      │                                  ▲
                                      ▼                                  │
                     DynamoDB event store + outbox                       │
                     (one TransactWriteItems per command)                │
                                      │ stream                           │
                                      ▼                                  │
                     EventBridge Pipe ─► SQS ─► outbox-publisher         │
                                                     │                   │
                                                     ▼                   │
                                              EventBridge bus ─► projections
                                                     │
                                                     ▼
                              Step Functions: validate ─► ocr ─► classify ─► extract
                                                     │ on failure
                                                     ▼
                                            saga-compensator
```

The workers append their results to the event store themselves, and those events leave through the same outbox. Diagrams of every flow: [`ARCHITECTURE.md`](ARCHITECTURE.md).

---

## Quickstart

### 1. Run it on your own machine, without AWS
```bash
npm install
npm run build
docker run --rm -d -p 5000:5000 motoserver/moto:5.2.7
npm run local
```
*Opens the real pages and the real Lambda code at `http://127.0.0.1:3000` and prints a demo login. Textract is replaced by a sample answer for images and scans; text files and PDFs that contain their text are really read. The Google Sheet is a sample too, and its rows are printed in the terminal.*

### 2. Run the tests
```bash
npm test                                              # 373 unit, property and contract tests
docker compose -f docker-compose.test.yml up -d
npm run test:integration                              # 27 tests against DynamoDB Local and moto
```
*Build first: packages import each other from `dist/`. [`TESTING.md`](TESTING.md) covers the Java, Python and Terraform checks too, and `./scripts/verify-all.sh` runs them together.*

### 3. Deploy to AWS
```bash
npm install
./scripts/bundle-lambdas.sh

cd infra/environments/dev
terraform init
terraform apply -var alert_email=you@example.com      # review the plan before you confirm
cd ../../..

AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev
```

### 4. Invite people
```bash
./scripts/invite-user.sh person@example.com
```
*Cognito mails a temporary password. `terraform output -raw web_url` prints the address of the pages.*

### 5. Smoke test the deployment
```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```
*Uploads an invoice and follows it through every layer.*

---

## Live Walkthrough Demo

Refer to [`DEMO.md`](DEMO.md) for a structured 10–15 minute step-by-step presentation script covering system overview, architecture, live request execution, Step Functions orchestration, CloudWatch observability, X-Ray tracing, and incident debugging.

---

## Key System Features

- **Transactional Outbox**: events are stored in one DynamoDB transaction with the version check, and the table's stream publishes them. A stored event is always delivered, at least once.
- **CQRS**: an append-only event store for writes, 6 DynamoDB read models for queries, and OpenSearch as an option.
- **Step Functions process manager**: `validate` → `ocr` → `classify` → `extract`, with retries for temporary errors only.
- **Saga compensation**: a failed execution undoes its completed steps, last one first.
- **Invoice review**: number checks, duplicates, corrections with an audit trail, and an approval that is stored in one transaction with the request to deliver the invoice.
- **Google Sheets connector**: adds each approved invoice once, also when an event arrives twice, and tells the user in plain words when the sheet is not shared.
- **Replay**: a document can be processed again from any step, and results of earlier steps that still exist are not paid for twice.
- **Multitenant isolation & RBAC**: Cognito JWT on every route, the tenant taken only from the token, roles `Admin`, `User`, `Service`.
- **Limits that protect the bill**: files per user and day, pages per document, API throttling, and a monthly spending alert that counts usage paid by credits.
- **Observability**: X-Ray tracing, CloudWatch metrics and alarms, and the `hermes-dev-observability-dashboard`.
- **Encryption**: a customer-managed KMS key with yearly rotation, private S3 buckets.

---

## What It Costs

Below **$1 per 1,000 invoices** that are PDFs with their text inside, or about **$13** for scans read with Textract, and almost nothing while idle. The calculation and a comparison with other services are in [`COST_ESTIMATES.md`](COST_ESTIMATES.md).

---

## Load Testing & Empirical Evidence

A native TypeScript load harness (`scripts/load-test.ts`) and k6 benchmark suite are provided:

- **Empirical Dev Load Test Report**: [`screenshots/aws/tests/test-03/LOAD_TEST.md`](screenshots/aws/tests/test-03/LOAD_TEST.md) — live observations for the Smoke ($c=2$) and Baseline ($c=10$) profiles on AWS `dev` (`ap-south-1`), recorded before the login, upload and outbox changes. To be repeated on the current version.
- **Load Test Plan & Safety Controls**: [`screenshots/aws/tests/test-03/LOAD_TEST_PLAN.md`](screenshots/aws/tests/test-03/LOAD_TEST_PLAN.md) — concurrency profiles and circuit breaker limits.
- **Comprehensive Verification Package**: [`screenshots/aws/tests/test-03/README.md`](screenshots/aws/tests/test-03/README.md) — reviewer entry point with 24 curated screenshots.
- **k6 Load Test Script**: [`benchmarks/k6/load-test.js`](benchmarks/k6/load-test.js) — configurable k6 runner.

### Target SLA Profile (ap-south-1)

| Operation / Path | Target SLA |
|---|---|
| **`POST /assets` Ingestion** | p99 < 500 ms |
| **`GET /executions/{id}` CQRS Query** | p99 < 50 ms |
| **Full Workflow, text file** | p99 < 5,000 ms |
| **Full Workflow, one scanned page** | p99 < 15,000 ms |
| **Error Rate (5xx)** | < 0.1% |

> These represent architectural SLA targets. Measured development environment results and CloudWatch observability are preserved in [`screenshots/aws/tests/test-03/LOAD_TEST.md`](screenshots/aws/tests/test-03/LOAD_TEST.md).

---

## Complete Documentation Sitemap & Interview Resources

Hermes includes complete architectural defense and interview preparation material:

- [**EVIDENCE.md**](EVIDENCE.md) — Central index of all empirical verification and architecture evidence
- [**TEST_PLAN.md**](screenshots/aws/tests/test-03/TEST_PLAN.md) — 15-section comprehensive test strategy
- [**TEST_CASES.md**](screenshots/aws/tests/test-03/TEST_CASES.md) — 26-scenario test verification matrix (TC-001 to TC-026)
- [**LOAD_TEST.md**](screenshots/aws/tests/test-03/LOAD_TEST.md) — Non-production load test execution report
- [**TESTING.md**](TESTING.md) — Full testing guide: TypeScript/Java/Python suites, coverage, and troubleshooting
- [**SLO.md**](SLO.md) — Service level targets, error budgets and alert policy
- [**THREAT_MODEL.md**](THREAT_MODEL.md) — STRIDE threat model and known gaps
- [**SCALING.md**](SCALING.md) — What limits the system at each size, and what to do about it
- [**CAPACITY_PLANNING.md**](CAPACITY_PLANNING.md) — Capacity planning for 1M documents per day
- [**SCHEMA_VERSIONING.md**](docs/SCHEMA_VERSIONING.md) — Event schema evolution (v1 → v3) with an upcaster that runs on every read
- [**COST_ESTIMATES.md**](COST_ESTIMATES.md) — Cost of one document, monthly totals, and a comparison with other services
- [**ARCHITECTURE.md**](ARCHITECTURE.md) — Request flow diagrams, failure recovery flows & component mapping
- [**RUNBOOK.md**](RUNBOOK.md) — Deployment, inviting people, troubleshooting and recovery; the short alarm playbook is [`docs/RUNBOOK.md`](docs/RUNBOOK.md)
- [**INTERVIEW_GUIDE.md**](INTERVIEW_GUIDE.md) — Architectural defense, technical Q&A, and elevator pitches
- [**TRADE_OFFS.md**](TRADE_OFFS.md) — Pros & Cons matrix for every architectural component
- [**DECISIONS.md**](DECISIONS.md) — The five central decisions; all records are in [`docs/adr`](docs/adr/README.md)
- [**INCIDENTS.md**](INCIDENTS.md) — Incident post-mortems and Root Cause Analyses (RCA)
- [**DEVELOPMENT.md**](DEVELOPMENT.md) — Developer onboarding, sequence diagrams, and CLI reference
- [**CONTRIBUTING.md**](CONTRIBUTING.md) — Monorepo layout map and PR guidelines
- [**CHANGELOG.md**](CHANGELOG.md) — v1.0.0 Release Notes
