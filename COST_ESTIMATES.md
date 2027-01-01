# Hermes: AWS Cost Estimates

**About $3 for 1,000 one-page documents a month, or about $13 when the fields of invoices are read too. About $1 in a month without documents.**

These are **calculated estimates, not a bill**. The prices are AWS's published ones for `ap-south-1` (Mumbai), read from the [AWS Price List](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/price-changes.html) on 23 December 2026, before tax and without free tiers except where noted. The usage per document comes from running one document through the real handlers and counting the database requests and events. Lambda time and the time Textract needs are assumptions. Compare with the real bill after the beta's first weeks.

---

## 1. Cost of One Document

One page, one execution, all four steps:

| Service | Used by one document | Price | Per 1,000 documents |
|---|---|---|---:|
| **Amazon Textract, text** | 1 page | $1.50 / 1,000 pages | **$1.50** |
| Step Functions | 6 transitions | $0.0285 / 1,000 | $0.17 |
| DynamoDB | ~200 write and ~50 read units | $0.71 and $0.1425 / million | $0.15 |
| Lambda | ~45 invocations, ~3.3 GB-seconds | $0.20 / million, $0.0000166667 / GB-second | $0.06 |
| KMS | ~20 requests | $0.03 / 10,000 | $0.06 |
| S3 | 1 MB, 6 writes | $0.025 / GB-month, $0.005 / 1,000 | $0.06 |
| CloudWatch Logs | ~40 KB | $0.67 / GB | $0.03 |
| API Gateway, EventBridge, Pipes, SQS | 14 calls, 7 events, 21 messages | | $0.03 |
| **Text and type of document** | | | **$2.06** |
| **Textract AnalyzeExpense** (invoices and receipts only) | 1 page | $10.00 / 1,000 pages | **+$10.00** |

Textract is the price of a document. Everything Hermes adds around it is about $0.06 per hundred documents.

Text files (`.txt`) and PDFs that contain their text are read without Textract, so they cost about $0.56 per 1,000, also with invoice fields. An approval adds a few events, so an approved invoice of this kind stays below $1 per 1,000 by the same calculation (not measured).

### Each month, with or without documents

| Item | Cost |
|---|---:|
| KMS key (each yearly rotation adds a key version at $1) | $1.00 |
| Queue polling by Lambda, stored logs and backups | ~$0.10 |
| Alarms, dashboard, metrics | free at this size (10 alarms, 3 dashboards, 10 metrics) |
| **Total** | **~$1.10** |

### Totals

| One-page documents per month | Text and type | With invoice fields |
|---:|---:|---:|
| 100 | $1.31 | $2.31 |
| 1,000 | $3.16 | $13.16 |
| 10,000 | $22 | $122 |
| 100,000 | $207 | $1,207 |

A new AWS account also gets 1,000 pages of text and 100 pages of invoice fields per month free for its first 3 months.

---

## 2. Compared with Other Services

1,000 one-page invoices a month, with their fields, at the prices published on 23 December 2026:

| Service | Per month | Based on |
|---|---:|---|
| **Hermes** | **~$13** | Section 1, on your own AWS account |
| [Parseur](https://parseur.com/pricing) | $129 | Plan with 1,000 pages. 20 pages a month are free |
| [Docparser](https://docparser.com/pricing) | $159 | Plan with 1,000 credits. One credit is a document of up to 5 pages |
| [Nanonets](https://nanonets.com/pricing) | ~$300 | $0.30 per extraction run, pay as you go |

So Hermes costs roughly a tenth of them **in service charges**. What that number leaves out:

- **They do more.** Custom fields and templates, email inboxes, connections to Google Sheets, Zapier and accounting software, and customer support. Hermes reads a fixed set of invoice and receipt fields, and exports to CSV, one Google Sheet and webhooks.
- **Someone has to run Hermes**: deploy it, watch the alarms, invite users.
- **Longer documents** cost Hermes per page. Docparser charges one credit for up to 5 pages, so for 5-page invoices the gap shrinks to about $62 against $159.
- **Accuracy has not been compared.** Try the same documents in both before choosing.

---

## 3. What Keeps the Bill Down

| Control | Default | Where |
|---|---|---|
| Files per user and day | 20 | `daily_upload_limit` |
| Pages per PDF | 20 | `max_document_pages` |
| Pages per invoice whose fields are read | 5 | `max_expense_pages` |
| API requests | 50 per second, bursts of 100 | `infra/modules/http-api` |
| Damaged, empty, oversized or unsupported files | rejected before Textract | `validate-worker` |
| Retry of a failed document | results of earlier steps are reused where they still exist | `POST /executions/{id}/replay` |
| Spending alert | mail at 50% and 80% of $10, and when the forecast reaches 100% | `monthly_budget_usd`, `alert_email` |

The alert counts usage that AWS credits pay for. AWS reports costs a few hours late, so it warns; it does not stop anything. At the defaults, one user can cause at most 20 files × 20 pages of text and 20 × 5 pages of fields, about **$1.60 a day**.

### Options with a fixed price, all off by default

| Option | Cost per month | Turn it on when |
|---|---:|---|
| AWS WAF (`enable_waf`) | ~$7, plus $0.60 per million requests | before public sign-up |
| OpenSearch (`enable_opensearch`) | ~$40 (one `t3.small.search`, 10 GB) | people need to search across many documents |
| Java services on ECS Fargate with Aurora | not priced here, runs around the clock | you need the workflow version registry |

---

## 4. At Higher Volume

3 million one-page documents a month (100,000 a day):

| | Per month |
|---|---:|
| Platform without Textract | ~$1,680 |
| of which Step Functions | ~$513 |
| of which DynamoDB | ~$447 |
| Textract, text ($0.60 per 1,000 pages after the first million) | $2,700 |
| **Text and type** | **~$4,380** |

What would be worth changing at that size:

1. **Step Functions Express** charges $1.00 per million executions plus duration ($0.0000167 per GB-second). For runs of about 5 seconds that is a few dollars instead of $513. Express runs are at-least-once and end after 5 minutes. The workers are idempotent, but a very long PDF would need another path.
2. **Fewer read-model writes.** About 70% of the write units go to the read models. Batching the audit and usage counters would cut most of it.
3. **Lambda on ARM** costs 20% less per GB-second.
