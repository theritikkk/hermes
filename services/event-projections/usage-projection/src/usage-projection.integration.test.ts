import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  createTestTable,
  dropTestTable,
  dynamoDbLocalAvailable,
} from '@hermes/event-store/dist/dynamodb-local';
import { EventTypes } from '@hermes/domain';
import { handler } from './handler';

describe('usage-projection against DynamoDB', { skip: !dynamoDbLocalAvailable }, () => {
  before(async () => {
    mock.method(console, 'log', () => {});
    process.env.EXECUTION_READ_MODEL_TABLE = await createTestTable('usage');
  });
  after(async () => {
    mock.restoreAll();
    await dropTestTable(process.env.EXECUTION_READ_MODEL_TABLE!);
  });

  test('counts each event once, however often it is delivered', async () => {
    const event = (eventId: string) =>
      ({
        detail: {
          eventId,
          eventType: EventTypes.WorkflowExecutionStarted,
          tenantId: 't-1',
          correlationId: 'c-1',
          occurredAt: '2026-01-15T12:00:00Z',
          payload: {},
        },
      }) as any;

    for (const id of ['a', 'b', 'a', 'a', 'b']) await handler(event(id));

    const { Item } = await DynamoDBDocumentClient.from(new DynamoDBClient({})).send(
      new GetCommand({
        TableName: process.env.EXECUTION_READ_MODEL_TABLE,
        Key: { PK: 'USAGE#t-1', SK: 'MONTH#2026-01' },
      }),
    );
    assert.equal(Item!.executionsStarted, 2);
  });
});
