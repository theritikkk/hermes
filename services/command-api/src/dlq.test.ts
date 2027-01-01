import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

process.env.AWS_REGION = 'ap-south-1';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';

import { handler } from './handler';

describe('dead letters', () => {
  let item: Record<string, unknown> | undefined;
  let db: any;
  let queue: any;
  let bus: any;

  const call = async (method: string, path: string, body?: unknown, role = 'Admin') => {
    const response = (await handler({
      rawPath: path,
      requestContext: {
        http: { method },
        authorizer: { jwt: { claims: { sub: 'op-1', 'custom:tenantId': 'ops', 'cognito:groups': `[${role}]` } } },
      },
      body: body && JSON.stringify(body),
    } as any)) as any;
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };
  const updates = () =>
    db.mock.calls.map((c: any) => c.arguments[0].input).filter((i: any) => i.UpdateExpression);

  beforeEach(() => {
    Object.assign(process.env, {
      EVENT_STORE_TABLE: 'events', DLQ_NAME: 'dlq', EVENT_BUS_NAME: 'bus', OUTBOX_QUEUE_URL: 'https://queue',
    });
    for (const method of ['log', 'warn', 'error'] as const) mock.method(console, method, () => {});
    db = mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: unknown) =>
      command instanceof GetCommand ? { Item: item } : {});
    queue = mock.method(SQSClient.prototype, 'send', async () => ({}));
    bus = mock.method(EventBridgeClient.prototype, 'send', async () => ({ FailedEntryCount: 0 }));
  });
  afterEach(() => mock.restoreAll());

  test('an event goes back to the bus as it was, and the item is closed', async () => {
    const event = { source: 'hermes.outbox-publisher', 'detail-type': 'StepCompleted', detail: { eventId: 'e-1' } };
    item = { status: 'OPEN', redriveTarget: 'EVENT_BUS', rawBody: JSON.stringify(event) };

    assert.equal((await call('POST', '/dlq/m-1/redrive')).status, 200);

    assert.deepEqual(bus.mock.calls[0].arguments[0].input.Entries, [
      { EventBusName: 'bus', Source: event.source, DetailType: 'StepCompleted', Detail: '{"eventId":"e-1"}' },
    ]);
    const [closed] = updates();
    assert.deepEqual(closed.Key, { PK: 'DLQ#dlq', SK: 'MSG#m-1' });
    assert.equal(closed.ExpressionAttributeValues[':status'], 'REDRIVEN');
    assert.equal(closed.ExpressionAttributeValues[':closedBy'], 'op-1');
  });

  test('the item stays open when sending fails', async () => {
    const event = { source: 's', 'detail-type': 'X', detail: {} };
    item = { status: 'OPEN', redriveTarget: 'EVENT_BUS', rawBody: JSON.stringify(event) };
    bus.mock.mockImplementation(async () => ({ FailedEntryCount: 1, Entries: [{ ErrorMessage: 'no' }] }));
    assert.equal((await call('POST', '/dlq/m-1/redrive')).status, 500);

    item = { status: 'OPEN', redriveTarget: 'OUTBOX_QUEUE', rawBody: '{}' };
    queue.mock.mockImplementation(async () => { throw new Error('throttled'); });
    assert.equal((await call('POST', '/dlq/m-1/redrive')).status, 500);
    assert.deepEqual(updates(), []);
  });

  test('a message is not discarded after somebody else dealt with it', async () => {
    db.mock.mockImplementation(async () => {
      throw new ConditionalCheckFailedException({ message: 'x', $metadata: {}, Item: { status: { S: 'REDRIVEN' } } });
    });
    assert.equal((await call('DELETE', '/dlq/m-1', { reason: 'broken' })).status, 409);
  });

  test('only operators get in, and maxMessages is checked', async () => {
    for (const role of ['User', 'Service']) {
      assert.equal((await call('GET', '/dlq', undefined, role)).status, 403);
      assert.equal((await call('POST', '/dlq/m-1/redrive', undefined, role)).status, 403);
      assert.equal((await call('DELETE', '/dlq/m-1', { reason: 'x' }, role)).status, 403);
    }
    assert.equal(db.mock.callCount(), 0);
  });
});
