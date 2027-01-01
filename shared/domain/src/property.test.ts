import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  aggregatePk,
  applyWorkflowEvent,
  enforceTenantIsolation,
  eventSk,
  EventEnvelope,
  EventTypes,
  extractAuthContext,
  idempotencyKey,
  initialWorkflowExecution,
  TenantIsolationError,
} from './index';

const stepName = fc.constantFrom('validate', 'ocr', 'classify', 'extract');

/** A run of step results, in the order in which they were stored. */
const stepEvents = fc
  .array(
    fc.oneof(
      stepName.map((step) => ({
        eventType: EventTypes.StepCompleted,
        payload: { stepName: step, output: { from: step } },
      })),
      stepName.map((step) => ({
        eventType: EventTypes.StepFailed,
        payload: { stepName: step, error: 'timeout' },
      })),
    ),
    { maxLength: 40 },
  )
  .map((steps) =>
    [{ eventType: EventTypes.WorkflowExecutionStarted, payload: { assetId: 'a' } }, ...steps].map(
      (event, i) =>
        ({
          ...event,
          eventId: `evt-${i}`,
          eventVersion: 1,
          aggregateType: 'WorkflowExecution',
          aggregateId: 'e-1',
          tenantId: 'tenant-1',
          correlationId: 'e-1',
          occurredAt: '2026-08-12T00:00:00Z',
          sequence: i + 1,
        }) as EventEnvelope,
    ),
  );

const fold = (events: EventEnvelope[]) =>
  events.reduce(applyWorkflowEvent, initialWorkflowExecution('e-1', 'tenant-1'));

describe('execution reducer, for any stream of step results', () => {
  test('the version is the last sequence and folding again gives the same state', () => {
    fc.assert(
      fc.property(stepEvents, (events) => {
        const state = fold(events);
        assert.equal(state.version, events.length);
        assert.equal(state.status, 'RUNNING');
        assert.deepEqual(fold(events), state);
      }),
    );
  });

  test('each step shows its last result, and compensation order is first completion', () => {
    fc.assert(
      fc.property(stepEvents, (events) => {
        const state = fold(events);
        const results = events.slice(1);
        for (const [step, { status }] of Object.entries(state.steps)) {
          const last = results.filter((e) => e.payload.stepName === step).at(-1)!;
          assert.equal(status, last.eventType === EventTypes.StepCompleted ? 'completed' : 'failed');
        }
        const completed = results.filter((e) => e.eventType === EventTypes.StepCompleted);
        assert.deepEqual(state.completedStepOrder, [
          ...new Set(completed.map((e) => e.payload.stepName)),
        ]);
      }),
    );
  });

  test('the reducer never changes the state it was given', () => {
    fc.assert(
      fc.property(stepEvents, (events) => {
        const before = fold(events);
        const copy = structuredClone(before);
        applyWorkflowEvent(before, { ...events.at(-1)!, sequence: events.length + 1 });
        assert.deepEqual(before, copy);
      }),
    );
  });
});

describe('keys', () => {
  test('sort keys sort like their sequence numbers', () => {
    const sequence = fc.integer({ min: 1, max: 9_999_999_999 });
    fc.assert(
      fc.property(sequence, sequence, fc.uuid(), fc.uuid(), (a, b, idA, idB) => {
        fc.pre(a !== b);
        // DynamoDB compares sort keys byte by byte, as < does for ASCII.
        assert.equal(eventSk(a, idA) < eventSk(b, idB), a < b);
      }),
    );
  });

  test('different steps and aggregates never share a key', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), stepName, stepName, (a, b, stepA, stepB) => {
        const same = a === b && stepA === stepB;
        assert.equal(idempotencyKey(a, stepA) === idempotencyKey(b, stepB), same);
        assert.notEqual(aggregatePk('WorkflowExecution', a), aggregatePk('Asset', a));
      }),
    );
  });
});

describe('tenant isolation, for any two tenants', () => {
  const tenant = fc.stringMatching(/^[a-z0-9-]{2,40}$/);
  const signedIn = (tenantId: string, groups: string) =>
    extractAuthContext({
      requestContext: {
        authorizer: { jwt: { claims: { 'custom:tenantId': tenantId, sub: 'u', 'cognito:groups': groups } } },
      },
    });

  test('only an Admin reaches another tenant', () => {
    fc.assert(
      fc.property(tenant, tenant, fc.constantFrom('[User]', '[User Service]'), (own, other, groups) => {
        fc.pre(own !== other);
        assert.equal(enforceTenantIsolation(signedIn(own, groups)), own);
        assert.throws(() => enforceTenantIsolation(signedIn(own, groups), other), TenantIsolationError);
        assert.equal(enforceTenantIsolation(signedIn(own, '[Admin]'), other), other);
      }),
    );
  });
});
