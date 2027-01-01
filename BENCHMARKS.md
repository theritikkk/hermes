# Hermes — Performance Engineering & SLA Targets

> **Integrity Notice**: This document contains **engineering SLA targets and architectural latency estimates**, not measured production results.  
> To generate real benchmark data, run the k6 load test script against your live deployment:  
> see section 2.

---

## 1. Engineering SLA Targets per Component

These targets are derived from the architectural design (DynamoDB single-digit ms reads, Lambda cold-start budget, EventBridge propagation SLA). They should be validated against your deployment. The only recorded AWS run is [`LOAD_TEST.md`](screenshots/aws/tests/test-03/LOAD_TEST.md), made on an older version; it covers `POST /assets` only.

| Operation / Path | Target SLA | Architectural Basis |
|---|---|---|
| **`POST /assets` Ingestion** | p99 < 500 ms | One DynamoDB `TransactWriteItems` + JWT validation + Lambda overhead |
| **Outbox Propagation** (stored to published) | p99 < 1,000 ms | DynamoDB Stream → EventBridge Pipe → SQS → Lambda → `PutEvents` |
| **EventBridge → Step Functions Trigger** | p99 < 100 ms | Native EventBridge target rule (no additional Lambda invocation) |
| **Full Workflow, text file** | p99 < 5,000 ms | 4 sequential workers + Step Functions transitions |
| **Full Workflow, one scanned page** | p99 < 15,000 ms | As above, plus up to two Textract calls |
| **`GET /executions/{id}` Query** | p99 < 50 ms | O(1) DynamoDB `GetItem` from pre-projected read model |

---

## 2. Load Test Setup

The k6 load test script is at [`benchmarks/k6/load-test.js`](benchmarks/k6/load-test.js).

### How to generate real results

```bash
# 1. Install k6: https://k6.io/docs/getting-started/installation/
# 2. Set the API address and a token
export TARGET_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)

# 3. Run the load test and keep the summary
k6 run --summary-export=benchmarks/k6/results.json benchmarks/k6/load-test.js
```

`benchmarks/k6/results.json` in this repository is a placeholder until then.

---

## 3. Why Not Include Fabricated Numbers?

This project explicitly avoids presenting fabricated benchmark numbers as real measurements. The architectural patterns implemented here (Transactional Outbox, CQRS, DynamoDB single-table event store, EventBridge native targets) are well-understood in the industry with documented latency profiles.

If you are evaluating this project and want to verify latency claims, deploy the stack and run the k6 script above.
