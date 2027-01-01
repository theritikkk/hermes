import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  applyWorkflowEvent,
  EventEnvelope,
  EventTypes,
  initialWorkflowExecution,
} from '@hermes/domain';
import { currentEventVersion, loadSnapshotAndReplay, replayAggregate, upcastEvent } from './index';

const envelope = (sequence: number, eventType: string, payload: Record<string, unknown>) =>
  ({
    eventId: `evt-${sequence}`,
    eventType,
    eventVersion: 1,
    aggregateType: 'WorkflowExecution',
    aggregateId: 'e-1',
    tenantId: 'tenant-1',
    correlationId: 'e-1',
    occurredAt: '2026-08-12T00:00:00Z',
    sequence,
    payload,
  }) as EventEnvelope;

const stream = fc
  .array(fc.tuple(fc.constantFrom('validate', 'ocr', 'classify', 'extract'), fc.boolean()), {
    maxLength: 60,
  })
  .map((steps) => [
    envelope(1, EventTypes.WorkflowExecutionStarted, { assetId: 'a', s3Key: 'k' }),
    ...steps.map(([stepName, ok], i) =>
      ok
        ? envelope(i + 2, EventTypes.StepCompleted, { stepName, output: { run: i } })
        : envelope(i + 2, EventTypes.StepFailed, { stepName, error: 'timeout' }),
    ),
  ]);

const initial = initialWorkflowExecution('e-1', 'tenant-1');

describe('replay, for any event stream', () => {
  test('a snapshot at any point plus the events after it equals the full replay', () => {
    fc.assert(
      fc.property(stream, fc.nat(), (events, at) => {
        const sequence = 1 + (at % events.length);
        const state = replayAggregate(events.slice(0, sequence), initial, applyWorkflowEvent);
        const snapshot = { aggregateId: 'e-1', sequence, state, createdAt: '' };

        const { finalState, eventsFolded } = loadSnapshotAndReplay(
          snapshot,
          events,
          initial,
          applyWorkflowEvent,
        );

        assert.deepEqual(finalState, replayAggregate(events, initial, applyWorkflowEvent));
        assert.equal(eventsFolded, events.length - sequence);
      }),
    );
  });

  test('no events leave the initial state', () => {
    assert.deepEqual(replayAggregate([], initial, applyWorkflowEvent), initial);
  });
});

describe('upcasting, from any stored version and payload', () => {
  const stored = fc.record({
    eventVersion: fc.integer({ min: 1, max: currentEventVersion(EventTypes.WorkflowExecutionStarted) }),
    correlationId: fc.uuid(),
    payload: fc.record(
      { assetId: fc.uuid(), priority: fc.constantFrom('NORMAL', 'HIGH', 'CRITICAL') },
      { requiredKeys: ['assetId'], noNullPrototype: true },
    ),
  });

  test('reaches the current version, keeps every stored field, and is stable', () => {
    fc.assert(
      fc.property(stored, (fields) => {
        const event = { ...envelope(1, EventTypes.WorkflowExecutionStarted, {}), ...fields };
        const upcast = upcastEvent(event);
        assert.equal(upcast.eventVersion, currentEventVersion(event.eventType));
        assert.deepEqual({ ...upcast.payload, ...event.payload }, upcast.payload);
        assert.deepEqual(upcastEvent(upcast), upcast);
      }),
    );
  });
});
