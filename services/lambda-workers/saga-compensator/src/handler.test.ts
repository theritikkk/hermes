import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoEventStore } from '@hermes/event-store';
import { applyWorkflowEvent, initialWorkflowExecution } from '@hermes/domain';
import { handler } from './handler';

const event = (eventType: string, payload: Record<string, unknown>) => ({ eventType, payload });
const started = event('WorkflowExecutionStarted', {
  workflowName: 'document-pipeline-v1', workflowVersion: 1, assetId: 'a', s3Key: 'k',
});
const completed = (stepName: string) => event('StepCompleted', { stepName, output: {} });

describe('saga-compensator', () => {
  let appended: any[];
  let s3: any;

  /** An execution with these events already stored. */
  const stored = (...events: any[]) => {
    mock.method(DynamoEventStore.prototype, 'loadAggregate', async () =>
      events
        .map((e, i) => ({ ...e, sequence: i + 1, tenantId: 't1', aggregateId: 'e1' }))
        .reduce(applyWorkflowEvent, initialWorkflowExecution('e1', 't1')),
    );
  };

  beforeEach(() => {
    process.env.EVENT_STORE_TABLE = 'events';
    process.env.ARTIFACT_BUCKET = 'artifacts';
    mock.method(console, 'log', () => {});
    appended = [];
    mock.method(DynamoEventStore.prototype, 'appendAll', async (inputs: any[]) => {
      appended.push(...inputs);
      return inputs;
    });
    let files = [{ Key: 'artifacts/t1/e1/ocr/text.txt' }];
    s3 = mock.method(S3Client.prototype, 'send', async (command: any) => {
      if (command.constructor.name === 'ListObjectsV2Command') return { Contents: files };
      files = [];
      return {};
    });
  });
  afterEach(() => mock.restoreAll());

  const fromStepFunctions = { executionId: 'e1', tenantId: 't1', reason: 'gave up' };
  const triggered = (stepName: string) =>
    ({ detail: { tenantId: 't1', correlationId: 'e1', payload: { executionId: 'e1', stepName } } }) as any;

  test('called by Step Functions: fails the execution and triggers the rollback', async () => {
    stored(started, completed('validate'), completed('ocr'), event('StepFailed', { stepName: 'classify', error: 'x' }));
    assert.deepEqual(await handler(fromStepFunctions), { executionId: 'e1', compensationTriggered: true });
    assert.deepEqual(appended.map((e) => e.eventType), ['WorkflowExecutionFailed', 'CompensationTriggered']);
    assert.equal(s3.mock.callCount(), 0);
  });

  test('called by EventBridge: deletes only the files of that step', async () => {
    stored(started, completed('ocr'), event('WorkflowExecutionFailed', { reason: 'x' }), event('CompensationTriggered', { stepName: 'ocr' }));
    assert.deepEqual(await handler(triggered('ocr')), { compensated: true });

    const [list, remove] = s3.mock.calls.map((c: any) => c.arguments[0].input);
    assert.deepEqual(list, { Bucket: 'artifacts', Prefix: 'artifacts/t1/e1/ocr/' });
    assert.deepEqual(remove.Delete.Objects, [{ Key: 'artifacts/t1/e1/ocr/text.txt' }]);
    assert.deepEqual(appended.map((e) => e.eventType), ['CompensationCompleted']);
  });

  test('files that cannot be deleted: throws and records nothing', async () => {
    stored(started, completed('ocr'), event('WorkflowExecutionFailed', { reason: 'x' }), event('CompensationTriggered', { stepName: 'ocr' }));
    mock.method(S3Client.prototype, 'send', async (command: any) =>
      command.constructor.name === 'ListObjectsV2Command' ? { Contents: [{ Key: 'k' }] } : { Errors: [{ Key: 'k' }] },
    );
    await assert.rejects(handler(triggered('ocr')), /Could not delete/);
    assert.deepEqual(appended, []);
  });

  test('input without an execution is an error', async () => {
    await assert.rejects(handler({ executionId: '', tenantId: 't1' }), /required/);
  });
});
