# Hermes: Evidence

This page lists what has been tested, what has been seen on AWS, and where the records are.

> **The AWS screenshots and the load test are from August 2026** and show an older version (up to commit `f486f06`). The TypeScript tests below were run on the current version on 31 December 2026, Java and Python on 23 December (unchanged since). The current version has been running on AWS since 23 December 2026, with the web pages since 27 December.

---

## Automatic Checks (current version)

| Check | Result | How to repeat it |
|---|---|---|
| TypeScript unit tests | 398 of 398 pass, on Node.js 22 | `npm run build && npm test` |
| TypeScript integration tests (DynamoDB Local and moto) | 27 of 27 pass | `docker compose -f docker-compose.test.yml up -d && npm run test:integration` |
| Java `admin-service` | 19 of 19 pass, on Java 25 | `cd services/admin-service && mvn test` |
| Java `replay-service` | 23 of 23 pass, on Java 25 | `cd services/replay-service && mvn test` |
| Python `ai-workers` | 9 of 9 pass | `cd services/ai-workers && PYTHONPATH=. pytest` |
| Terraform `dev` and `staging` with their 17 modules | valid and formatted | `./scripts/terraform-validate.sh` |
| Lambda bundles | 16 of 16 build and load | `./scripts/bundle-lambdas.sh` |
| Component check | 53 of 53 pass | `node --import tsx scripts/system-component-verifier.ts` |

The same tests run on GitHub for every push to `release/v1.0.0` and every pull request ([`ci.yml`](.github/workflows/ci.yml), [`app-ci.yml`](.github/workflows/app-ci.yml)). `npm run test:coverage` prints the coverage. No minimum is enforced.

---

## First Document on AWS (23 December 2026)

The smoke test sent a small text invoice through the current version, on Node.js 22, in a new AWS account:

| What | Seen |
|---|---|
| Requests without a token | HTTP 401 |
| Upload and `POST /assets` | Accepted, HTTP 202 |
| `document-pipeline-v1` | Succeeded in 5.2 seconds, all 4 steps, no retries |
| Outbox | All 7 events published, queue and dead-letter queue empty |
| Lambda | At most 5 functions at once, none throttled (limit of the account: 10) |
| Status in the API | `COMPLETED` 66 seconds late, so the smoke test failed there. Cause and fix: [INC-2026-05](INCIDENTS.md) |
| Second run, with the fix | All checks of the smoke test pass. `COMPLETED` 0.6 seconds after the last step. No two updates met in this run, so the fix itself was not needed |
| First PDF | Not read: the free plan of AWS does not include Textract. Failed cleanly after 4 tries, with the reason in the API, no leftovers and an empty dead-letter queue. The code no longer retries this error |

### Three Documents at Once (27 December 2026)

| What | Seen |
|---|---|
| Three text invoices at the same moment | All `COMPLETED`, each 0.4 to 0.8 seconds after its last event |
| Updates that met in one row | 2. Both were repeated at once and nothing was lost, so the fix for INC-2026-05 works |
| Events | 21 of 21 counted once |
| Lambda | At most 10 functions at once, none throttled. The limit of the account is now 400 |
| Web page | Loads over CloudFront, and the API refuses requests without a login |

These runs were made before the invoice review was added.

### Invoices on AWS (27 December 2026)

| What | Seen |
|---|---|
| Made-up text invoice | `COMPLETED` after 5.0 seconds, 8 of 8 fields and the item right |
| Made-up PDF invoice, 1 page | `COMPLETED` after 5.4 seconds, read for free (`pdf-text`), 8 of 8 fields and the item right |
| `ocr-worker`, first run | 1.1 seconds after a start of 0.4 seconds, 120 of 512 MB |
| Approval | Stored, delivery `not_configured`, because no Google Sheet is connected |
| A real invoice of an online shop, uploaded on the web page | All fields and the item right, after the rules were corrected for its layout. A second upload of it was reported as a copy |
| Made-up PDF in the layout of a food delivery invoice, after more layouts were added | All fields, three taxes and the item right, approved |

The rules read 8 of 8 real PDFs right (four companies), compared field by field with the documents. They were adjusted for these same files, so this is not an accuracy rate.

