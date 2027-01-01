# Hermes  Event Schema Versioning & Upcasting Strategy

This document details the event schema evolution and upcasting strategy for Hermes.

---

## 1. Schema Evolution Principles

Domain events are immutable facts persisted in the event store (`hermes-dev-event-store`). When business requirements require schema updates:
1. **Never mutate old events in place**: Historical events retain their original schema and `eventVersion`.
2. **Backward Compatibility**: New fields are optional or assigned default values via upcaster functions.
3. **Upcasting at Read Time**: `DynamoEventStore` passes every event it reads through `upcastEvent`, so reducers and projections only ever see the current version.
4. **New events carry the current version**: the command handlers stamp them with `currentEventVersion(eventType)`.

The JSON Schemas of all versions are in [`shared/event-schemas`](../shared/event-schemas), and `event-schemas.test.ts` checks them against each other and the upcaster.

---

## 2. Example: `WorkflowExecutionStarted` (v1 → v2 → v3)

| Version | Added field | Value for older events |
|---|---|---|
| v1 | (first version) | |
| v2 | `priority`: `NORMAL`, `HIGH` or `CRITICAL` | `NORMAL` |
| v3 | `correlationGroupId` | the part of the event's `correlationId` before the first `-` |

Version 3 also allows the optional fields `requestedBy`, `replayOf`, `replayFromStep` and `replayReason`. They need no new version, because an event without them is still complete.

The chain is in [`shared/event-store/src/upcaster.ts`](../shared/event-store/src/upcaster.ts). Each entry turns version N into N+1, so an event of version 1 passes through both:

```typescript
const UPCASTERS: Record<string, Record<number, Upcast>> = {
  [EventTypes.WorkflowExecutionStarted]: {
    // v2 added priority.
    1: (event) => ({ ...event.payload, priority: event.payload.priority ?? 'NORMAL' }),
    // v3 added correlationGroupId.
    2: (event) => ({
      ...event.payload,
      correlationGroupId:
        event.payload.correlationGroupId ?? correlationGroupId(event.correlationId),
    }),
  },
};
```

To add a version: write the schema file, add one entry to the chain, and extend `event-schemas.test.ts`. The version number on new events follows from the chain.

---

## 3. Migration Strategy Matrix

| Change Type | Migration Strategy | Action Required |
|---|---|---|
| **Add Optional Field** | Transparent Upcaster | No action if consumers can do without it. Otherwise the upcaster adds a default when the event is read. |
| **Rename Field** | Aliased Upcaster | Upcaster copies the old field's value to the new name. |
| **Remove Field** | Deprecation Soft Delete | Stop writing it. Old events keep it, and reducers ignore it. |
| **Breaking Structural Change** | New Event Type (`v2`) | Emit new event type (`WorkflowExecutionStartedV2`); retain handler for `v1`. |
