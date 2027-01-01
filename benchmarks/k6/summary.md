# Hermes  Load Test Summary

## Status: targets only, no k6 run recorded yet

The numbers below are **engineering targets**, not results. The one load test recorded on AWS used the TypeScript harness: [`LOAD_TEST.md`](../../screenshots/aws/tests/test-03/LOAD_TEST.md).

---

## How to Run

```bash
# Prerequisites: k6 (https://k6.io/docs/getting-started/installation/), and an account in
# the groups User and Service:
#   GROUPS_TO_ADD="User Service" ./scripts/invite-user.sh load-test@example.com
export TARGET_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
export AUTH_TOKEN=$(./scripts/get-token.sh)
k6 run --env PROFILE=smoke benchmarks/k6/load-test.js      # smoke, baseline or stress
```

---

## Target SLA Profile (ap-south-1)

| Metric | Target |
|---|---|
| **`POST /assets` p95 Latency** | < 300 ms |
| **`POST /assets` p99 Latency** | < 500 ms |
| **`GET /executions/{id}` p99 Latency** | < 50 ms |
| **Error Rate (5xx)** | < 0.1% (the script fails at 1% of all failed requests) |

---

## Test Script

The k6 test script is at [`benchmarks/k6/load-test.js`](load-test.js).

It uploads one small text file and registers it again and again, so each accepted request runs the whole workflow without Textract. Profiles: `smoke` 2, `baseline` 10 and `stress` 25 parallel users.
