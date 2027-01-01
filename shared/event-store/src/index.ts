import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  AggregateType,
  DomainEvent,
  EventEnvelope,
  OUTBOX_STATUS,
  SNAPSHOT_SCHEMA_VERSION,
  aggregatePk,
  eventSk,
} from '@hermes/domain';
import { AggregateSnapshot, loadSnapshotAndReplay } from './snapshot';
import { upcastEvent } from './upcaster';

export interface AppendEventInput {
  aggregateType: AggregateType;
  aggregateId: string;
  tenantId: string;
  correlationId: string;
  eventType: string;
  eventVersion: number;
  payload: Record<string, unknown>;
  expectedVersion: number;
}

export interface EventStore {
  loadStream(
    aggregateType: AggregateType,
    aggregateId: string,
    afterSequence?: number,
  ): Promise<EventEnvelope[]>;
  loadAggregate<T>(
    aggregateType: AggregateType,
    aggregateId: string,
    initial: T,
    apply: (state: T, event: EventEnvelope) => T,
  ): Promise<T>;
  append(input: AppendEventInput): Promise<EventEnvelope>;
  appendAll(inputs: AppendEventInput[]): Promise<EventEnvelope[]>;
}

/** DynamoDB's limit on items in one transaction. */
const MAX_TRANSACTION_ITEMS = 100;

export class DynamoEventStore implements EventStore {
  constructor(
    private readonly tableName: string,
    private readonly doc: DynamoDBDocumentClient = DynamoDBDocumentClient.from(
      new DynamoDBClient({}),
      { marshallOptions: { removeUndefinedValues: true } },
    ),
  ) {}

  async loadStream(
    aggregateType: AggregateType,
    aggregateId: string,
    afterSequence = 0,
  ): Promise<EventEnvelope[]> {
    const events: EventEnvelope[] = [];
    let startKey: Record<string, unknown> | undefined;

    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
          ExpressionAttributeValues: {
            ':pk': aggregatePk(aggregateType, aggregateId),
            ':from': `EVT#${String(afterSequence + 1).padStart(10, '0')}`,
            ':to': 'EVT#~', // '~' sorts after every digit
          },
          ScanIndexForward: true,
          // A stale read here would only surface later as a version conflict.
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      events.push(...(page.Items ?? []).map(itemToEvent));
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    return events;
  }

  /**
   * Current state of an aggregate: latest usable snapshot plus the events after
   * it, or the full stream when there is no snapshot (ADR-018).
   */
  async loadAggregate<T>(
    aggregateType: AggregateType,
    aggregateId: string,
    initial: T,
    apply: (state: T, event: EventEnvelope) => T,
  ): Promise<T> {
    const snapshot = await this.loadLatestSnapshot<T>(aggregateType, aggregateId);
    const events = await this.loadStream(aggregateType, aggregateId, snapshot?.sequence ?? 0);
    return loadSnapshotAndReplay(snapshot, events, initial, apply).finalState;
  }

