import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoEventStore } from '@hermes/event-store';
import { SNAPSHOT_SCHEMA_VERSION } from '@hermes/domain';
import { handler } from './handler.js';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { marshall } from '@aws-sdk/util-dynamodb';

describe('snapshot-trigger handler', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.EVENT_STORE_TABLE = 'TestTable';
    process.env.SNAPSHOT_THRESHOLD = '50';
    mock.restoreAll();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const createEvent = (eventName: 'INSERT' | 'MODIFY' | 'REMOVE', newImage: any): DynamoDBStreamEvent => {
    return {
      Records: [
        {
          eventName,
          dynamodb: {
            NewImage: newImage ? marshall(newImage) as any : undefined,
          },
        },
      ],
    };
  };

  test('throws if EVENT_STORE_TABLE is missing', async () => {
    delete process.env.EVENT_STORE_TABLE;
    await assert.rejects(
      async () => handler(createEvent('INSERT', {})),
      /Missing EVENT_STORE_TABLE/
    );
  });

  test('skips non-INSERT records', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    
    await handler(createEvent('MODIFY', { itemType: 'EVENT', sequence: 50 }));
    
    assert.equal(sendMock.mock.callCount(), 0);
    assert.equal(loadStreamMock.mock.callCount(), 0);
  });

  test('skips non-EVENT itemTypes', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    
    await handler(createEvent('INSERT', { itemType: 'SNAPSHOT', sequence: 50 }));
    
    assert.equal(sendMock.mock.callCount(), 0);
    assert.equal(loadStreamMock.mock.callCount(), 0);
  });

  test('skips sequences not divisible by threshold', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    
    await handler(createEvent('INSERT', { itemType: 'EVENT', sequence: 10 }));
    
    assert.equal(sendMock.mock.callCount(), 0);
    assert.equal(loadStreamMock.mock.callCount(), 0);
  });

  test('skips if sequence is missing', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    
    await handler(createEvent('INSERT', { itemType: 'EVENT' }));
    
    assert.equal(sendMock.mock.callCount(), 0);
    assert.equal(loadStreamMock.mock.callCount(), 0);
  });

  test('triggers snapshot on sequence divisible by threshold (seq 50)', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => [
      { sequence: 1, payload: { a: 1 } },
      { sequence: 2, payload: { b: 2 } },
    ]);
    
    await handler(createEvent('INSERT', { 
      itemType: 'EVENT', 
      sequence: 50,
      PK: 'AGG#WorkflowExecution#1',
      aggregateType: 'WorkflowExecution',
      aggregateId: '1'
    }));
    
    assert.equal(loadStreamMock.mock.callCount(), 1);
    assert.equal(sendMock.mock.callCount(), 1);
  });

  test('loads stream and replays aggregate correctly', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => [
      { sequence: 1, eventType: 'WorkflowExecutionStarted', payload: { workflowName: 'wf' } },
      { sequence: 50, eventType: 'StepCompleted', payload: { stepName: 'ocr', output: { a: 1 } } },
      // Appended after the event that triggered this snapshot.
      { sequence: 51, eventType: 'WorkflowExecutionCompleted', payload: {} },
    ]);
    
    await handler(createEvent('INSERT', { 
      itemType: 'EVENT', 
      sequence: 50,
      PK: 'AGG#WorkflowExecution#1',
      aggregateType: 'WorkflowExecution',
      aggregateId: '1'
    }));
    
    assert.equal(loadStreamMock.mock.callCount(), 1);
    assert.equal(sendMock.mock.callCount(), 1);
    
    const putCommand = sendMock.mock.calls[0].arguments[0] as any;
    const state = JSON.parse(putCommand.input.Item.stateJson);
    assert.equal(state.version, 50);
    assert.equal(state.status, 'RUNNING');
    assert.equal(state.workflowName, 'wf');
    assert.deepEqual(state.steps.ocr.output, { a: 1 });
  });

  test('writes SNAP# item to DynamoDB', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    
    await handler(createEvent('INSERT', { 
      itemType: 'EVENT', 
      sequence: 100,
      PK: 'AGG#WorkflowExecution#2',
      aggregateType: 'WorkflowExecution',
      aggregateId: '2'
    }));
    
    assert.equal(sendMock.mock.callCount(), 1);
    const putCommand = sendMock.mock.calls[0].arguments[0] as any;
    assert.equal(putCommand.input.TableName, 'TestTable');
    assert.equal(putCommand.input.Item.PK, 'AGG#WorkflowExecution#2');
    assert.equal(putCommand.input.Item.SK, 'SNAP#0000000100');
    assert.equal(putCommand.input.Item.atSequence, 100);
    assert.equal(putCommand.input.Item.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
    assert.equal(putCommand.input.Item.itemType, 'SNAPSHOT');
    assert.ok(putCommand.input.Item.createdAt);
  });

  test('handles loadStream errors by throwing', async () => {
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
    const loadStreamMock = mock.method(DynamoEventStore.prototype, 'loadStream', async () => {
      throw new Error('Load stream failed');
    });
    
    await assert.rejects(
      async () => handler(createEvent('INSERT', { 
        itemType: 'EVENT', 
        sequence: 50,
        PK: 'AGG#WorkflowExecution#1',
        aggregateType: 'WorkflowExecution',
        aggregateId: '1'
      })),
      /Load stream failed/
    );
    
    assert.equal(loadStreamMock.mock.callCount(), 1);
    assert.equal(sendMock.mock.callCount(), 0);
  });

  test('handles PutCommand errors by throwing', async () => {
    mock.method(DynamoEventStore.prototype, 'loadStream', async () => []);
    const sendMock = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => {
      throw new Error('Put command failed');
    });
    
    await assert.rejects(
      async () => handler(createEvent('INSERT', { 
        itemType: 'EVENT', 
        sequence: 50,
        PK: 'AGG#WorkflowExecution#1',
        aggregateType: 'WorkflowExecution',
        aggregateId: '1'
      })),
      /Put command failed/
    );
    
    assert.equal(sendMock.mock.callCount(), 1);
  });
});
