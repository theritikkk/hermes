/**
 * execution-projection
 *
 * Folds integration events into the DynamoDB read models.
 *
 * EventBridge delivers at least once and in no particular order, and an archive
 * replay delivers everything again. So every write here is safe to repeat and
 * safe to receive late:
 *  - status changes apply only if their event sequence is newer than the last one
 *  - each step keeps its own sequence, so an old result never replaces a new one
 *  - WorkflowExecutionStarted only fills in what is missing, so it may arrive last
 *  - counters move in the same transaction as the write that proves the event is new
 *
 * The events of one document arrive almost together and share the rows of their
 * tenant, so every write is repeated if it meets another one.
 */
import type { EventBridgeEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
  UpdateCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { EventEnvelope, EventTypes } from '@hermes/domain';
import { retryOnConflict, upcastEvent } from '@hermes/event-store';

type Key = { PK: string; SK: string };
type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const handler = async (event: EventBridgeEvent<string, EventEnvelope>): Promise<void> => {
  const detail = upcastEvent(event.detail);

  try {
    // Side by side, so that a busy counter does not hold back the document. A repeat
    // still runs the projection: the first delivery may have died halfway.
    const [audit, projection] = await Promise.allSettled([recordAudit(detail), project(detail)]);
    if (projection.status === 'rejected') throw projection.reason;
    if (audit.status === 'rejected') throw audit.reason;
    log('INFO', audit.value ? 'projections updated' : 'event redelivered, projections verified', detail);
  } catch (error) {
    log('ERROR', 'projection update failed', detail, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
};

/**
 * One audit row per event, and the tenant's activity counter. The audit row is
 * what stops the counter from counting a redelivered event twice.
 */
async function recordAudit(detail: EventEnvelope): Promise<boolean> {
  const auditTable = process.env.AUDIT_READ_MODEL_TABLE;
  const tenantTable = process.env.TENANT_READ_MODEL_TABLE;
  if (!auditTable) return true;

  const items: TransactItem[] = [
    {
      Put: {
        TableName: auditTable,
        Item: {
          PK: tenantPk(detail),
          SK: `AUDIT#${detail.occurredAt}#${detail.eventId}`,
          eventId: detail.eventId,
          eventType: detail.eventType,
          tenantId: detail.tenantId,
          correlationId: detail.correlationId,
          occurredAt: detail.occurredAt,
          sequence: detail.sequence,
          payload: detail.payload,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
  ];
  if (tenantTable) {
    items.push({
      Update: {
        TableName: tenantTable,
        Key: { PK: tenantPk(detail), SK: 'PROFILE' },
        UpdateExpression: 'SET lastActivityAt = :now, tenantId = :tenantId ADD totalEventsProcessed :one',
        ExpressionAttributeValues: { ':now': detail.occurredAt, ':tenantId': detail.tenantId, ':one': 1 },
      },
    });
  }
  return applyIfNew(() => write(new TransactWriteCommand({ TransactItems: items })));
}

async function project(detail: EventEnvelope): Promise<void> {
  const { payload } = detail;

  switch (detail.eventType) {
    case EventTypes.AssetRegistered:
      return projectAsset(detail);

    case EventTypes.WorkflowExecutionStarted:
      return projectStarted(detail);

    case EventTypes.StepCompleted:
      return projectStep(detail, {
        status: 'completed',
        output: payload.output,
        reusedFrom: payload.reusedFrom,
        completedAt: detail.occurredAt,
      });

    case EventTypes.StepFailed:
      return projectStep(detail, {
        status: 'failed',
        error: payload.error,
        retryable: payload.retryable,
        completedAt: detail.occurredAt,
      });

    case EventTypes.RetryScheduled:
      return projectStep(detail, {
        status: 'retry_scheduled',
        attemptNumber: payload.attemptNumber,
        nextAttemptAt: payload.nextAttemptAt,
        error: payload.error,
      });

    case EventTypes.WorkflowExecutionCompleted:
      return projectStatus(detail, 'COMPLETED', {
        fields: { output: payload.output ?? {}, completedAt: detail.occurredAt },
        metric: 'completedExecutions',
      });

    case EventTypes.WorkflowExecutionFailed:
      return projectStatus(detail, 'FAILED', {
        fields: {
          failureReason: payload.reason,
          failedStep: payload.failedStep ?? null,
          completedAt: detail.occurredAt,
        },
        metric: 'failedExecutions',
      });

    case EventTypes.ExecutionCancelled:
      return projectStatus(detail, 'CANCELLED', {
        fields: {
          cancelReason: payload.reason,
          cancelledBy: payload.cancelledBy,
          completedAt: detail.occurredAt,
        },
      });

    case EventTypes.ExecutionTimedOut:
      return projectStatus(detail, 'TIMED_OUT', { fields: { completedAt: detail.occurredAt } });

    case EventTypes.ExecutionRetried:
      return projectStatus(detail, 'RUNNING', {
        fields: { retriedAt: detail.occurredAt },
        add: { retryCount: 1 },
      });

    case EventTypes.CompensationTriggered:
      return projectCompensation(detail, 'COMPENSATING');

    case EventTypes.CompensationCompleted:
      return projectCompensation(detail, payload.remaining === 0 ? 'COMPENSATED' : 'COMPENSATING');

    case EventTypes.DocumentReviewed: {
      const { decision, reviewedBy, reason, fields, corrections, invoice } = payload;
      const review = { decision, reviewedBy, reason, fields, corrections, invoice, reviewedAt: detail.occurredAt };
      return projectLatest(detail, 'reviewSequence', { review });
    }

    case EventTypes.DeliveryRequested:
      return projectLatest(detail, 'deliverySequence', { delivery: { status: 'requested' } });

    case EventTypes.DeliveryRecorded: {
      const { target, status, reference, error } = payload;
      return projectLatest(detail, 'deliverySequence', {
        delivery: { target, status, reference, error, at: detail.occurredAt },
      });
    }

    case EventTypes.SnapshotCreated:
      return setFields(detail, { lastSnapshotSeq: payload.sequence, lastSnapshotAt: detail.occurredAt });

    case EventTypes.WebhookDelivered:
      return setFields(detail, {
        webhookDelivered: true,
        webhookStatus: payload.httpStatus,
        webhookDeliveredAt: detail.occurredAt,
      });

    case EventTypes.NotificationSent:
      return setFields(detail, {
        notificationSent: true,
        notificationChannel: payload.channel,
        notificationSentAt: detail.occurredAt,
      });
  }
}

async function projectAsset(detail: EventEnvelope): Promise<void> {
  const table = process.env.ASSET_READ_MODEL_TABLE;
  if (!table) return;
  const { payload } = detail;
  await write(
    new PutCommand({
      TableName: table,
      Item: {
        PK: tenantPk(detail),
        SK: `ASSET#${payload.assetId}`,
        assetId: payload.assetId,
        s3Key: payload.s3Key,
        contentType: payload.contentType,
        workflowName: payload.workflowName,
        workflowVersion: payload.workflowVersion,
        executionId: payload.executionId,
        tenantId: detail.tenantId,
        registeredAt: detail.occurredAt,
        status: 'REGISTERED',
      },
    }),
  );
}

async function projectStarted(detail: EventEnvelope): Promise<void> {
  const { payload } = detail;
  await write(
    new UpdateCommand(
      update(executionTable(), executionKey(detail), {
        set: {
          workflowName: payload.workflowName,
          workflowVersion: payload.workflowVersion,
          assetId: payload.assetId,
          s3Key: payload.s3Key,
          priority: payload.priority,
          correlationGroupId: payload.correlationGroupId,
          replayOf: payload.replayOf,
          replayFromStep: payload.replayFromStep,
          replayReason: payload.replayReason,
          startedAt: detail.occurredAt,
          tenantId: detail.tenantId,
        },
        setIfMissing: {
          status: 'RUNNING',
          statusSequence: detail.sequence,
          steps: {},
          updatedAt: detail.occurredAt,
          lastEventId: detail.eventId,
        },
      }),
    ),
  );

  const workflow = workflowTarget(detail);
  if (workflow) {
    await write(
      new UpdateCommand(
        update(workflow.table, workflow.key, {
          set: {
            executionId: detail.correlationId,
            workflowName: payload.workflowName,
            workflowVersion: payload.workflowVersion,
            startedAt: detail.occurredAt,
            tenantId: detail.tenantId,
          },
          setIfMissing: { status: 'RUNNING', statusSequence: detail.sequence },
        }),
      ),
    );
  }
}

async function projectStep(detail: EventEnvelope, state: Record<string, unknown>): Promise<void> {
  const input: UpdateCommandInput = {
    TableName: executionTable(),
    Key: executionKey(detail),
    UpdateExpression: 'SET steps.#step = :state, updatedAt = :now, lastEventId = :eventId',
    ConditionExpression: 'attribute_not_exists(steps.#step) OR steps.#step.#sequence < :sequence',
    ExpressionAttributeNames: { '#step': detail.payload.stepName as string, '#sequence': 'sequence' },
    ExpressionAttributeValues: {
      ':state': { ...state, sequence: detail.sequence },
      ':sequence': detail.sequence,
      ':now': detail.occurredAt,
      ':eventId': detail.eventId,
    },
  };

  await applyIfNew(async () => {
    try {
      await write(new UpdateCommand(input));
    } catch (error) {
      if (!isMissingParent(error)) throw error;
      // This step overtook WorkflowExecutionStarted, so there is no steps map yet.
      await write(
        new UpdateCommand(
          update(executionTable(), executionKey(detail), { setIfMissing: { steps: {} } }),
        ),
      );
      await write(new UpdateCommand(input));
    }
  });
}

async function projectStatus(
  detail: EventEnvelope,
  status: string,
  options: {
    fields: Record<string, unknown>;
    add?: Record<string, number>;
    metric?: 'completedExecutions' | 'failedExecutions';
  },
): Promise<void> {
  const items: TransactItem[] = [
    {
      Update: guarded(
        detail,
        update(executionTable(), executionKey(detail), {
          set: {
            ...options.fields,
            status,
            statusSequence: detail.sequence,
            updatedAt: detail.occurredAt,
            lastEventId: detail.eventId,
          },
          add: options.add,
        }),
      ),
    },
  ];

  const workflow = workflowTarget(detail);
  if (workflow) {
    const { output, ...summary } = options.fields; // the list view does not need the output
    items.push({
      Update: update(workflow.table, workflow.key, {
        set: { ...summary, status, statusSequence: detail.sequence },
      }),
    });
  }

  const metricsTable = process.env.METRICS_READ_MODEL_TABLE;
  if (metricsTable && options.metric) {
    const date = detail.occurredAt.slice(0, 10);
    items.push({
      Update: update(
        metricsTable,
        { PK: `${tenantPk(detail)}#METRICS`, SK: `DATE#${date}` },
        { set: { tenantId: detail.tenantId, date }, add: { [options.metric]: 1 } },
      ),
    });
  }

  // All or nothing: the guard on the first item also protects the counter.
  await applyIfNew(() => write(new TransactWriteCommand({ TransactItems: items })));
}

async function projectCompensation(detail: EventEnvelope, status: string): Promise<void> {
  await projectLatest(detail, 'compensationSequence', {
    compensationStatus: status,
    compensationStep: detail.payload.stepName,
  });
}

/** Sets the fields unless a newer event of the same kind, by `sequenceField`, already did. */
async function projectLatest(
  detail: EventEnvelope,
  sequenceField: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const set = {
    ...fields,
    [sequenceField]: detail.sequence,
    updatedAt: detail.occurredAt,
    lastEventId: detail.eventId,
  };
  await applyIfNew(() =>
    write(
      new UpdateCommand(
        guarded(detail, update(executionTable(), executionKey(detail), { set }), sequenceField),
      ),
    ),
  );
}

async function setFields(detail: EventEnvelope, fields: Record<string, unknown>): Promise<void> {
  await write(
    new UpdateCommand(
      update(executionTable(), executionKey(detail), {
        set: { ...fields, lastEventId: detail.eventId },
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// DynamoDB helpers
// ---------------------------------------------------------------------------

function write(command: PutCommand | UpdateCommand | TransactWriteCommand): Promise<unknown> {
  return retryOnConflict(() => doc.send(command as UpdateCommand));
}

/** Builds an update. Every name is aliased, because several (status, output, date) are reserved words. */
function update(
  table: string,
  key: Key,
  changes: {
    set?: Record<string, unknown>;
    setIfMissing?: Record<string, unknown>;
    add?: Record<string, number>;
  },
) {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const clause = (fields: Record<string, unknown> = {}, render: (name: string) => string) =>
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => {
        names[`#${name}`] = name;
        values[`:${name}`] = value;
        return render(name);
      });

  const sets = [
    ...clause(changes.set, (n) => `#${n} = :${n}`),
    ...clause(changes.setIfMissing, (n) => `#${n} = if_not_exists(#${n}, :${n})`),
  ];
  const adds = clause(changes.add, (n) => `#${n} :${n}`);

  return {
    TableName: table,
    Key: key,
    UpdateExpression: [
      sets.length > 0 ? `SET ${sets.join(', ')}` : '',
      adds.length > 0 ? `ADD ${adds.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

/** Only lets the update through if this event is newer than the last one applied. */
function guarded<T extends ReturnType<typeof update>>(
  detail: EventEnvelope,
  input: T,
  field = 'statusSequence',
) {
  return {
    ...input,
    ConditionExpression: `attribute_not_exists(#${field}) OR #${field} < :guard`,
    ExpressionAttributeValues: { ...input.ExpressionAttributeValues, ':guard': detail.sequence },
  };
}

/** Runs a guarded write. Returns false if the guard rejected it as old or repeated. */
async function applyIfNew(guardedWrite: () => Promise<unknown>): Promise<boolean> {
  try {
    await guardedWrite();
    return true;
  } catch (error) {
    if (isRejectedByGuard(error)) return false;
    throw error;
  }
}

function isRejectedByGuard(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'ConditionalCheckFailedException') return true;
  if (error.name !== 'TransactionCanceledException') return false;
  // Codes are one per item, 'None' for items that were fine. A conflict that is
  // still there after several tries must throw, so that Lambda retries the event.
  const codes = (
    (error as Error & { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
  )
    .map(({ Code }) => Code)
    .filter((code) => code && code !== 'None');
  return codes.length > 0 && codes.every((code) => code === 'ConditionalCheckFailed');
}

function isMissingParent(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationException' &&
    error.message.includes('document path')
  );
}

function executionTable(): string {
  return process.env.EXECUTION_READ_MODEL_TABLE!;
}

function tenantPk(detail: EventEnvelope): string {
  return `TENANT#${detail.tenantId}`;
}

function executionKey(detail: EventEnvelope): Key {
  return { PK: tenantPk(detail), SK: `EXEC#${detail.correlationId}` };
}

/** Terminal events written before workflowName was added cannot be placed, so they are skipped. */
function workflowTarget(detail: EventEnvelope): { table: string; key: Key } | undefined {
  const table = process.env.WORKFLOW_READ_MODEL_TABLE;
  const name = detail.payload.workflowName as string | undefined;
  if (!table || !name) return undefined;
  return { table, key: { PK: tenantPk(detail), SK: `WF#${name}#EXEC#${detail.correlationId}` } };
}

function log(
  level: string,
  message: string,
  detail: EventEnvelope,
  extra: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service: 'execution-projection',
      message,
      tenantId: detail.tenantId,
      executionId: detail.correlationId,
      eventType: detail.eventType,
      eventId: detail.eventId,
      ...extra,
    }),
  );
}