  private async loadLatestSnapshot<T>(
    aggregateType: AggregateType,
    aggregateId: string,
  ): Promise<AggregateSnapshot<T> | null> {
    const result = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': aggregatePk(aggregateType, aggregateId),
          ':prefix': 'SNAP#',
        },
        ScanIndexForward: false,
        Limit: 1,
      }),
    );

    const item = result.Items?.[0];
    if (!item || item.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return null;
    return {
      aggregateId,
      sequence: item.atSequence as number,
      state: JSON.parse(item.stateJson as string) as T,
      createdAt: item.createdAt as string,
    };
  }

  async append(input: AppendEventInput): Promise<EventEnvelope> {
    const [event] = await this.appendAll([input]);
    return event;
  }

  /**
   * Appends one or more events in a single DynamoDB transaction (ADR-015).
   *
   * Either every META row advances and every EVENT row exists, or nothing is
   * written. Events may belong to different aggregates. Several events for the
   * same aggregate must be passed in order with consecutive expectedVersions.
   *
   * Each EVENT row starts with outboxStatus PENDING. That is the outbox: the
   * table's stream carries it to outbox-publisher (ADR-016).
   */
  async appendAll(inputs: AppendEventInput[]): Promise<EventEnvelope[]> {
    if (inputs.length === 0) return [];

    const occurredAt = new Date().toISOString();
    const streams = new Map<string, { first: AppendEventInput; version: number }>();

    const events = inputs.map((input): EventEnvelope => {
      const pk = aggregatePk(input.aggregateType, input.aggregateId);
      const stream = streams.get(pk);
      if (stream && stream.version !== input.expectedVersion) {
        throw new Error(
          `Events for ${pk} are not consecutive: expected version ${stream.version}, got ${input.expectedVersion}`,
        );
      }
      const sequence = input.expectedVersion + 1;
      streams.set(pk, { first: stream?.first ?? input, version: sequence });

      return {
        eventId: randomUUID(),
        eventType: input.eventType,
        eventVersion: input.eventVersion,
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        tenantId: input.tenantId,
        correlationId: input.correlationId,
        occurredAt,
        sequence,
        payload: input.payload,
        publishedAt: null,
      };
    });

    const metaWrites = [...streams].map(([pk, { first, version }]) => ({
      Put: {
        TableName: this.tableName,
        Item: {
          PK: pk,
          SK: 'META',
          aggregateType: first.aggregateType,
          aggregateId: first.aggregateId,
          tenantId: first.tenantId,
          version,
          updatedAt: occurredAt,
        },
        ...(first.expectedVersion === 0
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : {
              ConditionExpression: 'version = :expectedVersion',
              ExpressionAttributeValues: { ':expectedVersion': first.expectedVersion },
            }),
      },
    }));

    const eventWrites = events.map((event) => ({
      Put: {
        TableName: this.tableName,
        Item: {
          PK: aggregatePk(event.aggregateType, event.aggregateId),
          SK: eventSk(event.sequence, event.eventId),
          GSI1PK: `TENANT#${event.tenantId}#${event.aggregateType}`,
          GSI1SK: occurredAt,
          itemType: 'EVENT',
          outboxStatus: OUTBOX_STATUS.PENDING,
          ...event,
        },
        ConditionExpression: 'attribute_not_exists(SK)',
      },
    }));

    const items = [...metaWrites, ...eventWrites];
    if (items.length > MAX_TRANSACTION_ITEMS) {
      throw new Error(`Cannot append ${inputs.length} events in one transaction`);
    }

    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      const conflict = findConflict(err);
      if (conflict === undefined) throw err;
      const { first } = [...streams.values()][conflict] ?? [...streams.values()][0];
      throw new ConcurrencyError(first.aggregateType, first.aggregateId);
    }

    return events;
  }
}

/**
 * Index of the transaction item that lost a race, or undefined if the failure
 * was something else (throttling, validation, no access).
 */
function findConflict(err: unknown): number | undefined {
  if (!(err instanceof Error) || err.name !== 'TransactionCanceledException') return undefined;
  const reasons = (err as Error & { CancellationReasons?: { Code?: string }[] })
    .CancellationReasons;
  const index = (reasons ?? []).findIndex(
    ({ Code }) => Code === 'ConditionalCheckFailed' || Code === 'TransactionConflict',
  );
  return index === -1 ? undefined : index;
}

export class ConcurrencyError extends Error {
  constructor(
    public readonly aggregateType: AggregateType,
    public readonly aggregateId: string,
  ) {
    super(`Concurrency conflict on ${aggregateType}:${aggregateId}`);
    this.name = 'ConcurrencyError';
  }
}

function itemToEvent(item: Record<string, unknown>): EventEnvelope {
  return upcastEvent({
    eventId: item.eventId as string,
    eventType: item.eventType as string,
    eventVersion: item.eventVersion as number,
    aggregateType: item.aggregateType as AggregateType,
    aggregateId: item.aggregateId as string,
    tenantId: item.tenantId as string,
    correlationId: item.correlationId as string,
    occurredAt: item.occurredAt as string,
    sequence: item.sequence as number,
    payload: item.payload as Record<string, unknown>,
    publishedAt: (item.publishedAt as string | null | undefined) ?? null,
  });
}

export function replayAggregate<T>(
  events: EventEnvelope[],
  initial: T,
  apply: (state: T, event: EventEnvelope) => T,
): T {
  return events.reduce(apply, initial);
}

export type { DomainEvent };
export { retryOnConflict } from './conflict';
export { upcastEvent, currentEventVersion, correlationGroupId } from './upcaster';
export {
  loadSnapshotAndReplay,
  shouldCreateSnapshot,
  type AggregateSnapshot,
} from './snapshot';
export {
  claimInvoice,
  recordInvoiceCopy,
  type InvoiceCopy,
  type KnownCopy,
} from './invoice-index';
