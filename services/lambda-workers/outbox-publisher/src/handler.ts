/**
 * outbox-publisher
 *
 * DynamoDB Stream -> EventBridge Pipe -> outbox SQS queue -> this function -> EventBridge.
 *
 * Publishes each PENDING event and then marks its row PUBLISHED. Delivery is at
 * least once: if the row update fails after a publish, SQS redelivers and the
 * event goes out twice, so consumers must be idempotent on eventId.
 *
 * Records are reported individually (ReportBatchItemFailures), so one bad record
 * does not make SQS redeliver the ones that already went out.
 */
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';

const eventBridge = new EventBridgeClient({});
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const log = (level: string, message: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, service: 'outbox-publisher', message, ...fields }));

const SOURCE = 'hermes.outbox-publisher';

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const busName = process.env.EVENT_BUS_NAME;
  const tableName = process.env.EVENT_STORE_TABLE;

  if (!busName || !tableName) {
    throw new Error('Missing EVENT_BUS_NAME or EVENT_STORE_TABLE');
  }

  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    try {
      await publish(record.body, busName, tableName);
    } catch (err) {
      log('ERROR', 'Failed to publish outbox record', {
        messageId: record.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};

async function publish(body: string, busName: string, tableName: string): Promise<void> {
  // A body that does not parse throws, so it ends up in the DLQ instead of being dropped.
  const ddbRecord = JSON.parse(body);
  if (!ddbRecord.dynamodb?.NewImage) return;

  const item = unmarshall(ddbRecord.dynamodb.NewImage);
  if (item.outboxStatus !== 'PENDING') return;

  const result = await eventBridge.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: busName,
          Source: SOURCE,
          DetailType: item.eventType,
          Detail: JSON.stringify({
            eventId: item.eventId,
            eventType: item.eventType,
            eventVersion: item.eventVersion,
            aggregateType: item.aggregateType,
            aggregateId: item.aggregateId,
            tenantId: item.tenantId,
            correlationId: item.correlationId,
            occurredAt: item.occurredAt,
            sequence: item.sequence,
            payload: item.payload,
          }),
        },
      ],
    }),
  );

  if (result.FailedEntryCount) {
    throw new Error(`EventBridge publish failed: ${result.Entries?.[0]?.ErrorMessage ?? 'unknown'}`);
  }

  const keys = unmarshall(ddbRecord.dynamodb.Keys);
  await docClient.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { PK: keys.PK, SK: keys.SK },
      UpdateExpression: 'SET outboxStatus = :published, publishedAt = :now',
      ExpressionAttributeValues: {
        ':published': 'PUBLISHED',
        ':now': new Date().toISOString(),
      },
    }),
  );

  log('INFO', 'Successfully published and updated outbox item', {
    eventId: item.eventId,
    eventType: item.eventType,
    pk: keys.PK,
    sk: keys.SK,
  });
}
