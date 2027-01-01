# Hermes: Capacity Planning

What **1,000,000 documents per day** would need on AWS. This is arithmetic on measured usage per document, not a load test at that size.

---

## 1. Workload

| Parameter | Value | Source |
|---|---|---|
| Documents per day | 1,000,000 | assumption |
| Events per document | 7: `AssetRegistered`, `WorkflowExecutionStarted`, 4 × `StepCompleted`, `WorkflowExecutionCompleted` | `document-pipeline-v1` |
| Size of a stored event | 0.8 to 1.6 KB, average 1.2 KB | one document through the real handlers |
| Write units per document | ~200: ~60 in the event store with its index, ~140 in the read models | same run, DynamoDB Local's consumed capacity |
| Read units per document | ~50, including the web page checking for the result | same run |
| Peak | 3 × the average | assumption |

---

## 2. Throughput

| | Average | Peak (3 ×) |
|---|---:|---:|
| Documents | 11.6 / s | 35 / s |
| Events | 81 / s | 243 / s |
| DynamoDB write units | 2,300 / s | 6,900 / s |
| DynamoDB read units | 580 / s | 1,740 / s |
| Step Functions transitions | 70 / s | 210 / s |
| Lambda invocations | 520 / s | 1,560 / s |

### Against the limits

- **DynamoDB, table**: an on-demand table takes 40,000 write units per second by default. Fine.
- **DynamoDB, one partition**: 1,000 write units per second. Events are spread by aggregate, so the event store has no hot key. The **tenant, metrics and usage counters are one item per tenant**: a single tenant sending more than roughly 40 documents per second would be throttled there first. Lambda retries absorb short peaks.
- **Lambda concurrency**: 1,560 invocations per second at ~0.15 s is about 240 in parallel. The workers that wait for Textract add 35 documents per second × ~5 s = 175. Around **415 of the default 1,000**, but new AWS accounts often start at **10**. That is what throttled the load test in August. Check it with `aws lambda get-account-settings` and ask for an increase first.
- **Textract**: the number of pages per second is limited per account and region, and the default is lower than this. **It is probably the first limit a real workload meets.** Look it up in Service Quotas, and ask for an increase before a large import.
- **API Gateway** is set to 50 requests per second with bursts of 100, on purpose. 35 documents per second need two calls each plus the reads, so the setting has to go up.

---

## 3. Storage

| | Per day | Per month | Per year |
|---|---:|---:|---:|
| Events (7 × 1.2 KB, stored twice because of the index) | 17 GB | 500 GB | 6.1 TB |
| Uploaded documents at 1 MB | 1 TB | 30 TB | 365 TB |

At $0.285 per GB-month a year of events costs about $1,750 per month to keep. Before that size, old events should be exported to S3 and expired from the table. Hermes does not do that yet.
