/**
 * dlq-handler
 *
 * Consumes messages from the outbox DLQ. For each message it:
 *  1. Parses and classifies the message (transient / poison / unknown).
 *  2. Logs a structured CRITICAL entry for alarm ingestion.
 *  3. Persists the failed event to a DynamoDB "dead-events" item in the
 *     event store (PK=DLQ#{queueName}, SK=MSG#{messageId}) for audit and
 *     manual redrive tooling.
 *  4. Emits a CloudWatch EMF metric per (queue, tenantId, classification).
 *
 * SQS deletes the message once this handler returns, so the stored item is then
 * the only copy, and the one that the admin DLQ API lists and redrives. If it
 * cannot be stored the handler throws, and the message stays on the DLQ.
 *
 * Poison classification:
 *  - receiveCount >= POISON_THRESHOLD (default 5)  POISON
 *  - otherwise                                     TRANSIENT
 */
import type { SQSEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { createLogger } from '@hermes/observability';

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const POISON_THRESHOLD = parseInt(process.env.POISON_THRESHOLD ?? '5', 10);

type Classification = 'POISON' | 'TRANSIENT' | 'UNKNOWN';

interface ParsedMessage {
  tenantId: string;
  eventId?: string;
  eventType?: string;
  originalBody: unknown;
  errorContext?: unknown;
  redriveTarget: RedriveTarget;
}

/**
 * Where a redrive has to send the message:
 *  - OUTBOX_QUEUE  a stream record that outbox-publisher could not publish
 *  - EVENT_BUS     an event that a Lambda or Step Functions target could not take
 *  - NONE          anything else, such as the batch metadata a stream consumer
 *                  leaves behind. Its events are still PENDING in the event store,
 *                  so outbox-republisher picks them up.
 */
type RedriveTarget = 'OUTBOX_QUEUE' | 'EVENT_BUS' | 'NONE';

function parseMessage(rawBody: string): ParsedMessage {
  let outer: any;
  let inner: any;
  try {
    outer = JSON.parse(rawBody);
    inner =
      typeof outer.originalMessage === 'string'
        ? JSON.parse(outer.originalMessage)
        : (outer.originalMessage ?? outer);
  } catch {
    return { tenantId: 'unknown', originalBody: rawBody, redriveTarget: 'NONE' };
  }

  let event = inner;
  let redriveTarget: RedriveTarget = 'NONE';
  if (inner.dynamodb?.NewImage) {
    event = unmarshall(inner.dynamodb.NewImage);
    redriveTarget = 'OUTBOX_QUEUE';
  } else if (inner['detail-type'] && inner.detail) {
    event = inner.detail;
    redriveTarget = 'EVENT_BUS';
  }

  return {
    tenantId: event.tenantId ?? outer.tenantId ?? 'unknown',
    eventId: event.eventId ?? outer.eventId,
    eventType: event.eventType ?? outer.eventType,
    originalBody: inner,
    errorContext: outer.errorContext ?? null,
    redriveTarget,
  };
}

function classify(receiveCount: number): Classification {
  if (receiveCount >= POISON_THRESHOLD) return 'POISON';
  if (receiveCount > 0) return 'TRANSIENT';
  return 'UNKNOWN';
}

export const handler = async (event: SQSEvent): Promise<void> => {
  const tableName = process.env.EVENT_STORE_TABLE;

  for (const record of event.Records) {
    const receiveCount = parseInt(
      record.attributes?.ApproximateReceiveCount ?? '0',
      10,
    );
    const queueName =
      (record.eventSourceARN ? record.eventSourceARN.split(':').pop() : undefined) ||
      process.env.DLQ_NAME ||
      'unknown';

    const parsed = parseMessage(record.body);
    const classification: Classification = classify(receiveCount);
    // Lambda and EventBridge name the same thing differently.
    const failureReason =
      record.messageAttributes?.ErrorMessage?.stringValue ??
      record.messageAttributes?.ERROR_MESSAGE?.stringValue ??
      null;

    const log = createLogger({
      service: 'dlq-handler',
      tenantId: parsed.tenantId,
      correlationId: parsed.eventId,
    });

    log.critical('DLQ message received', {
      queue: queueName,
      messageId: record.messageId,
      receiveCount,
      classification,
      eventId: parsed.eventId,
      eventType: parsed.eventType,
      errorContext: parsed.errorContext,
    });

    // Persist to event store for audit + redrive tooling
    if (tableName) {
      try {
        await dynamo.send(new PutCommand({
          TableName: tableName,
          Item: {
            PK: `DLQ#${queueName}`,
            SK: `MSG#${record.messageId}`,
            itemType: 'DLQ_EVENT',
            classification,
            messageId: record.messageId,
            receiveCount,
            tenantId: parsed.tenantId,
            eventId: parsed.eventId,
            eventType: parsed.eventType,
            originalBody: parsed.originalBody,
            rawBody: record.body,
            redriveTarget: parsed.redriveTarget,
            status: 'OPEN',
            failureReason,
            errorContext: parsed.errorContext,
            queueName,
            arrivedAt: new Date().toISOString(),
            expiresAt: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60, // removed after 90 days
          },
          // Don't overwrite if already persisted (duplicate delivery)
          ConditionExpression: 'attribute_not_exists(SK)',
        }));

        log.info('DLQ event persisted for audit', { messageId: record.messageId, classification });
      } catch (err: unknown) {
        const isConditionalCheck =
          err instanceof Error && err.name === 'ConditionalCheckFailedException';
        if (!isConditionalCheck) {
          log.error('failed to persist DLQ event', err, { messageId: record.messageId });
          throw err;
        }
      }
    }

    // CloudWatch EMF metric  one per message
    console.log(JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [{
          Namespace: 'Hermes/Operations',
          Dimensions: [['queue'], ['queue', 'tenantId', 'classification']],
          Metrics: [{ Name: 'DLQMessageCount', Unit: 'Count' }],
        }],
      },
      queue: queueName,
      tenantId: parsed.tenantId,
      classification,
      DLQMessageCount: 1,
    }));
  }
};
