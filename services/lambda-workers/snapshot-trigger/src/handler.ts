import type { DynamoDBStreamEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { DynamoEventStore, shouldCreateSnapshot } from '@hermes/event-store';
import {
  EventEnvelope,
  SNAPSHOT_SCHEMA_VERSION,
  applyWorkflowEvent,
  initialWorkflowExecution,
} from '@hermes/domain';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const log = (level: string, message: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, service: 'snapshot-trigger', message, ...fields }));

export const handler = async (event: DynamoDBStreamEvent) => {
  const tableName = process.env.EVENT_STORE_TABLE;
  const threshold = parseInt(process.env.SNAPSHOT_THRESHOLD || '50', 10);

  if (!tableName) {
    throw new Error('Missing EVENT_STORE_TABLE');
  }

  const store = new DynamoEventStore(tableName, docClient);

  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) {
      continue;
    }

    const newImage = unmarshall(record.dynamodb.NewImage as any);

    if (newImage.itemType !== 'EVENT') {
      continue;
    }

    const sequence = newImage.sequence;
    if (typeof sequence !== 'number' || !shouldCreateSnapshot(sequence, threshold)) {
      continue;
    }

    const { PK: pk, aggregateType, aggregateId, tenantId } = newImage;

    // Only executions grow long enough to need snapshots, and only their reducer
    // is shared with the code that resumes from one.
    if (aggregateType !== 'WorkflowExecution') {
      continue;
    }

    try {
      // Fold up to this event only. More may have been appended since.
      const events: EventEnvelope[] = await store.loadStream(aggregateType, aggregateId);
      const state = events
        .filter((ev) => ev.sequence <= sequence)
        .reduce(applyWorkflowEvent, initialWorkflowExecution(aggregateId, tenantId));

      await docClient.send(new PutCommand({
        TableName: tableName,
        Item: {
          PK: pk,
          SK: `SNAP#${String(sequence).padStart(10, '0')}`,
          itemType: 'SNAPSHOT',
          aggregateType,
          aggregateId,
          tenantId,
          atSequence: sequence,
          stateJson: JSON.stringify(state),
          createdAt: new Date().toISOString(),
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        },
      }));

      log('INFO', 'Snapshot created successfully', {
        aggregateType,
        aggregateId,
        sequence,
        snapshotThreshold: threshold
      });
    } catch (err) {
      log('ERROR', 'Failed to create snapshot', {
        aggregateType,
        aggregateId,
        sequence,
        error: String(err)
      });
      throw err;
    }
  }
};
