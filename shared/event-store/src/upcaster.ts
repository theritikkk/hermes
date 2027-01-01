import { EventEnvelope, EventTypes } from '@hermes/domain';

/**
 * Event upcasting (docs/SCHEMA_VERSIONING.md).
 *
 * Stored events are never rewritten. When one is read, it passes through the
 * chain below until it reaches the newest version, so reducers and projections
 * only ever see the current payload shape. Each entry turns version N into N+1.
 * The shapes are the JSON Schemas in shared/event-schemas.
 */
type Upcast = (event: EventEnvelope) => Record<string, unknown>;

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

/** Version to stamp on new events of a type: one past its last upcaster. */
export function currentEventVersion(eventType: string): number {
  const steps = Object.keys(UPCASTERS[eventType] ?? {}).map(Number);
  return steps.length === 0 ? 1 : Math.max(...steps) + 1;
}

export function correlationGroupId(correlationId: string | undefined): string {
  return (correlationId ?? '').split('-')[0];
}

export function upcastEvent(event: EventEnvelope): EventEnvelope {
  const chain = UPCASTERS[event.eventType];
  if (!chain) return event;

  let current = event;
  let version = event.eventVersion ?? 1;
  while (chain[version]) {
    current = { ...current, eventVersion: version + 1, payload: chain[version](current) };
    version += 1;
  }
  return current;
}
