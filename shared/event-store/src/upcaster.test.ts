import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEnvelope, EventTypes } from '@hermes/domain';
import { currentEventVersion, upcastEvent } from './upcaster';

const v1: EventEnvelope = {
  eventId: 'evt-1',
  eventType: EventTypes.WorkflowExecutionStarted,
  eventVersion: 1,
  aggregateType: 'WorkflowExecution',
  aggregateId: 'exec-1',
  tenantId: 'tenant-1',
  correlationId: '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90',
  occurredAt: '2026-08-11T10:00:00.000Z',
  sequence: 1,
  payload: {
    executionId: 'exec-1',
    workflowName: 'document-pipeline',
    workflowVersion: 1,
    assetId: 'asset-1',
    s3Key: 'a.pdf',
  },
};

describe('upcastEvent', () => {
  test('takes a v1 event through v2 to v3', () => {
    const event = upcastEvent(v1);
    assert.equal(event.eventVersion, 3);
    assert.equal(event.payload.priority, 'NORMAL');
    assert.equal(event.payload.correlationGroupId, '3f2a9c1e');
    assert.equal(event.payload.assetId, 'asset-1');
  });

  test('the result has exactly the fields the v3 JSON Schema requires', () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '../../event-schemas/WorkflowExecutionStarted.v3.json'),
        'utf8',
      ),
    );
    assert.deepEqual(
      Object.keys(upcastEvent(v1).payload).sort(),
      [...schema.properties.payload.required].sort(),
    );
  });

  test('keeps a priority that a v2 event already has', () => {
    const v2 = { ...v1, eventVersion: 2, payload: { ...v1.payload, priority: 'HIGH' } };
    assert.equal(upcastEvent(v2).payload.priority, 'HIGH');
  });

  test('does not change the stored event', () => {
    const copy = structuredClone(v1);
    upcastEvent(v1);
    assert.deepEqual(v1, copy);
  });

  test('leaves current events and types without upcasters alone', () => {
    const current = upcastEvent(v1);
    assert.equal(upcastEvent(current), current);
    const step = { ...v1, eventType: EventTypes.StepCompleted };
    assert.equal(upcastEvent(step), step);
  });

  test('new events are written at the version the chain ends on', () => {
    assert.equal(currentEventVersion(EventTypes.WorkflowExecutionStarted), 3);
    assert.equal(currentEventVersion(EventTypes.StepCompleted), 1);
  });
});
