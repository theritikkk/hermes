import type { EventBridgeEvent } from 'aws-lambda';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventTypes } from '@hermes/domain';

interface IntegrationEvent {
  eventId: string;
  eventType: string;
  aggregateId: string;
  tenantId: string;
  correlationId: string;
  occurredAt: string;
  sequence: number;
  payload: Record<string, unknown>;
}

type Key = { PK: string; SK: string };
type Fields = Record<string, unknown>;

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

/**
 * Write `fields` only if this event is newer than the last one that wrote the
 * same group. EventBridge may deliver events late, twice, or out of order, so
 * each group of fields keeps the sequence of the event that last set it.
 * Every name goes through a placeholder: DynamoDB reserves words such as
 * `output`, `status` and `date`. Returns false if the event was stale.
 */
async function setIfNewer(
  table: string,
  key: Key,
  group: string,
  sequence: number,
  fields: Fields,
): Promise<boolean> {
  const names: Record<string, string> = { '#guard': `${group}Seq` };
  const values: Record<string, unknown> = { ':seq': sequence };
  const sets = ['#guard = :seq'];
  Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .forEach(([name, value], i) => {
      names[`#f${i}`] = name;
      values[`:v${i}`] = value;
      sets.push(`#f${i} = :v${i}`);
    });
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: key,
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: 'attribute_not_exists(#guard) OR #guard < :seq',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }));
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Set one step's state. The `steps` map must exist before a path inside it can be set. */
async function setStep(
  table: string,
  key: Key,
  stepName: string,
  sequence: number,
  state: Fields,
): Promise<boolean> {
  await doc.send(new UpdateCommand({
    TableName: table,
    Key: key,
    UpdateExpression: 'SET #steps = if_not_exists(#steps, :empty)',
    ExpressionAttributeNames: { '#steps': 'steps' },
    ExpressionAttributeValues: { ':empty': {} },
  }));
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: key,
      UpdateExpression: 'SET #steps.#step = :state',
      ConditionExpression: 'attribute_not_exists(#steps.#step) OR #steps.#step.#seq < :seq',
      ExpressionAttributeNames: { '#steps': 'steps', '#step': stepName, '#seq': 'sequence' },
      ExpressionAttributeValues: { ':state': { ...state, sequence }, ':seq': sequence },
    }));
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/**
 * Append the audit record and add to the counters in one transaction. The audit
 * key contains the event id, so a redelivered event fails the condition and is
 * not counted again.
 */
async function recordOnce(event: IntegrationEvent, tenantPk: string): Promise<boolean> {
  const { AUDIT_READ_MODEL_TABLE: audit, TENANT_READ_MODEL_TABLE: tenant, METRICS_READ_MODEL_TABLE: metrics } =
    process.env;
  if (!audit) return true;

  const items: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']> = [{
    Put: {
      TableName: audit,
      Item: {
        PK: tenantPk,
        SK: `AUDIT#${event.occurredAt}#${event.eventId}`,
        eventId: event.eventId,
        eventType: event.eventType,
        tenantId: event.tenantId,
        correlationId: event.correlationId,
        occurredAt: event.occurredAt,
        sequence: event.sequence,
        payload: event.payload,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    },
  }];
  if (tenant) {
    items.push({
      Update: {
        TableName: tenant,
        Key: { PK: tenantPk, SK: 'PROFILE' },
        UpdateExpression: 'SET lastActivityAt = :now, tenantId = :tId ADD totalEventsProcessed :one',
        ExpressionAttributeValues: { ':now': event.occurredAt, ':tId': event.tenantId, ':one': 1 },
      },
    });
  }
  const counter = {
    [EventTypes.WorkflowExecutionCompleted as string]: 'completedExecutions',
    [EventTypes.WorkflowExecutionFailed as string]: 'failedExecutions',
  }[event.eventType];
  if (metrics && counter) {
    const date = event.occurredAt.slice(0, 10);
    items.push({
      Update: {
        TableName: metrics,
        Key: { PK: `${tenantPk}#METRICS`, SK: `DATE#${date}` },
        UpdateExpression: 'SET tenantId = :tId, #date = :d ADD #counter :one',
        ExpressionAttributeNames: { '#date': 'date', '#counter': counter },
        ExpressionAttributeValues: { ':tId': event.tenantId, ':d': date, ':one': 1 },
      },
    });
  }

  try {
    await doc.send(new TransactWriteCommand({ TransactItems: items }));
    return true;
  } catch (error) {
    if (
      error instanceof TransactionCanceledException &&
      error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
    ) {
      return false;
    }
    throw error;
  }
}

function log(level: string, message: string, event: IntegrationEvent, extra: Fields = {}): void {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: 'execution-projection',
    message,
    tenantId: event.tenantId,
    executionId: event.correlationId,
    eventType: event.eventType,
    eventId: event.eventId,
    ...extra,
  }));
}

