import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  EventTypes,
  SNAPSHOT_SCHEMA_VERSION,
  aggregatePk,
  applyWorkflowEvent,
  initialWorkflowExecution,
} from '@hermes/domain';
import { createTestTable, dropTestTable, dynamoDbLocalAvailable } from './dynamodb-local';
import { AppendEventInput, ConcurrencyError, DynamoEventStore } from './index';

describe('DynamoEventStore against DynamoDB', { skip: !dynamoDbLocalAvailable }, () => {
  let table: string;
  let store: DynamoEventStore;
  let doc: DynamoDBDocumentClient;

  before(async () => {
    table = await createTestTable('event-store');
    store = new DynamoEventStore(table);
    doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  });
  after(() => dropTestTable(table));

  const step = (aggregateId: string, expectedVersion: number): AppendEventInput => ({
    aggregateType: 'WorkflowExecution',
    aggregateId,
    tenantId: 'tenant-1',
    correlationId: aggregateId,
    eventType: EventTypes.StepCompleted,
    eventVersion: 1,
    payload: { executionId: aggregateId, stepName: `step-${expectedVersion}`, output: {} },
    expectedVersion,
  });

  const rows = async (aggregateId: string) => {
    const result = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': aggregatePk('WorkflowExecution', aggregateId) },
      }),
    );
    return result.Items ?? [];
  };

  for (const { name, start } of [
    { name: 'a new stream', start: 0 },
    { name: 'an existing stream', start: 1 },
  ]) {
    test(`100 writers race to append to ${name}: 1 wins, 99 get ConcurrencyError`, async () => {
      const id = `race-${start}`;
      if (start > 0) await store.append(step(id, 0));

      const results = await Promise.allSettled(
        Array.from({ length: 100 }, () => store.append(step(id, start))),
      );

      const lost = results.filter((r) => r.status === 'rejected');
      assert.equal(lost.length, 99);
      for (const { reason } of lost as PromiseRejectedResult[]) {
        assert.ok(reason instanceof ConcurrencyError, String(reason));
      }
      assert.deepEqual(
        (await store.loadStream('WorkflowExecution', id)).map((e) => e.sequence),
        Array.from({ length: start + 1 }, (_, i) => i + 1),
      );
    });
  }

  test('writes META and every event together, each one PENDING in the outbox', async () => {
    await store.appendAll([step('atomic', 0), step('atomic', 1)]);
    const items = await rows('atomic');
    assert.equal(items.find((i) => i.SK === 'META')?.version, 2);
    assert.deepEqual(
      items.filter((i) => i.itemType === 'EVENT').map((i) => i.outboxStatus),
      ['PENDING', 'PENDING'],
    );
  });

  test('writes nothing at all when one aggregate in the transaction is out of date', async () => {
    await store.append(step('stale', 0));
    await assert.rejects(
      store.appendAll([step('untouched', 0), step('stale', 0)]),
      (err: ConcurrencyError) => err instanceof ConcurrencyError && err.aggregateId === 'stale',
    );
    assert.deepEqual(await rows('untouched'), []);
    assert.equal((await store.loadStream('WorkflowExecution', 'stale')).length, 1);
  });

  test('rejects a version ahead of the stream instead of leaving a gap', async () => {
    await assert.rejects(store.append(step('gap', 5)), ConcurrencyError);
  });

  test('reads streams longer than one DynamoDB page', async () => {
    const blob = 'x'.repeat(300_000);
    for (let i = 0; i < 5; i++) {
      await store.append({ ...step('long', i), payload: { stepName: `s${i}`, output: { blob } } });
    }
    assert.equal((await store.loadStream('WorkflowExecution', 'long')).length, 5);
  });

  test('loadAggregate resumes from a snapshot, and ignores one in an old format', async () => {
    const id = 'snapshotted';
    for (let i = 0; i < 4; i++) await store.append(step(id, i));
    const initial = initialWorkflowExecution(id, 'tenant-1');
    const full = (await store.loadStream('WorkflowExecution', id)).reduce(applyWorkflowEvent, initial);

    const saveSnapshot = (schemaVersion: number, state: unknown) =>
      doc.send(
        new PutCommand({
          TableName: table,
          Item: {
            PK: aggregatePk('WorkflowExecution', id),
            SK: 'SNAP#0000000002',
            atSequence: 2,
            stateJson: JSON.stringify(state),
            createdAt: new Date().toISOString(),
            schemaVersion,
          },
        }),
      );
    const load = () => store.loadAggregate('WorkflowExecution', id, initial, applyWorkflowEvent);

    // A marker in the snapshot shows whether it was really used.
    const atTwo = (await store.loadStream('WorkflowExecution', id))
      .slice(0, 2)
      .reduce(applyWorkflowEvent, initial);
    await saveSnapshot(SNAPSHOT_SCHEMA_VERSION, { ...atTwo, assetId: 'from-snapshot' });
    assert.deepEqual(await load(), { ...full, assetId: 'from-snapshot' });

    await saveSnapshot(1, { nonsense: true });
    assert.deepEqual(await load(), full);
  });
});
