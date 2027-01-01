# Hermes — Component Trade-Offs Matrix

A senior engineering candidate must demonstrate deep awareness of the trade-offs inherent in every technical decision. This document details the advantages and limitations of each major component in Hermes.

---

## 1. Amazon EventBridge

| Aspect | Evaluation |
|---|---|
| **Pros** | Serverless native event bus, content-based rule filtering, zero cluster management, native direct target integration with Step Functions and SQS. |
| **Cons** | AWS vendor lock-in, 256 KB maximum payload size limit, non-guaranteed global total ordering across distinct rules, pay-per-event cost at extreme scale (>1B events/mo). |

---

## 2. AWS Step Functions

| Aspect | Evaluation |
|---|---|
| **Pros** | Declarative state machine orchestration, built-in retry and exponential backoff policies, visual workflow graph in console, native IAM security. |
| **Cons** | State transition cost ($0.025 per 1,000 state transitions), JSONPath payload transformation syntax complexity, vendor lock-in compared to open-source alternatives (Temporal/Airflow). |

---

## 3. Amazon DynamoDB (Single-Table Event Store)

| Aspect | Evaluation |
|---|---|
| **Pros** | Unlimited horizontal scaling, zero connection pool exhaustion under Lambda bursts, $O(1)$ key lookups, native CDC via DynamoDB Streams, 99.999% availability. |
| **Cons** | 400 KB item size limit, transactions of at most 100 items and 4 MB that cost twice the write units, GSI modelling, vendor lock-in. |

---

## 4. Transactional Outbox Pattern (DynamoDB Streams → EventBridge Pipe → SQS → Lambda)

| Aspect | Evaluation |
|---|---|
| **Pros** | Eliminates dual-write data loss risk, guarantees at-least-once delivery, decouples API ingestion from downstream event broker availability. |
| **Cons** | Events arrive later than with a direct call (target: published within 1 second, not yet measured), event consumers must implement idempotency guards to handle potential duplicate messages. |

---

## 5. CQRS Architecture

| Aspect | Evaluation |
|---|---|
| **Pros** | Completely isolates write workload (event store) from read queries, enables independent scaling, supports fast specialized read models and full-text search. |
| **Cons** | A read model can be behind for a moment (target: under 500 ms, not yet measured), so the web page keeps asking until the result is there. Increased operational codebase complexity. |

---

## 6. AWS WAFv2 & Cognito Auth

| Aspect | Evaluation |
|---|---|
| **Pros** | Signature checks without application code, standard JWT claims, free for the first 10,000 monthly users. WAF adds rate limits per IP and managed rules at the edge. |
| **Cons** | WAF has a fixed monthly price, about $7 here, which is more than everything else together at beta size. That is why it is off until public sign-up. Scripts need a real token (`scripts/get-token.sh`). |

---

## 7. Zero-Dependency Node.js Native Test Runner (`node --test`)

| Aspect | Evaluation |
|---|---|
| **Pros** | No test framework to maintain, 314 unit tests in about 6 seconds, TypeScript through `tsx`. `fast-check` is the one addition, for property-based tests. |
| **Cons** | Requires Node.js 20 or newer, fewer third-party ecosystem plugins compared to mature frameworks like Jest or Vitest. |
