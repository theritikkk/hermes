# Changelog & Release Notes

All notable changes to Hermes will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased] - Private Beta

### Added
- **PDFs that contain their text are read for free**, without Textract: `ocr-worker` takes the text out of the file, and rules in `extract-worker` find the fields and items.
- **Invoice review** (`POST /executions/{id}/review`): number checks, duplicates, corrections, approve and reject, on the page and in the events `DocumentReviewed`, `DeliveryRequested` and `DeliveryRecorded`.
- **Google Sheets connector** (`sheets-connector`, `POST /executions/{id}/deliveries` to send again). Webhooks also get `DocumentReviewed`.
- `scripts/connect-sheet.sh` stores the key and the id of a Google Sheet.
- A warning when the sender was only guessed from the top of the page, and does not look like a company.
- **Models on Amazon Bedrock** as another reader for scans (`document_reader = "bedrock"`). Tested only with replaced answers so far.
- **Web pages** (`web/app`, CloudFront): sign in, upload, results, text, CSV download, "Try again".
- **Forgot password** on the sign-in page: Cognito mails a code, and the user chooses a new password.
- **Uploads** (`POST /uploads`): presigned S3 forms limited to one file, its size and type, with a daily limit per user.
- **Real processing**: `ocr-worker` reads documents with Amazon Textract, `classify-worker` recognises the type with keyword rules, the new `extract-worker` reads the fields of invoices and receipts, and `validate-worker` rejects damaged, oversized and unsupported files.
- **Replay** (`POST /executions/{id}/replay`): a new, linked execution that takes over the results of earlier steps.
- **Saga compensation**: `saga-compensator` rolls back the finished steps of a failed execution.
- **Dead-letter API** (`/dlq`, group `Admin`): list, send again, discard with a reason.
- `GET /executions` and `GET /executions/{id}/text`.
- `npm run local`: the whole product on one machine, without AWS. `npm run test:integration`: 27 tests against DynamoDB Local and moto.
- Spending alert that counts usage paid by credits. `scripts/invite-user.sh`, `scripts/get-token.sh`.
- `requestedBy` in the events, for the audit trail.

### Changed
- **Ten unseen invoices** showed mistakes in the reading rules, which are corrected: till slips with a net total, tables of the taxes, amounts in two currencies, groups of items with a subtotal each, codes and sizes such as "64GB" read as amounts, senders below the page. The currency is the one of the total.
- The title of a document decides between invoice and receipt, one mention of "invoice" in a long text is not enough, and `insurance` and `ticket` are types of their own.
- **The sender** is found more often: titles and headings are never a name, a name can go on in the next line, and without a label the name that is in the email or web address, or above the signature, counts. Such a name is marked as unsure, because it can be the customer or a payment service, and so is a name after "From", "To" or "Payable to" that is not a company.
- Items keep the amounts after a discount if those add up. A discount or delivery charge that is printed explains a total that differs from subtotal and tax.
- Without an invoice number, the order number is proposed and marked as unsure.
- A PDF of which only a few pages are pictures is read, with a note and a check in place of those pages. Before, the whole file failed.
- After 50 documents at once on AWS: updates that meet in one row are repeated for up to five seconds, an execution of another tenant gets the same 404 as an unknown one, and `outbox-backlog` waits until the delay lasts.
- **Outbox**: all events of a command are written in one transaction and published only through the table's stream (EventBridge Pipe, SQS, `outbox-publisher`). Before, `command-api` published directly.
- **Sign-in is required** on every route. Identity headers are ignored. The tenant comes only from the token.
- Events are upcast to the current version whenever they are read. Commands start from snapshots.
- `replay-service` (Java) reads the keys and events that the platform writes. It answers questions about past states and no longer claims to start replays.
- OpenSearch and AWS WAF are off by default (`enable_opensearch`, `enable_waf`), because both have a fixed monthly price.
- Metrics have no tenant labels any more. Every label combination was billed as a metric, and the dashboard showed none of them.
- The Lambda functions and CI use Node.js 22. AWS no longer supports Node.js 20.
- `deploy-dev.yml` is started by hand. A merge no longer deploys. The tests run on every push to `release/v1.0.0`, the default branch.
- CI also runs the integration, Java and Python tests and loads every bundle.
- The SDK and the CLI call the endpoints that exist. The configuration is now `apiUrl` and `idToken`.

### Fixed
- `npm test` failed on Node 20, which the test pattern did not support, and left out the SDK.
- `scripts/bundle-lambdas.sh` failed on a fresh copy, and the first `terraform apply` missed `placeholder.zip`.
- Webhooks for a tenant without a secret were signed with a default one. They are not sent now.
- Users could change their own `custom:role` attribute through Cognito, and it counted as their role. The attribute is locked, and roles come only from groups.
- The Java services could not start on Java 25, the version they are built for. They use Spring Boot 3.5 now.
- The dashboard's 4xx and 5xx graphs asked for metrics that do not exist.
- A PDF or photo in an AWS account without Textract (free plan) fails at once with a readable reason, not after 4 tries.
- An execution could show `COMPLETED` a minute late, when two events of one tenant met in the same row (INC-2026-05).

---

## [v1.0.0] - 2026-08-11 — Initial Production-Inspired Release

### Summary
Initial release of Hermes: a production-inspired serverless workflow orchestration platform on AWS demonstrating Event Sourcing, CQRS, Transactional Outbox pattern, Step Functions state machine orchestration, distributed observability, multitenant security, and Infrastructure-as-Code.

### Added
- **Core Platform (`@hermes/domain`, `@hermes/event-store`, `@hermes/command-handlers`)**:
  - Append-only event store on DynamoDB.
  - Transactional Outbox pattern using DynamoDB Streams, SQS buffer, and `outbox-publisher` Lambda.
  - Step Functions process manager integration (`document-pipeline-v1`, `document-pipeline-v2`, `approval-flow-v1`, `batch-etl-v1`).
  - Aggregate snapshotting mechanism (`snapshot-trigger`).
  - Stale outbox republisher (`outbox-republisher`) and poison message handler (`dlq-handler`).

- **CQRS Read Models & Query API**:
  - 6 dedicated DynamoDB read model tables (`execution`, `workflow`, `asset`, `tenant`, `metrics`, `audit`).
  - OpenSearch bulk indexer (`opensearch-projection`) with monthly index rotation.
  - Query API handler (`query-api`) for fast $O(1)$ lookups.

- **Authentication, Tenant Isolation & RBAC**:
  - Amazon Cognito User Pool integration with JWT authorizer.
  - Role-Based Access Control (`Admin`, `User`, `Service` roles).
  - Strict tenant boundary isolation enforcer (`TenantIsolationError`).

- **Observability & Security Hardening**:
  - AWS X-Ray active distributed tracing across 13 Lambda functions.
  - CloudWatch Embedded Metric Format (EMF) operational metrics.
  - CloudWatch Observability Dashboard (`hermes-dev-observability-dashboard`).
  - AWS WAFv2 Web ACL (`RateLimitPerIP` + AWS Managed Common Ruleset).
  - S3 Public Access Blocks & Glacier Lifecycle transitions.
  - KMS Customer Managed Key automatic rotation (`enable_key_rotation = true`).

- **Developer Experience & Tooling**:
  - Zero-dependency Node.js native test runner test suite (21 unit tests).
  - GitHub Actions CI workflow (`.github/workflows/ci.yml`).
  - Interactive CLI tool (`scripts/dev.sh`).
  - Automated 8-layer critical path smoke test script (`scripts/smoke-test.sh`).
