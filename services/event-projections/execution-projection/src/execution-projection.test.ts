import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from './handler';
import { EventTypes } from '@hermes/domain';

/**
 * Error handling only. What the projection writes is checked against a real
 * DynamoDB engine in execution-projection.integration.test.ts.
 */
const TABLES = ['EXECUTION', 'WORKFLOW', 'ASSET', 'TENANT', 'METRICS', 'AUDIT'];

const event = {
  detail: {
    eventId: 'evt-1',
    eventType: EventTypes.WorkflowExecutionCompleted,
    eventVersion: 1,
    aggregateId: 'e-1',
    tenantId: 't-1',
    correlationId: 'e-1',
    occurredAt: '2026-01-01T00:00:00.000Z',
    sequence: 5,
    payload: { workflowName: 'wf' },
  },
} as any;

const cancelled = (...codes: string[]) =>
  Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

describe('execution-projection error handling', () => {
  let send: any;

  beforeEach(() => {
    for (const t of TABLES) process.env[`${t}_READ_MODEL_TABLE`] = `${t}-table`;
    mock.method(console, 'log', () => {});
    send = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
  });
  afterEach(() => {
    mock.restoreAll();
    for (const t of TABLES) delete process.env[`${t}_READ_MODEL_TABLE`];
  });

  test('a write rejected as old or repeated is not an error', async () => {
    send.mock.mockImplementation(async () => {
      throw cancelled('ConditionalCheckFailed', 'None');
    });
    await handler(event, {} as any);
    // The audit row and the status update are both tried.
    assert.equal(send.mock.callCount(), 2);
  });

  test('a write that met another one is repeated at once', async () => {
    let calls = 0;
    send.mock.mockImplementation(async () => {
      if (++calls === 1) throw cancelled('None', 'TransactionConflict');
      return {};
    });
    await handler(event, {} as any);
    // The audit row twice, then the status update.
    assert.equal(calls, 3);
  });

  for (const code of ['TransactionConflict', 'ThrottlingError']) {
    test(`${code} is thrown, so that the event is delivered again`, async () => {
      mock.method(Math, 'random', () => 0); // no waiting between the attempts
      send.mock.mockImplementation(async () => {
        throw cancelled('None', code);
      });
      await assert.rejects(handler(event, {} as any), /cancelled/);
    });
  }

  test('a counter that stays busy does not hold back the document', async () => {
    mock.method(Math, 'random', () => 0); // no waiting between the attempts
    const written: string[] = [];
    send.mock.mockImplementation(async (command: any) => {
      const items = command.input.TransactItems ?? [command.input];
      const tables = items.map((item: any) => (item.Put ?? item.Update ?? item).TableName);
      if (tables.includes('TENANT-table')) throw cancelled('None', 'TransactionConflict');
      written.push(...tables);
      return {};
    });
    // The document is up to date at once, and the event is delivered again for the counter.
    await assert.rejects(handler(event, {} as any), /cancelled/);
    assert.ok(written.includes('EXECUTION-table'));
  });

  test('any other error is thrown', async () => {
    send.mock.mockImplementation(async () => {
      throw new Error('no access');
    });
    await assert.rejects(handler(event, {} as any), /no access/);
  });
});