Not seen yet: larger PDFs and a real Google Sheet. A crash on the way there is [INC-2026-06](INCIDENTS.md).

### Invoices That the Rules Had Never Seen (31 December 2026)

Ten invoices and receipts in English from nine companies: five real ones, and the five English PDFs from the tests of the open-source project [invoice2data](https://github.com/invoice-x/invoice2data). They were read on a computer with the code that was live on AWS, and compared with the documents.

| Field | Right in the first run | After the rules were corrected |
|---|---|---|
| Total | 7 of 10 (1 wrong, 2 missing) | 10 of 10 |
| Date | 9 of 10 | 10 of 10 |
| Invoice number | 6 of 9 | 9 of 9 |
| Currency | 7 of 10 | 10 of 10 |
| Sender | 4 of 10 | 8 of 10, the other two are marked as unsure |
| All of them | 1 of 10 | 8 of 10 |

**The first run is the honest number.** The second column says only that these mistakes are corrected, because the rules now know these layouts. Ten documents are also too few for a rate. Invoices in Dutch, French and German are not supported: five of six were reported as `general`, one as an invoice without a number, date and total.

The items of a till slip are still not read. Its total is compared with the net total and the taxes instead.

**Second run, with other documents and the corrected rules (live on 31 December 2026, 18:01 to 21:27 UTC).** 16 new invoices and receipts, 9 of them in layouts that the rules had never seen (four layouts of three companies, six of the files from one shop), 7 in layouts that they knew.

| Field | New layouts | Known layouts |
|---|---|---|
| Total | 9 of 9 | 7 of 7 |
| Date | 8 of 9 | 7 of 7 |
| Invoice number | 7 of 7 | 7 of 7 |
| Currency | 8 of 9 | 7 of 7 |
| Sender | 2 of 9 | 5 of 7 |
| All of them | 1 of 9 | 5 of 7 |

The sender was the main problem: the six files of the shop have the words "Tax Invoice" next to the label of the seller, and the rules took them as the name, without a warning.

The rules were corrected again, and since 31 December 2026, 21:27 UTC, they are live. With them, the sender is right on all 16 of these files, and marked as unsure on 2. This is not a measurement: the corrections were made with these files, so it only shows that the mistakes are gone.

The rules of the second run also read 160 invoices of the synthetic dataset [Scanned Invoices OCR](https://huggingface.co/datasets/GenerateRealData/scanned-invoices-ocr) by GenerateRealData (CC BY 4.0), 20 from each of its 8 layouts, as PDFs with text. Total, date, number, currency, taxes and items were right on 160 of 160. The sender and the customer were right on none, because of headings such as "B I L L TO" and a logo with initials.

After corrections that looked at only 4 of the 8 layouts, every field was right on the 80 invoices of the other 4. These documents come from one generator and are cleaner than real ones, so this shows that the corrections are general, not how often real invoices are read right.

### Load, Failures and Recovery on AWS (31 December 2026)

All with made-up documents in a test workspace, half text and half PDF, each from its own made-up user, because of the limit of 20 uploads per user and day. The functions were called directly with the upload to S3 in between, so API Gateway and real logins were not part of the load.

| At the same moment | 20 documents | 50 documents |
|---|---|---|
| `COMPLETED`, with the right number and total | 20 | 50 |
| From registering to `COMPLETED` in the API, median and slowest | 8.0 s, 11.4 s | 3.5 s, 7.7 s |
| `POST /assets`, median and slowest | 172 ms, 539 ms | 336 ms, 1,228 ms |
| Events published and counted once | 120 of 120 | 300 of 300 |
| Lambda functions at once, throttled | 40, none | 110, none |
| Updates that met in one row | 40 | 635 |
| Lambda errors | 0 | 1: an update gave up and was repeated 59 seconds later ([INC-2026-05](INCIDENTS.md)) |

The first round was slower, probably because the functions had to start.

The 50 documents were repeated on the same day with the fixes for this: again 50 of 50 right, now without Lambda errors. All were in the list after 2.7 seconds and `COMPLETED` after 7.6 seconds at the latest (median 6.5). 283 updates met in one row, and 300 of 300 events were counted once.

| What | Seen |
|---|---|
| Damaged, cut off, password-protected, 21 pages, text named `.pdf` | `FAILED` within about 2 seconds, each with its reason |
| 20 pages, and a file of 9.7 MB | `COMPLETED` after 3.3 and 4.4 seconds |
| A file of 10.1 MB, and an empty file | Refused by S3 during the upload |
| A PDF with only a picture | `FAILED` after 2.3 seconds, because Textract is not available in this account |
| "Try again" on a damaged and on a scanned file | A new, linked execution that ends with the same reason. No endless retries |
| Another workspace | Empty list, 404 or 403 for everything of the first one. Identity headers are ignored |
| 16 HTTP requests without a valid token (none, forged, `alg: none`) | 16 times 401 |
| Restore of the event store to a point in time | Ready after 4 minutes 18 seconds. 202 of 202 items equal. The copy was deleted afterwards |
| A message that nothing can process | Tried 5 times within 15 minutes, then listed in `GET /dlq`. The alarm went off about 2 minutes later. Sending it again brought it back after another 15 minutes, and discarding it needs a reason |
| Alarm mails | 10 sent and delivered, by the count of AWS. 6 came from `outbox-backlog`, which went on and off for one message. `lambda-errors` and `sfn-executions-failed` also went off, both because of these tests. All 8 alarms were OK again afterwards. `outbox-backlog` waits longer since then, which has not been tried with another such message |

Not seen: a rollback, because no ordinary file fails after a step that has something to undo. It is covered by the unit and integration tests. A run with two real logins is also open.

---

## To Record Again on AWS

| # | What | How | What it should show |
|---|---|---|---|
| 1 | Lambda concurrency limit | `aws lambda get-account-settings --region ap-south-1` | At least 400, as on 27 December 2026. In August a low limit probably caused the load test failures |
| 2 | Smoke test | `export AUTH_TOKEN=$(./scripts/get-token.sh) && ./scripts/smoke-test.sh` | All checks pass, including 401 without a token |
| 3 | A real document | Upload an invoice as a PDF or photo on the web page | Text, type, fields, CSV download. The smoke test uses a text file, which does not go through Textract |
| 4 | A damaged document | Upload a broken PDF, then "Try again" | Reason of the failure, rollback in the history, new linked execution |
| 5 | Outbox | Event store item and dashboard after step 2 | `outboxStatus = PUBLISHED`, queue empty |
| 6 | Dead letters | Send a broken message to `hermes-dev-outbox`, wait for 5 deliveries | Alarm mail, entry in `GET /dlq`, discard with a reason |
| 7 | Sign-in | Web page, and Cognito with its groups | Sign-in with a new password at first use |
| 8 | Load test: smoke, baseline, stress | `npm run test:load -- --yes` with `PROFILE` | No HTTP 503 |
| 9 | Screenshots 1 to 14 and 20 to 24 below | [`SCREENSHOTS_INSTRUCTIONS.md`](SCREENSHOTS_INSTRUCTIONS.md) | Current functions, state machine, dashboard and alarms |
| 10 | Costs after a week | AWS Billing, by service | Compare with [`COST_ESTIMATES.md`](COST_ESTIMATES.md) |

---

## Records from August 2026

| Record | Result |
|---|---|
| [Overview](screenshots/aws/tests/test-03/README.md) | 260 TypeScript, 42 Java and 9 Python tests passed at that time |
| [Load test on AWS](screenshots/aws/tests/test-03/LOAD_TEST.md) | Smoke 18 of 20 accepted, baseline 68 of 200 accepted, stress not run |
| [Test cases](screenshots/aws/tests/test-03/TEST_CASES.md) | 30 cases, with today's automatic test and what August's run showed |
| [List of the screenshots](screenshots/aws/tests/test-03/evidence/README.md) | 24 screenshots |

---

## Screenshots from August 2026 (`screenshots/aws/tests/test-03/evidence/`)

| # | Artifact | File Path | Category | Content Description |
|---|---|---|---|---|
| 1 | **Monorepo Verification** | [`evidence/01-monorepo-verification-pass.png`](screenshots/aws/tests/test-03/evidence/01-monorepo-verification-pass.png) | Monorepo Pipeline | Unified verification passing all 5 verification tiers in one run. |
| 2 | **AWS Lambda** | [`evidence/02-aws-lambda-functions.png`](screenshots/aws/tests/test-03/evidence/02-aws-lambda-functions.png) | AWS Configuration | 12 of the 13 Lambda functions of that version in `ap-south-1`. |
| 3 | **AWS Step Functions** | [`evidence/03-aws-step-functions.png`](screenshots/aws/tests/test-03/evidence/03-aws-step-functions.png) | AWS Configuration | Active `document-pipeline-v1` state machine orchestration. |
| 4 | **AWS EventBridge** | [`evidence/04-aws-eventbridge-bus.png`](screenshots/aws/tests/test-03/evidence/04-aws-eventbridge-bus.png) | AWS Configuration | EventBridge event bus with 90-day archive for event replay. |
| 5 | **EventBridge Rules** | [`evidence/05-aws-eventbridge-rules.png`](screenshots/aws/tests/test-03/evidence/05-aws-eventbridge-rules.png) | AWS Configuration | Content-filtered routing rules dispatching workflow events. |
| 6 | **DynamoDB Tables** | [`evidence/06-aws-dynamodb-tables.png`](screenshots/aws/tests/test-03/evidence/06-aws-dynamodb-tables.png) | AWS Configuration | All 6 single-table DynamoDB instances deployed in `ap-south-1`. |
| 7 | **Event Store Table** | [`evidence/07-aws-dynamodb-event-store.png`](screenshots/aws/tests/test-03/evidence/07-aws-dynamodb-event-store.png) | AWS Runtime | Event-sourced transaction items with sequential versioning & tenant keys. |
| 8 | **Read Model Table** | [`evidence/08-aws-dynamodb-execution-read-model.png`](screenshots/aws/tests/test-03/evidence/08-aws-dynamodb-execution-read-model.png) | AWS Runtime | Asynchronously projected execution state items in DynamoDB. |
| 9 | **AWS SQS Queues** | [`evidence/09-aws-sqs-queues.png`](screenshots/aws/tests/test-03/evidence/09-aws-sqs-queues.png) | AWS Configuration | Transactional outbox queue and Dead Letter Queue (`hermes-dev-outbox-dlq`). |
| 10 | **AWS SQS DLQ** | [`evidence/10-aws-sqs-dlq.png`](screenshots/aws/tests/test-03/evidence/10-aws-sqs-dlq.png) | AWS Runtime | Dead Letter Queue details demonstrating zero visible messages under health. |
| 11 | **CloudWatch Dashboard** | [`evidence/11-aws-cloudwatch-dashboard.png`](screenshots/aws/tests/test-03/evidence/11-aws-cloudwatch-dashboard.png) | AWS Observability | Live dashboard graphs for workflow duration, API latency, & health. |
| 12 | **CloudWatch Alarms** | [`evidence/12-aws-cloudwatch-alarms.png`](screenshots/aws/tests/test-03/evidence/12-aws-cloudwatch-alarms.png) | AWS Observability | Metric alarms monitoring DLQ depth ($>0$), Lambda errors, and SFN failures. |
| 13 | **Hermes CLI** | [`evidence/13-hermes-cli-help.png`](screenshots/aws/tests/test-03/evidence/13-hermes-cli-help.png) | Developer CLI | Interactive CLI menu, workflow compiler, and execution triggers. |
| 14 | **TypeScript Tests** | [`evidence/14-typescript-tests-pass.png`](screenshots/aws/tests/test-03/evidence/14-typescript-tests-pass.png) | Test Suite | 260 unit, integration, and contract tests across 57 suites passing. |
| 15 | **Property Tests** | [`evidence/15-typescript-property-tests.png`](screenshots/aws/tests/test-03/evidence/15-typescript-property-tests.png) | Test Suite | Randomised tests of the domain rules in that version. |
| 16 | **Concurrency Tests** | [`evidence/16-event-store-concurrency-tests.png`](screenshots/aws/tests/test-03/evidence/16-event-store-concurrency-tests.png) | Test Suite | 100 writers race for one version, 1 succeeds, 99 fail (against a mock at that time). |
| 17 | **Java Admin Tests** | [`evidence/17-java-admin-service-tests.png`](screenshots/aws/tests/test-03/evidence/17-java-admin-service-tests.png) | Test Suite | 19 JUnit 5 tests passing in `services/admin-service`. |
| 18 | **Java Replay Tests** | [`evidence/18-java-replay-service-tests.png`](screenshots/aws/tests/test-03/evidence/18-java-replay-service-tests.png) | Test Suite | 23 JUnit 5 tests passing in `services/replay-service`. |
| 19 | **Python AI Tests** | [`evidence/19-python-tests-pass.png`](screenshots/aws/tests/test-03/evidence/19-python-tests-pass.png) | Test Suite | 9 pytest worker test cases passing in `services/ai-workers`. |
| 20 | **Terraform Validation** | [`evidence/20-terraform-validation-pass.png`](screenshots/aws/tests/test-03/evidence/20-terraform-validation-pass.png) | Infrastructure | Automated validation across all 18 modules, `dev`, and `staging`. |
| 21 | **CloudWatch Metrics** | [`evidence/21-load-test-cloudwatch-lambda-metrics.png`](screenshots/aws/tests/test-03/evidence/21-load-test-cloudwatch-lambda-metrics.png) | Live Load Test | Invocations, duration, and 0.0 error monitoring during load test. |
| 22 | **CloudWatch Throttles** | [`evidence/22-load-test-cloudwatch-lambda-throttles.png`](screenshots/aws/tests/test-03/evidence/22-load-test-cloudwatch-lambda-throttles.png) | Live Load Test | Lambda concurrency throttle spikes observed during burst traffic. |
| 23 | **API Gateway Route** | [`evidence/23-load-test-api-gateway-route-integration.png`](screenshots/aws/tests/test-03/evidence/23-load-test-api-gateway-route-integration.png) | Live Load Test | `POST /assets` HTTP route attached to `hermes-dev-command-api`. |
| 24 | **CloudWatch Log Streams** | [`evidence/24-load-test-cloudwatch-log-streams.png`](screenshots/aws/tests/test-03/evidence/24-load-test-cloudwatch-log-streams.png) | Live Load Test | 18 active Lambda execution container log streams on 2026/08/26. |

---

## Where the Main Claims Are Tested

| Claim | Test |
|---|---|
| Events and their outbox state are stored together, and nothing is lost if publishing fails | `shared/event-store/src/event-store.test.ts`, `services/lambda-workers/outbox-*` , `scripts/local/pipeline.integration.test.ts` |
| Two writers never store the same version | `shared/event-store/src/concurrency.integration.test.ts` |
| Read models are correct after repeated, late and unordered events | `execution-projection.integration.test.ts`, `usage-projection.integration.test.ts` |
| Old events stay readable (v1 → v2 → v3) | `shared/event-store/src/upcaster.test.ts`, `shared/event-schemas/event-schemas.test.ts` ([`docs/SCHEMA_VERSIONING.md`](docs/SCHEMA_VERSIONING.md)) |
| A failed workflow is rolled back | `saga-compensator/src/handler.test.ts`, `pipeline.integration.test.ts` |
| Every route needs a token, and tenants are separated | `shared/domain/src/auth.test.ts`, `pipeline.integration.test.ts` ([`THREAT_MODEL.md`](THREAT_MODEL.md)) |

---

## Demonstration & Review Artifacts

- [**DEMO.md**](DEMO.md) — script for a demonstration
- [**RUNBOOK.md**](RUNBOOK.md) — Operations, deployment playbooks, and disaster recovery
- [**INTERVIEW_GUIDE.md**](INTERVIEW_GUIDE.md) — design questions and answers
- [**SLO.md**](SLO.md) — service level objectives and error budgets
- [**COST_ESTIMATES.md**](COST_ESTIMATES.md) — cost per document, and a comparison with other products
- [**TESTING.md**](TESTING.md) — Multi-language testing guide and commands
- [**TEST_PLAN.md**](screenshots/aws/tests/test-03/TEST_PLAN.md) — test plan
- [**TEST_CASES.md**](screenshots/aws/tests/test-03/TEST_CASES.md) — 30 test cases
- [**LOAD_TEST.md**](screenshots/aws/tests/test-03/LOAD_TEST.md) — load test report from August 2026
