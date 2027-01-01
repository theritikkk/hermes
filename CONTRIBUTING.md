# Contributing to Hermes

Thank you for your interest in contributing to Hermes! This guide outlines the development workflow, coding standards, and process for submitting changes.

---

## Code of Conduct

Maintain a respectful, professional, and collaborative community environment.

---

## Development Setup

### 1. Requirements

- **Node.js**: `>= 20.0.0`
- **Terraform**: `>= 1.8.0`
- **AWS CLI**: `>= 2.15`
- **npm**: `>= 10.0.0`

### 2. Initial Setup

```bash
# Clone the repository
git clone https://github.com/theritikkk/hermes
cd hermes

# Install dependencies
npm install

# Build all TypeScript workspace packages
npm run build

# Run unit test suite
npm test
```

---

## Repository Structure

Hermes is structured as an `npm` workspace monorepo:

```
hermes/
├── shared/                       # Core domain libraries & utilities
│   ├── domain/                   # Domain models, event types, AuthContext & RBAC
│   ├── event-store/              # DynamoDB Event Store & replay logic
│   ├── command-handlers/         # Command processing handlers
│   ├── activity-runner/          # Step Functions worker loop runner
│   ├── textract/                 # Amazon Textract client shared by ocr and extract
│   ├── event-schemas/            # JSON Schemas of the events, with contract tests
│   ├── sdk/typescript/           # Client, CLI and WorkflowBuilder
│   └── observability/            # Structured logging & X-Ray tracing
├── services/                     # Microservices & worker Lambdas
│   ├── command-api/              # Uploads, commands, replays, dead letters
│   ├── query-api/                # HTTP GET CQRS read model queries
│   ├── lambda-workers/           # Async background event workers
│   │   ├── saga-compensator/     # Rolls back the steps of a failed execution
│   │   ├── outbox-publisher/     # Publishes stored events to EventBridge
│   │   ├── snapshot-trigger/     # DynamoDB Stream aggregate snapshotter
│   │   ├── dlq-handler/          # Poison message auditor
│   │   ├── webhook-dispatcher/   # HMAC signed HTTP webhook sender
│   │   └── outbox-republisher/   # Cron stale event republisher
│   ├── event-projections/        # CQRS projection consumers
│   │   ├── execution-projection/ # Multi-model DynamoDB projection
│   │   ├── usage-projection/     # Monthly usage counter projection
│   │   └── opensearch-projection/# NDJSON OpenSearch indexing projection
│   ├── activity-workers/         # Step Functions workflow workers
│   │   ├── validate-worker/      # Size, file type, pages, damage
│   │   ├── ocr-worker/           # Text, with Amazon Textract
│   │   ├── classify-worker/      # Type of document, with keyword rules
│   │   └── extract-worker/       # Fields of invoices and receipts
│   ├── replay-service/           # Java, optional: past states of an execution
│   ├── admin-service/            # Java, optional: workflow registry
│   └── ai-workers/               # Python, reference workers
├── web/app/                      # Sign-in, upload and results pages
├── workflows/templates/          # Step Functions definitions
├── infra/                        # Infrastructure-as-Code (Terraform)
│   ├── modules/                  # Reusable Terraform infrastructure modules
│   └── environments/             # Environment manifests (dev, staging)
└── scripts/                      # Bundle, deploy, invite, test; local/ runs Hermes without AWS
```

---

## Development & Testing Workflow

> For the full testing guide — including the Java (`admin-service`, `replay-service`) and Python (`ai-workers`) suites, coverage, and troubleshooting — see [`TESTING.md`](TESTING.md).

### 1. Creating a Feature Branch

```bash
git checkout -b feature/my-new-feature
```

### 2. Unit Testing

Write unit tests in `src/*.test.ts` next to your code (not in subfolders: Node 20 does not expand `**`) using Node's native test runner (`node:test`):

```typescript
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

describe('Feature Test', () => {
  test('executes logic cleanly', () => {
    assert.equal(1 + 1, 2);
  });
});
```

Tests that need a database or S3 are named `*.integration.test.ts` and run with `npm run test:integration`.

Run unit tests across workspaces:
```bash
npm run build && npm test
```

### 3. Bundling & Deploying to AWS Dev Environment

```bash
# Bundle Lambdas into infra/.build/
./scripts/bundle-lambdas.sh

# Deploy zip packages to AWS Lambda
AWS_REGION=ap-south-1 ./scripts/deploy-lambdas.sh dev

# Execute live AWS smoke test
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```

---

## Pull Request Guidelines

1. **Self-Review**: Ensure `npm run build`, `npm test` and `npm run test:integration` pass. If your change touches `admin-service`, `replay-service`, or `ai-workers`, also run `mvn test` / `pytest` (or `./scripts/verify-all.sh`).
2. **Commit Messages**: Use clean, descriptive conventional commits (`feat: add usage limit alarm`, `fix: handle SQS retry timeout`).
3. **CI Pipeline**: PRs must pass `.github/workflows/ci.yml` (TypeScript with integration tests, bundles, Terraform) and `app-ci.yml` (TypeScript, Java, Python). Merging does not deploy: `deploy-dev.yml` is started by hand.
4. **Documentation**: Change the documents in the same pull request. Numbers need a source, and targets are called targets.
