# ADR-005: OpenSearch as Derived Search Index

## Status

Accepted. Optional, off by default (`enable_opensearch`)

## Context

Keyword and vector search over processed document text is a product requirement (F5) but not a source-of-truth concern. Losing the index must be recoverable without data loss.

## Decision

**OpenSearch** is a **CQRS read model** populated exclusively by `event-projections` on execution events. No command handler or activity writes directly to OpenSearch.

Rebuild procedure: replay relevant events from store (or re-read S3 processed outputs).

## Consequences

**Positive**

- Clear failure domain  index loss is reindex, not restore-from-backup crisis.
- Search tuning (kNN, analyzers) isolated from transactional stores.

**Negative**

- Additional cost and ops (OpenSearch domain).
- Eventual consistency between execution complete and searchable.

## Alternatives Considered

| Alternative | Rejected because |
|-------------|------------------|
| pgvector in Postgres | Couples search load to config DB; weaker full-text at scale |
| DynamoDB only | No native full-text / kNN for product search surface |

## Update, December 2026

The domain is billed by the hour, about $40 a month for the smallest useful size, so it is created only with `enable_opensearch = true`. The web page lists documents from DynamoDB and shows the text from S3, and does not need it. Vector search is not implemented.
