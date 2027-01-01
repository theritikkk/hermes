import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  createTestTable,
  dropTestTable,
  dynamoDbLocalAvailable,
} from '@hermes/event-store/dist/dynamodb-local';
import { EventEnvelope, EventTypes } from '@hermes/domain';
import { handler } from './handler';

const TENANT = 't-1';
const TABLES = ['EXECUTION', 'WORKFLOW', 'ASSET', 'TENANT', 'METRICS', 'AUDIT'];

describe('execution-projection against DynamoDB', { skip: !dynamoDbLocalAvailable }, () => {
  let doc: DynamoDBDocumentClient;

  before(async () => {
    mock.method(console, 'log', () => {});
    for (const t of TABLES) {
      process.env[`${t}_READ_MODEL_TABLE`] = await createTestTable(t.toLowerCase());
    }
    doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  });
  after(async () => {
    mock.restoreAll();
    for (const t of TABLES) await dropTestTable(process.env[`${t}_READ_MODEL_TABLE`]!);
  });

  const event = (
    id: string,
    sequence: number,
    eventType: string,
    payload: Record<string, unknown> = {},
  ): EventEnvelope => ({
    eventId: `${id}-${sequence}`,
    eventType,
    eventVersion: 1,
    aggregateType: 'WorkflowExecution',
    aggregateId: id,
    tenantId: TENANT,
    correlationId: id,
    occurredAt: `2026-01-01T00:00:${String(sequence).padStart(2, '0')}.000Z`,
    sequence,
    payload: { executionId: id, ...payload },
  });
  const deliver = async (...events: EventEnvelope[]) => {
    for (const detail of events) await handler({ detail } as any, {} as any, () => {});
  };
  const get = async (table: string, PK: string, SK: string) =>
    (await doc.send(
      new GetCommand({ TableName: process.env[`${table}_READ_MODEL_TABLE`], Key: { PK, SK } }),
    )).Item;
  const execution = async (id: string) => (await get('EXECUTION', `TENANT#${TENANT}`, `EXEC#${id}`))!;
  const completedCount = async () =>
    (await get('METRICS', `TENANT#${TENANT}#METRICS`, 'DATE#2026-01-01'))?.completedExecutions ?? 0;
  const activityCount = async () =>
    (await get('TENANT', `TENANT#${TENANT}`, 'PROFILE'))?.totalEventsProcessed ?? 0;

  const lifecycle = (id: string) => [
    event(id, 1, EventTypes.WorkflowExecutionStarted, {
      workflowName: 'wf', workflowVersion: 1, assetId: 'a-1', s3Key: 'k.pdf',
    }),
    event(id, 2, EventTypes.StepCompleted, { stepName: 'validate', output: { valid: true } }),
    event(id, 3, EventTypes.StepFailed, { stepName: 'ocr', error: 'timeout' }),
    event(id, 4, EventTypes.StepCompleted, { stepName: 'ocr', output: { text: 'hi' } }),
    event(id, 5, EventTypes.StepCompleted, { stepName: 'classify', output: { label: 'x' } }),
    event(id, 6, EventTypes.WorkflowExecutionCompleted, { workflowName: 'wf', output: { label: 'x' } }),
  ];

  test('in order: reaches COMPLETED with every step', async () => {
    await deliver(...lifecycle('ordered'));
    const item = await execution('ordered');
    assert.equal(item.status, 'COMPLETED');
    assert.deepEqual(item.output, { label: 'x' });
    assert.equal(item.priority, 'NORMAL'); // the v1 event was upcast
    assert.deepEqual(
      Object.fromEntries(Object.entries<any>(item.steps).map(([k, v]) => [k, v.status])),
      { validate: 'completed', ocr: 'completed', classify: 'completed' },
    );
    const summary = (await get('WORKFLOW', `TENANT#${TENANT}`, 'WF#wf#EXEC#ordered'))!;
    assert.equal(summary.status, 'COMPLETED');
    assert.equal(summary.startedAt, item.startedAt);
  });

  test('every other order of the same events gives the same result', async () => {
    // These fields name the execution or the last delivery, so they differ by design.
    const comparable = async (id: string) => {
      const { SK, lastEventId, updatedAt, correlationGroupId, ...item } = await execution(id);
      assert.equal(correlationGroupId, id);
      return item;
    };
    await deliver(...lifecycle('reference'));
    const expected = await comparable('reference');

    const orders: Record<string, number[]> = {
      reversed: [5, 4, 3, 2, 1, 0],
      startLast: [1, 2, 3, 4, 5, 0],
      finishFirst: [5, 0, 1, 2, 3, 4],
      staleFailure: [0, 1, 3, 2, 4, 5],
    };
    for (const [id, order] of Object.entries(orders)) {
      const events = lifecycle(id);
      await deliver(...order.map((i) => events[i]));
      assert.deepEqual(await comparable(id), expected, id);
      const summary = await get('WORKFLOW', `TENANT#${TENANT}`, `WF#wf#EXEC#${id}`);
      assert.equal(summary!.status, 'COMPLETED', id);
    }
  });

  test('delivering everything twice changes nothing and counts nothing twice', async () => {
    await deliver(...lifecycle('twice'));
    const [item, completed, activity] = [
      await execution('twice'), await completedCount(), await activityCount(),
    ];
    await deliver(...lifecycle('twice'));
    assert.deepEqual(await execution('twice'), item);
    assert.equal(await completedCount(), completed);
    assert.equal(await activityCount(), activity);
  });

  test('finishes the work when the first delivery died after the audit row', async () => {
    const events = lifecycle('interrupted');
    await deliver(...events.slice(0, 5));
    const last = events[5];
    const table = process.env.EXECUTION_READ_MODEL_TABLE;
    process.env.EXECUTION_READ_MODEL_TABLE = 'missing-table';
    await assert.rejects(deliver(last));
    process.env.EXECUTION_READ_MODEL_TABLE = table;

    await deliver(last);
    assert.equal((await execution('interrupted')).status, 'COMPLETED');
  });

  test('shows a failure and the progress of its rollback', async () => {
    const id = 'rolled-back';
    await deliver(
      lifecycle(id)[0],
      event(id, 2, EventTypes.WorkflowExecutionFailed, { workflowName: 'wf', reason: 'bad', failedStep: 'ocr' }),
      event(id, 3, EventTypes.CompensationTriggered, { stepName: 'validate' }),
    );
    assert.equal((await execution(id)).compensationStatus, 'COMPENSATING');
    await deliver(event(id, 4, EventTypes.CompensationCompleted, { stepName: 'validate', remaining: 0 }));
    const item = await execution(id);
    assert.equal(item.compensationStatus, 'COMPENSATED');
    assert.equal(item.status, 'FAILED');
    assert.equal(item.failedStep, 'ocr');
    assert.equal(item.failureReason, 'bad');
  });

  test('every other event type is accepted by DynamoDB', async () => {
    const id = 'others';
    await deliver(
      lifecycle(id)[0],
      event(id, 2, EventTypes.RetryScheduled, { stepName: 'ocr', attemptNumber: 2, nextAttemptAt: 'x', error: 'e' }),
      event(id, 3, EventTypes.SnapshotCreated, { sequence: 3 }),
      event(id, 4, EventTypes.WebhookDelivered, { httpStatus: 200 }),
      event(id, 5, EventTypes.NotificationSent, { channel: 'EMAIL' }),
      event(id, 6, EventTypes.ExecutionTimedOut, {}),
      event(id, 7, EventTypes.ExecutionRetried, {}),
      event(id, 8, EventTypes.ExecutionCancelled, { reason: 'user', cancelledBy: 'me' }),
      event(id, 9, 'SomethingNew', {}),
      event(id, 10, EventTypes.AssetRegistered, { assetId: 'a-9', s3Key: 'k', workflowName: 'wf' }),
    );
    const item = await execution(id);
    assert.equal(item.status, 'CANCELLED');
    assert.equal(item.retryCount, 1);
    assert.equal(item.steps.ocr.status, 'retry_scheduled');
    assert.equal(item.webhookStatus, 200);
    assert.equal((await get('ASSET', `TENANT#${TENANT}`, 'ASSET#a-9'))!.status, 'REGISTERED');

    const audit = await doc.send(
      new QueryCommand({
        TableName: process.env.AUDIT_READ_MODEL_TABLE,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: 'correlationId = :id',
        ExpressionAttributeValues: { ':pk': `TENANT#${TENANT}`, ':id': id },
      }),
    );
    assert.equal(audit.Count, 10);
  });
});
