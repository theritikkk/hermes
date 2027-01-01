/**
 * usage-projection
 *
 * Maintains per-tenant monthly usage counters in DynamoDB:
 *   PK = USAGE#<tenantId>
 *   SK = MONTH#<YYYY-MM>
 *
 * Attributes updated atomically with ADD (counter):
 *   - executionsStarted   (on WorkflowExecutionStarted)
 *   - executionsCompleted (on WorkflowExecutionCompleted)
 *   - executionsFailed    (on WorkflowExecutionFailed)
 *   - executionsCancelled (on ExecutionCancelled)
 *   - executionsTimedOut  (on ExecutionTimedOut)
 *   - executionsRetried   (on ExecutionRetried)
 *   - stepsCompleted      (on StepCompleted)
 *   - stepsFailed         (on StepFailed)
 *   - retriesScheduled    (on RetryScheduled)
 *   - snapshotsCreated    (on SnapshotCreated)
 *   - webhooksDelivered   (on WebhookDelivered)
 *   - notificationsSent   (on NotificationSent)
 *
 * Each increment commits together with a marker row for its eventId, so an event
 * that is redelivered or replayed is counted once.
 */
import type { EventBridgeEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { EventTypes } from '@hermes/domain';
import { retryOnConflict } from '@hermes/event-store';
import { createLogger } from '@hermes/observability';

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

interface IntegrationEvent {
  eventId: string;
  eventType: string;
  tenantId: string;
  correlationId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

/** Longer than the 90 days the EventBridge archive keeps events for replay. */
const MARKER_TTL_SECONDS = 120 * 24 * 60 * 60;

function alreadyCounted(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'TransactionCanceledException') return false;
  const [marker] =
    (err as Error & { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
  return marker?.Code === 'ConditionalCheckFailed';
}

function monthKey(isoDate: string): string {
  return isoDate.slice(0, 7); // "YYYY-MM"
}

function counterField(eventType: string): string | null {
  switch (eventType) {
    case EventTypes.WorkflowExecutionStarted:   return 'executionsStarted';
    case EventTypes.WorkflowExecutionCompleted: return 'executionsCompleted';
    case EventTypes.WorkflowExecutionFailed:    return 'executionsFailed';
    case EventTypes.ExecutionCancelled:        return 'executionsCancelled';
    case EventTypes.ExecutionTimedOut:          return 'executionsTimedOut';
    case EventTypes.ExecutionRetried:           return 'executionsRetried';
    case EventTypes.StepCompleted:              return 'stepsCompleted';
    case EventTypes.StepFailed:                 return 'stepsFailed';
    case EventTypes.RetryScheduled:             return 'retriesScheduled';
    case EventTypes.SnapshotCreated:            return 'snapshotsCreated';
    case EventTypes.WebhookDelivered:           return 'webhooksDelivered';
    case EventTypes.NotificationSent:            return 'notificationsSent';
    default:                                    return null;
  }
}

export const handler = async (
  event: EventBridgeEvent<string, IntegrationEvent>,
): Promise<void> => {
  const detail = event.detail;
  const tableName = process.env.EXECUTION_READ_MODEL_TABLE;

  if (!tableName) throw new Error('Missing EXECUTION_READ_MODEL_TABLE');

  const log = createLogger({
    service: 'usage-projection',
    tenantId: detail.tenantId,
    correlationId: detail.correlationId,
  });

  const field = counterField(detail.eventType);
  // A step that a replay took over did not run, so it is not usage.
  if (!field || detail.payload.reusedFrom) return;

  const month = monthKey(detail.occurredAt);
  const pk = `USAGE#${detail.tenantId}`;
  const sk = `MONTH#${month}`;

  try {
    await retryOnConflict(() => dynamo.send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: tableName,
            Item: {
              PK: `USAGE_EVENT#${detail.eventId}`,
              SK: 'COUNTED',
              expiresAt: Math.floor(Date.now() / 1000) + MARKER_TTL_SECONDS,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Update: {
            TableName: tableName,
            Key: { PK: pk, SK: sk },
            UpdateExpression:
              'ADD #counter :one SET tenantId = :tenantId, #month = :month, updatedAt = :now',
            ExpressionAttributeNames: {
              '#counter': field,
              '#month': 'month',
            },
            ExpressionAttributeValues: {
              ':one': 1,
              ':tenantId': detail.tenantId,
              ':month': month,
              ':now': new Date().toISOString(),
            },
          },
        },
      ],
    })));
  } catch (err) {
    if (!alreadyCounted(err)) throw err;
    log.info('event already counted, skipping', { eventId: detail.eventId });
    return;
  }

  log.info('usage counter incremented', {
    tenantId: detail.tenantId,
    month,
    field,
    eventType: detail.eventType,
  });

  // CloudWatch EMF metric
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{
        Namespace: 'Hermes/Usage',
        // No dimensions: CloudWatch bills every combination of their values as a metric.
        Dimensions: [[]],
        Metrics: [{ Name: 'UsageEventProcessed', Unit: 'Count' }],
      }],
    },
    tenantId: detail.tenantId,
    eventType: detail.eventType,
    UsageEventProcessed: 1,
  }));
};
