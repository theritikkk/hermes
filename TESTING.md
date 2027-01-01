# Hermes — Testing Guide

Hermes ships tests across three programming languages in the monorepo. This guide says how to run each suite, what it covers, and what it does not.

---

## 1. Test Landscape at a Glance

| Language / Runtime | Location | Framework | Verified Test Count | Run Command |
|---|---|---|:---:|---|
| **TypeScript, unit** | `shared/*`, `services/*` | Node.js built-in `node:test` via `tsx` | **373 tests** | `npm test` |
| **TypeScript, integration** | `*.integration.test.ts` | the same, with DynamoDB Local and moto | **27 tests** | `npm run test:integration` |
| **Java 25 (Spring Boot)** | `services/admin-service`, `services/replay-service` | JUnit 5 + Mockito + JaCoCo | **42 tests** (19 + 23) | `mvn test` (per service) |
| **Python 3** | `services/ai-workers` | `pytest` | **9 tests** | `pytest -v` |
| **Terraform** | `infra/environments/dev`, `staging` and the 17 modules they use | `terraform fmt`, `terraform validate` | 2 environments | `./scripts/terraform-validate.sh` |
| **Lambda bundles** | the 16 deployed functions | loads every bundle like Lambda does, and reads a PDF | 16 bundles | `./scripts/bundle-lambdas.sh` |

Counted on 27 December 2026. What they cover beyond single functions:

- **The whole pipeline**: `scripts/local/pipeline.integration.test.ts` sends documents from `POST /uploads` to the result, through the real handlers, the real workflow template and the outbox. It covers success, damaged files, retries with rollback, replays, dead letters and tenant isolation.
- **Concurrency**: `shared/event-store/src/concurrency.integration.test.ts` lets 100 writers race for one version against DynamoDB Local. One wins. DynamoDB Local never reports a `TransactionConflict`, so `conflict.test.ts` makes one up.
- **Property-based**: `shared/domain/src/property.test.ts` and `shared/event-store/src/property-replay.test.ts` use `fast-check` to try the reducer, the keys, tenant isolation, snapshots and upcasting on generated inputs.
- **Contracts**: `shared/event-schemas/event-schemas.test.ts` checks `WorkflowExecutionStarted` v1, v2 and v3 and the upcaster against the JSON Schemas.

What runs on GitHub for every pull request: the TypeScript build, unit and integration tests, the bundles, Java, Python, and Terraform validation.

What no automatic test covers: real answers of Textract, Bedrock and Google Sheets, IAM permissions, EventBridge rules and the pipe, and speed. For those, deploy and run section 3.7 and 3.8.

`scripts/e2e-validation.ts`, `runtime-worker-tests.ts`, `load-benchmark-suite.ts` and `chaos-load-suite.py` are older simulations with their own copies of the logic. They do not test the product code.

---

## 2. Prerequisites

- Node.js `>= 20` and npm `>= 10`
- Java 25 JDK + Apache Maven (for `admin-service` and `replay-service`)
- Python 3.10+ with `pytest`
- Docker, for the integration tests and `npm run local`
- Terraform `>= 1.8`

---

## 3. Running Test Suites

### 1. Everything Except Integration Tests
```bash
./scripts/verify-all.sh
```

### 2. TypeScript Unit Tests
```bash
npm run build
npm test
```

### 3. TypeScript Integration Tests
```bash
docker compose -f docker-compose.test.yml up -d
npm run test:integration
docker compose -f docker-compose.test.yml down
```

### 4. Java Services (40 Tests)
```bash
(cd services/admin-service && mvn test)     # 19
(cd services/replay-service && mvn test)    # 21
```

### 5. Python AI Workers (9 Tests)
```bash
(cd services/ai-workers && PYTHONPATH=. pytest -v)
```

### 6. Terraform
```bash
./scripts/terraform-validate.sh
```

### 7. Smoke Test on AWS
```bash
export AUTH_TOKEN=$(./scripts/get-token.sh)
AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
```

### 8. Load Test on AWS
Use an account made with `GROUPS_TO_ADD="User Service" ./scripts/invite-user.sh ...`, because ordinary users have a daily limit. Every accepted request runs the whole workflow on a small text file, without Textract.
```bash
npm run test:load -- --dry-run              # checks the harness only

export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url | sed 's|/$||')
export AUTH_TOKEN=$(./scripts/get-token.sh)
PROFILE=smoke npm run test:load -- --yes    # then PROFILE=baseline
```
There is a k6 version in [`benchmarks/k6`](benchmarks/k6/summary.md).

---

## 4. Empirical Evidence Archive

Recorded in August 2026, on an older version (see the note at the top of [`EVIDENCE.md`](EVIDENCE.md)):
- [**Test Plan & Verification Matrix**](screenshots/aws/tests/test-03/README.md)
- [**Load Test Execution Report**](screenshots/aws/tests/test-03/LOAD_TEST.md)
- [**Curated Evidence Screenshots**](screenshots/aws/tests/test-03/evidence/README.md)
- [**Evidence Index**](EVIDENCE.md)