async function project(event: IntegrationEvent, tenantPk: string): Promise<boolean | undefined> {
  const { payload: p, sequence: seq, occurredAt: at, tenantId } = event;
  const executions = process.env.EXECUTION_READ_MODEL_TABLE!;
  const workflows = process.env.WORKFLOW_READ_MODEL_TABLE;
  const assets = process.env.ASSET_READ_MODEL_TABLE;
  const key: Key = { PK: tenantPk, SK: `EXEC#${event.correlationId}` };
  const set = (group: string, fields: Fields) => setIfNewer(executions, key, group, seq, fields);

  const status = async (fields: Fields): Promise<boolean> => {
    const applied = await set('status', { ...fields, updatedAt: at, lastEventId: event.eventId });
    // Older terminal events do not carry the name; their workflow row cannot be addressed.
    if (workflows && p.workflowName) {
      const { status: value, completedAt, failureReason } = fields;
      await setIfNewer(
        workflows,
        { PK: tenantPk, SK: `WF#${p.workflowName}#EXEC#${event.correlationId}` },
        'status',
        seq,
        { executionId: event.correlationId, workflowName: p.workflowName, tenantId, status: value, completedAt, failureReason },
      );
    }
    return applied;
  };
  const step = (state: Fields) => setStep(executions, key, p.stepName as string, seq, state);

  switch (event.eventType) {
    case EventTypes.AssetRegistered:
      if (!assets) return true;
      return setIfNewer(assets, { PK: tenantPk, SK: `ASSET#${p.assetId}` }, 'asset', seq, {
        assetId: p.assetId,
        s3Key: p.s3Key,
        contentType: p.contentType,
        workflowName: p.workflowName,
        workflowVersion: p.workflowVersion,
        tenantId,
        registeredAt: at,
        status: 'REGISTERED',
      });

    case EventTypes.WorkflowExecutionStarted: {
      // The facts of the start are kept even if a later status arrived first.
      const facts = { workflowName: p.workflowName, workflowVersion: p.workflowVersion, startedAt: at, tenantId };
      await set('started', { ...facts, assetId: p.assetId, s3Key: p.s3Key });
      if (workflows) {
        await setIfNewer(
          workflows,
          { PK: tenantPk, SK: `WF#${p.workflowName}#EXEC#${event.correlationId}` },
          'started',
          seq,
          { ...facts, executionId: event.correlationId },
        );
      }
      return status({ status: 'RUNNING' });
    }

    case EventTypes.StepCompleted:
      return step({ status: 'completed', output: p.output, completedAt: at });

    case EventTypes.StepFailed:
      return step({ status: 'failed', error: p.error, completedAt: at });

    case EventTypes.RetryScheduled:
      return step({
        status: 'retry_scheduled',
        attemptNumber: p.attemptNumber,
        nextAttemptAt: p.nextAttemptAt,
        error: p.error,
      });

    case EventTypes.WorkflowExecutionCompleted:
      return status({ status: 'COMPLETED', output: p.output ?? {}, completedAt: at });

    case EventTypes.WorkflowExecutionFailed:
      return status({
        status: 'FAILED',
        failureReason: p.reason,
        failedStep: p.failedStep ?? null,
        completedAt: at,
      });

    case EventTypes.ExecutionCancelled:
      return status({ status: 'CANCELLED', cancelReason: p.reason, cancelledBy: p.cancelledBy, completedAt: at });

    case EventTypes.ExecutionTimedOut:
      return status({ status: 'TIMED_OUT', completedAt: at });

    case EventTypes.ExecutionRetried:
      return status({ status: 'RUNNING', retryCount: p.attemptNumber, retriedAt: at });

    case EventTypes.SnapshotCreated:
      return set('snapshot', { lastSnapshotSeq: p.sequence, lastSnapshotAt: at });

    case EventTypes.WebhookDelivered:
      return set('webhook', { webhookDelivered: true, webhookStatus: p.httpStatus, webhookDeliveredAt: at });

    case EventTypes.NotificationSent:
      return set('notification', { notificationSent: true, notificationChannel: p.channel, notificationSentAt: at });

    default:
      return undefined;
  }
}

export const handler = async (event: EventBridgeEvent<string, IntegrationEvent>): Promise<void> => {
  const detail = event.detail;
  const tenantPk = `TENANT#${detail.tenantId}`;
  try {
    // Without a sequence nothing below can tell old from new, so refuse the event.
    if (!Number.isInteger(detail.sequence)) {
      throw new Error(`event ${detail.eventId} has no sequence`);
    }
    // Everything after this is safe to repeat, so a retry that finds the event
    // already recorded still finishes the projections.
    await recordOnce(detail, tenantPk);
    const applied = await project(detail, tenantPk);
    if (applied === undefined) return;
    if (applied) log('INFO', 'projections updated', detail);
    else log('WARN', 'projection update skipped (newer event already applied)', detail);
  } catch (error) {
    log('ERROR', 'projection update failed', detail, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};
