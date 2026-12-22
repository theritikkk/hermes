import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { handler } from './handler';
import { EventTypes } from '@hermes/domain';

describe('execution-projection handler', () => {
  let sendMock: any;
  let consoleLogMock: any;

  beforeEach(() => {
    process.env.EXECUTION_READ_MODEL_TABLE = 'ExecTable';
    process.env.WORKFLOW_READ_MODEL_TABLE = 'WfTable';
    process.env.ASSET_READ_MODEL_TABLE = 'AssetTable';
    process.env.TENANT_READ_MODEL_TABLE = 'TenantTable';
    process.env.METRICS_READ_MODEL_TABLE = 'MetricsTable';
    process.env.AUDIT_READ_MODEL_TABLE = 'AuditTable';

    sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send');
    sendMock.mock.mockImplementation(() => Promise.resolve({}));

    consoleLogMock = mock.method(console, 'log');
    consoleLogMock.mock.mockImplementation(() => {});
  });

  afterEach(() => {
    mock.restoreAll();
    delete process.env.EXECUTION_READ_MODEL_TABLE;
    delete process.env.WORKFLOW_READ_MODEL_TABLE;
    delete process.env.ASSET_READ_MODEL_TABLE;
    delete process.env.TENANT_READ_MODEL_TABLE;
    delete process.env.METRICS_READ_MODEL_TABLE;
    delete process.env.AUDIT_READ_MODEL_TABLE;
  });

  const createEvent = (eventType: string, payload: any = {}) => ({
    version: '0',
    id: 'msg-123',
    'detail-type': 'IntegrationEvent',
    source: 'hermes',
    account: '123',
    time: '2023-01-01T00:00:00Z',
    region: 'us-east-1',
    resources: [],
    detail: {
      eventId: 'evt-123',
      eventType,
      aggregateId: 'agg-123',
      tenantId: 't-1',
      correlationId: 'c-1',
      occurredAt: '2023-01-01T00:00:00.000Z',
      sequence: 7,
      payload,
    },
  });

  const inputs = () => sendMock.mock.calls.map((call: any) => call.arguments[0].input);

  test('audit record and counters are written in one transaction', async () => {
    await handler(createEvent(EventTypes.WorkflowExecutionCompleted, { workflowName: 'wf1' }) as any);

    const items = inputs()[0].TransactItems;
    assert.equal(items[0].Put.TableName, 'AuditTable');
    assert.equal(items[0].Put.Item.SK, 'AUDIT#2023-01-01T00:00:00.000Z#evt-123');
    assert.equal(items[0].Put.ConditionExpression, 'attribute_not_exists(PK)');
    assert.equal(items[1].Update.TableName, 'TenantTable');
    assert.equal(items[2].Update.TableName, 'MetricsTable');
  });

  test('unknown event types are recorded and otherwise ignored', async () => {
    await handler(createEvent('RandomEvent') as any);
    assert.equal(sendMock.mock.callCount(), 1);
  });

  test('every projection write is guarded by the event sequence', async () => {
    await handler(createEvent(EventTypes.WorkflowExecutionCompleted, { workflowName: 'wf1' }) as any);

    for (const input of inputs().slice(1)) {
      assert.equal(input.ConditionExpression, 'attribute_not_exists(#guard) OR #guard < :seq');
      assert.equal(input.ExpressionAttributeValues[':seq'], 7);
    }
  });

  test('a stale event is skipped with a warning', async () => {
    sendMock.mock.mockImplementation((command: any) =>
      command.input.TransactItems
        ? Promise.resolve({})
        : Promise.reject(new ConditionalCheckFailedException({ message: 'stale', $metadata: {} })));

    await handler(createEvent(EventTypes.ExecutionTimedOut) as any);

    const logged = JSON.parse(consoleLogMock.mock.calls.at(-1).arguments[0]);
    assert.equal(logged.level, 'WARN');
  });

  test('an event without a sequence is refused', async () => {
    const event = createEvent(EventTypes.StepCompleted, { stepName: 's' }) as any;
    delete event.detail.sequence;
    await assert.rejects(handler(event), /has no sequence/);
    assert.equal(sendMock.mock.callCount(), 0);
  });

  test('other errors are thrown so the event is retried', async () => {
    sendMock.mock.mockImplementationOnce(() => Promise.reject(new Error('Unknown Error')));
    await assert.rejects(handler(createEvent(EventTypes.AssetRegistered) as any), /Unknown Error/);
  });
});
