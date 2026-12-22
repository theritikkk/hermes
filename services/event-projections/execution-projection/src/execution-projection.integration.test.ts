/**
 * Runs the real handler against DynamoDB Local. A mocked client accepts any
 * update expression, including ones DynamoDB rejects.
 *
 *   docker run -p 8000:8000 amazon/dynamodb-local
 *   DYNAMODB_TEST_ENDPOINT=http://127.0.0.1:8000 npm test
 */
import { before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventTypes } from '@hermes/domain';

const endpoint = process.env.DYNAMODB_TEST_ENDPOINT;
const MODELS = ['EXECUTION', 'WORKFLOW', 'ASSET', 'TENANT', 'METRICS', 'AUDIT'];
const table = (model: string) => `it-${model.toLowerCase()}`;

const envelope = (sequence: number, eventType: string, payload: Record<string, unknown>) => ({
  eventId: `e${sequence}`,
  eventType,
  aggregateId: 'x1',
  tenantId: 't',
  correlationId: 'x1',
  occurredAt: `2026-12-23T10:00:0${sequence}.000Z`,
  sequence,
  payload,
});
const started = envelope(1, EventTypes.WorkflowExecutionStarted, {
  workflowName: 'wf', workflowVersion: 1, assetId: 'a1', s3Key: 'k',
});
const validated = envelope(2, EventTypes.StepCompleted, { stepName: 'validate', output: { ok: true } });
const classified = envelope(3, EventTypes.StepCompleted, { stepName: 'classify', output: { label: 'invoice' } });
const completed = envelope(4, EventTypes.WorkflowExecutionCompleted, { workflowName: 'wf' });
const cancelled = envelope(5, EventTypes.ExecutionCancelled, { workflowName: 'wf', reason: 'r', cancelledBy: 'u' });

describe('execution-projection on DynamoDB Local', { skip: endpoint ? false : 'DYNAMODB_TEST_ENDPOINT not set' }, () => {
  let client: DynamoDBClient;
  let handler: (event: any) => Promise<void>;

  const deliver = async (...events: ReturnType<typeof envelope>[]) => {
    for (const detail of events) await handler({ detail });
  };
  const read = async (model: string, PK: string, SK: string): Promise<any> =>
    (await DynamoDBDocumentClient.from(client).send(new GetCommand({ TableName: table(model), Key: { PK, SK } }))).Item;
  const execution = () => read('EXECUTION', 'TENANT#t', 'EXEC#x1');

  before(async () => {
    process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
    process.env.AWS_REGION = 'us-east-1';
    process.env.AWS_ACCESS_KEY_ID = 'local';
    process.env.AWS_SECRET_ACCESS_KEY = 'local';
    delete process.env.AWS_SESSION_TOKEN;
    client = new DynamoDBClient({});
    ({ handler } = await import('./handler'));
  });

  beforeEach(async () => {
    for (const model of MODELS) {
      process.env[`${model}_READ_MODEL_TABLE`] = table(model);
      await client.send(new DeleteTableCommand({ TableName: table(model) })).catch(() => undefined);
      await client.send(new CreateTableCommand({
        TableName: table(model),
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
        AttributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
        ],
      }));
    }
  });

  test('a run delivered in order ends completed, with its steps', async () => {
    await deliver(started, validated, classified, completed);
    const row = await execution();
    assert.equal(row.status, 'COMPLETED');
    assert.deepEqual(Object.keys(row.steps).sort(), ['classify', 'validate']);
    assert.equal((await read('WORKFLOW', 'TENANT#t', 'WF#wf#EXEC#x1')).status, 'COMPLETED');
  });

  test('any delivery order gives the same row', async () => {
    await deliver(started, validated, classified, completed);
    const expected = await execution();
    const orders = [
      [completed, classified, validated, started],
      [classified, completed, started, validated],
      [validated, started, completed, classified],
    ];
    for (const order of orders) {
      await client.send(new DeleteTableCommand({ TableName: table('EXECUTION') }));
      await client.send(new CreateTableCommand({
        TableName: table('EXECUTION'),
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
        AttributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
        ],
      }));
      await deliver(...order);
      assert.deepEqual(await execution(), expected);
    }
  });

  test('a late event does not overwrite a newer status', async () => {
    await deliver(started, cancelled, completed);
    assert.equal((await execution()).status, 'CANCELLED');
  });

  test('a redelivered event is counted once', async () => {
    await deliver(started, completed, completed, completed);
    assert.equal((await read('TENANT', 'TENANT#t', 'PROFILE')).totalEventsProcessed, 2);
    assert.equal((await read('METRICS', 'TENANT#t#METRICS', 'DATE#2026-12-23')).completedExecutions, 1);
  });
});
