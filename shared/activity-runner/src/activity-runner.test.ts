import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoEventStore } from '@hermes/event-store';
import { applyWorkflowEvent, initialWorkflowExecution } from '@hermes/domain';
import { NonRetryableError, runActivity } from './index';

const input = { executionId: 'e1', tenantId: 't1', stepName: 'ocr', s3Key: 'k' };

describe('runActivity', () => {
  let events: any[];

  beforeEach(() => {
    process.env.EVENT_STORE_TABLE = 'events';
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
    events = [];
    mock.method(DynamoEventStore.prototype, 'loadAggregate', async () =>
      events.reduce(applyWorkflowEvent, initialWorkflowExecution('e1', 't1')),
    );
    mock.method(DynamoEventStore.prototype, 'appendAll', async (inputs: any[]) => {
      const added = inputs.map((e) => ({ ...e, sequence: e.expectedVersion + 1 }));
      events.push(...added);
      return added;
    });
  });
  afterEach(() => mock.restoreAll());

  const types = () => events.map((e) => e.eventType);

  test('records the output, and a second call returns it without running the step', async () => {
    let runs = 0;
    const step = async () => ({ run: ++runs });
    assert.deepEqual(await runActivity('ocr', input, step), { run: 1 });
    assert.deepEqual(await runActivity('ocr', input, step), { run: 1 });
    assert.equal(runs, 1);
    assert.deepEqual(types(), ['StepCompleted']);
  });

  test('an ordinary error leaves the execution running, so the step can be retried', async () => {
    const step = async () => { throw new Error('timeout'); };
    await assert.rejects(runActivity('ocr', input, step), /timeout/);
    assert.deepEqual(types(), ['StepFailed']);
    assert.equal(events[0].payload.retryable, true);

    await runActivity('ocr', input, async () => ({}));
    assert.deepEqual(types(), ['StepFailed', 'StepCompleted']);
  });

  test('a NonRetryableError fails the execution at once', async () => {
    const step = async () => { throw new NonRetryableError('damaged file'); };
    // Step Functions matches on the error's name.
    await assert.rejects(runActivity('ocr', input, step), { name: 'NonRetryableError' });
    assert.deepEqual(types(), ['StepFailed', 'WorkflowExecutionFailed']);
  });

  test('when the result cannot be stored, the step is not recorded as failed', async () => {
    const append = mock.method(DynamoEventStore.prototype, 'appendAll', async () => {
      throw new Error('store down');
    });
    await assert.rejects(runActivity('ocr', input, async () => ({})), /store down/);
    assert.equal(append.mock.callCount(), 1);
  });
});
