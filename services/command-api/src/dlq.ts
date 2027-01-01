/**
 * Dead letters for operators. dlq-handler stores each message that ran out of
 * retries as an item in the event store. Here they are listed, sent again or
 * discarded. The items stay for 90 days as a record of who decided what.
 */
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const eventBridge = new EventBridgeClient({});

const MAX_MESSAGES = 100;

export class DeadLetterError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, message: string) {
    super(message);
  }
}

const partition = () => `DLQ#${process.env.DLQ_NAME}`;
const key = (id: string) => ({ PK: partition(), SK: `MSG#${id}` });

/** Messages that nobody has dealt with yet. */
export async function listDeadLetters(maxMessages: unknown = 20) {
  const limit = Number(maxMessages);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGES) {
    throw new DeadLetterError(400, `maxMessages must be between 1 and ${MAX_MESSAGES}`);
  }

  const items: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: process.env.EVENT_STORE_TABLE!,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        FilterExpression: '#status = :open',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':pk': partition(), ':sk': 'MSG#', ':open': 'OPEN' },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey && items.length < limit);

  return {
    messages: items.slice(0, limit).map((item) => ({
      id: item.messageId,
      tenantId: item.tenantId,
      eventId: item.eventId,
      eventType: item.eventType,
      failureReason: item.failureReason,
      receiveCount: item.receiveCount,
      isPoisonMessage: item.classification === 'POISON',
      canRedrive: item.redriveTarget !== 'NONE',
      arrivedAt: item.arrivedAt,
      body: item.originalBody,
    })),
    hasMore: items.length > limit || startKey !== undefined,
  };
}

/**
 * Sends the message to where it failed, then closes the item. If closing fails
 * the message can be sent twice, which every consumer already has to accept.
 */
export async function redriveDeadLetter(id: string, operator: string) {
  const { Item: item } = await doc.send(
    new GetCommand({ TableName: process.env.EVENT_STORE_TABLE!, Key: key(id), ConsistentRead: true }),
  );
  if (!item) throw notFound();
  if (item.status !== 'OPEN') throw alreadyClosed();

  if (item.redriveTarget === 'OUTBOX_QUEUE') {
    await sqs.send(
      new SendMessageCommand({ QueueUrl: process.env.OUTBOX_QUEUE_URL!, MessageBody: item.rawBody }),
    );
  } else if (item.redriveTarget === 'EVENT_BUS') {
    const event = JSON.parse(item.rawBody);
    const { FailedEntryCount, Entries } = await eventBridge.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: process.env.EVENT_BUS_NAME!,
            Source: event.source,
            DetailType: event['detail-type'],
            Detail: JSON.stringify(event.detail),
          },
        ],
      }),
    );
    if (FailedEntryCount) throw new Error(`EventBridge refused it: ${Entries?.[0]?.ErrorMessage}`);
  } else {
    throw new DeadLetterError(
      409,
      'This message cannot be sent again. outbox-republisher publishes the events it was about.',
    );
  }

  await close(id, { status: 'REDRIVEN', closedBy: operator });
  return { id, status: 'REDRIVEN' };
}

/** Gives up on a message. The reason is kept with it. */
export async function purgeDeadLetter(id: string, operator: string, reason: unknown) {
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new DeadLetterError(400, 'reason is required');
  }
  await close(id, { status: 'PURGED', closedBy: operator, closeReason: reason.trim() });
  return { id, status: 'PURGED' };
}

async function close(
  id: string,
  fields: { status: string; closedBy: string; closeReason?: string },
): Promise<void> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: process.env.EVENT_STORE_TABLE!,
        Key: key(id),
        UpdateExpression:
          'SET #status = :status, closedBy = :closedBy, closeReason = :closeReason, closedAt = :now',
        ConditionExpression: '#status = :open',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':status': fields.status,
          ':closedBy': fields.closedBy,
          ':closeReason': fields.closeReason ?? null,
          ':now': new Date().toISOString(),
          ':open': 'OPEN',
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    throw err.Item ? alreadyClosed() : notFound();
  }
}

const notFound = () => new DeadLetterError(404, 'message not found');
const alreadyClosed = () =>
  new DeadLetterError(409, 'This message was already sent again or discarded.');
