# Hermes: Scaling Analysis

What breaks first at each size, and what to do about it. The numbers come from [`CAPACITY_PLANNING.md`](CAPACITY_PLANNING.md); none of these sizes has been load tested.

| Documents / day | Events / day | What limits it | What to do |
|---|---|---|---|
| **Beta: up to 200** (10 users × 20 files) | 1,400 | Nothing, apart from a new account's Lambda concurrency, which can be as low as 10 | Ask AWS for the usual 1,000 before inviting people |
| **10,000** | 70,000 | Textract pages per second during bursts | Raise the Textract quota. Step Functions already retries throttled calls with backoff |
| **100,000** | 700,000 | The API throttle of 50 requests per second; Step Functions is the largest cost after Textract | Raise the throttle. Move to Express Workflows ([`COST_ESTIMATES.md`](COST_ESTIMATES.md), section 4) |
| **1,000,000** | 7,000,000 | Lambda concurrency; counter items of a very large tenant | Request 5,000 concurrent executions. Split the counters of a tenant over several items and add them up when reading |
| **10,000,000** | 70,000,000 | EventBridge `PutEvents` quota per region; storage of old events | Publish through Kinesis Data Streams, export old events to S3 |

`outbox-publisher` already takes 10 messages per batch and publishes them in one call. The number of functions running in parallel follows the queue, so the outbox itself scales with Lambda concurrency.
