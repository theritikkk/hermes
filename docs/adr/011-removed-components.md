# ADR-011: Removed Components and Why

## Status

Accepted

## Context

v1 accumulated services and patterns that sounded impressive but duplicated responsibilities or lacked a v1 use case. Experienced backend design removes dead weight early.

## Decision

Remove or defer the following:

| Component | Disposition | Rationale |
|-----------|-------------|-----------|
| `audit-service` | **Removed** | Event store is the audit log |
| `billing-service` (standalone) | **Deferred** | `usage-projection` counts usage per tenant; nothing is billed |
| `ingestion-service` (standalone) | **Merged**  `command-api` | Upload is `RegisterAsset` command |
| `search-service` (write path) | **Removed** | `opensearch-projection` writes the index when it is enabled |
| SNS between services | **Removed** | EventBridge fan-out sufficient. SNS only sends alarm mails |
| SQS on every SFN step | **Default off** | SFNLambda direct; SQS only for AI backpressure (Phase 2) |
| Distributed locks | **Deferred** | No cross-aggregate lock requirement in Phase 12 |
| Plugin system | **Deferred** | Activity registry in config replaces speculative plugin API |
| Visual workflow builder | **Phase 4** | Emits ASL; not engineering core |
| Virus scan | **Open** | Needed before public sign-up ([`THREAT_MODEL.md`](../../THREAT_MODEL.md), known gaps) |

## Consequences

**Positive**

- Fewer moving parts in Phase 1.
- Clear ownership: one bus, one event store, one command entry.

**Negative**

- Some features arrive later (webhooks, billing dashboards).
- Team must resist re-adding removed services without new ADR.

## Alternatives Considered

Keeping all v1 services "for completeness"  rejected as resume-driven development.
