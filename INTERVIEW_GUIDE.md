# Hermes — Technical Interview Guide & Architectural Defense

This guide equips you to defend every architectural choice in Hermes during technical interviews, system design interviews, and engineering discussions.

---

## ⏱ Elevator Pitches

### 30-Second Pitch (Elevator / Quick Introduction)
> "Hermes is a serverless platform that turns documents into data: upload an invoice, get its text, type and fields. It is built on AWS with Event Sourcing, CQRS and the Transactional Outbox pattern. DynamoDB, EventBridge and Step Functions give it at-least-once event delivery without dual writes, and because everything is pay per use, a document costs well under two cents."

### 2-Minute Pitch (Recruiter / Hiring Manager)
> "In event-driven serverless architectures, a common flaw is dual-write vulnerability—writing state to a database and inline publishing to an event bus can cause data loss if either step fails. Hermes solves this by implementing the Transactional Outbox pattern: commands append all their events to a DynamoDB event store in one transaction. The table's stream carries them through a pipe and a queue to a publisher, which sends them to EventBridge.
>
> On the read side, Hermes uses CQRS: queries read exclusively from lightweight DynamoDB read models updated by asynchronous event projections, completely isolating query load from event store writes. Sign-in runs on Cognito, the tenant comes only from the token, and there is tracing, metrics, alarms and a spending alert. The tests run the whole pipeline against local stand-ins for AWS."

### 10-Minute Technical Overview (Senior Technical Interviewer)
> *(Use the walkthrough structure in [`DEMO.md`](DEMO.md) tracing API Gateway → Command API → DynamoDB Event Store → Stream, Pipe and SQS → EventBridge → Step Functions → Workers → CQRS Projections → Query API).*

### 30-Minute Deep-Dive (System Design Interview)
> *(Cover architectural trade-offs, failure modes, disaster recovery, idempotency key design, sequence guards, and the latency targets in [`BENCHMARKS.md`](BENCHMARKS.md) and [`TRADE_OFFS.md`](TRADE_OFFS.md)).*

---

## Technical Q&A & Architectural Defense

### 1. Why EventBridge instead of Amazon SNS or SQS?
- **Answer**: EventBridge provides native content-based event filtering (`detail-type`, `source`, `payload`), rules that start Step Functions directly without Lambda glue code, and an archive that can be replayed. SNS requires separate SQS subscriptions per consumer without native Step Functions parameter transformation.

### 2. Why AWS Step Functions instead of Temporal or Airflow?
- **Answer**: Step Functions is a fully managed AWS serverless primitive with zero cluster management overhead, visual state tracking, built-in retry/backoff policies, and native IAM integration. Airflow and Temporal require running persistent server clusters, which introduces operational infrastructure management overhead for serverless Lambda workloads.

### 3. Why CQRS (Command Query Responsibility Segregation)?
- **Answer**: Write models (append-only event store) and read models (dashboard queries, execution lookups) have completely opposing performance profiles. With CQRS, writes only append, and read models are projected into tables keyed for the questions that are asked (`TENANT#<id>`, `EXEC#<id>`). The price is eventual consistency, and more writes: about 70% of a document's write units go to read models.

### 4. Why DynamoDB as the Event Store instead of PostgreSQL or Kafka?
- **Answer**: DynamoDB handles serverless Lambda bursts without connection pool exhaustion (`MaxConnectionsExceeded`). Its `TransactWriteItems` API enables atomic writes across meta items and event items, and its stream feeds the outbox.

### 5. Why OpenSearch?
- **Answer**: It would answer questions across documents, such as "which contracts mention this supplier". A key-value table cannot. It is optional and off by default, because the smallest domain costs about $40 a month and the beta does not need it. The index is derived from events, so it can be added later.

### 6. Why the Transactional Outbox Pattern?
- **Answer**: Dual writes are a fundamental flaw in distributed systems. If an inline `EventBridge.putEvents()` call fails after a database write, an event is silently lost. In Hermes the stored event is its own outbox entry, so there is only one write. If it succeeds, the event will be published, at least once.

### 7. Why Aggregate Snapshots?
- **Answer**: Replaying 10,000 historical events to reconstruct an aggregate's current state is slow and costly. `snapshot-trigger` monitors aggregate sequence numbers; once sequence crosses threshold $N=50$, it writes a snapshot item (`SNAP#<seq>`). Loading takes the latest snapshot and folds only the events after it. To be honest about it: a document has 6 to 15 events, so this pays off only for longer workflows.

### 8. Why Amazon Cognito?
- **Answer**: Cognito handles user identity management, password flows, custom tenant claims (`custom:tenantId`), and OAuth2 / JWT issuance natively. API Gateway checks the token before a Lambda runs, and the handlers refuse requests without verified claims.

### 9. Why AWS WAFv2?
- **Answer**: Rate limits per IP address and managed rules against common attacks, in front of CloudFront. It is prepared in Terraform but off (`enable_waf`), because at about $7 a month it would cost more than everything else during an invite-only beta. API Gateway throttling and upload limits per user apply meanwhile. It has to be on before public sign-up.

### 10. Why Customer Managed Keys (KMS CMK)?
- **Answer**: Control over who can decrypt, separate from who can reach the table, plus yearly rotation. It costs $1 a month and is the only fixed cost of the default setup.

### 11. What went wrong, and what did you learn?
- **Answer**: The load test in August 2026 lost 66% of its requests at 10 parallel clients. Lambda throttled them: a new account may run only a few functions at once. The numbers are published as they were. Later, a review of the documentation against the code found gaps, such as events that were written and published separately. They were closed in the code, with tests that run the whole pipeline.

### 12. What is not done?
- **Answer**: Routing by workflow version, a second region, burn-rate alerts, retention rules for documents, and accuracy measurements for the document types. The Java services are optional and not deployed. See also the known gaps in [`THREAT_MODEL.md`](THREAT_MODEL.md).
