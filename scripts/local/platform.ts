/**
 * Hermes on one machine: the real Lambda handlers, with moto in place of AWS.
 *
 * moto (https://github.com/getmoto/moto) answers for DynamoDB, S3, SQS, EventBridge
 * and Cognito. This file does the work of the services that only move
 * data between the handlers:
 *
 *   EventBridge Pipe + SQS   pumpOutbox() reads PENDING events, calls outbox-publisher
 *   EventBridge rules        deliver() calls each handler that Terraform subscribes
 *   Step Functions           state-machine.ts runs the real workflow template
 *
 * Textract is not real either: sample-textract.ts answers with the same invoice for
 * every image and scanned PDF. The text of TXT and CSV files and of PDFs that contain
 * it is real. sample-sheets.ts stands in for Google Sheets.
 */
import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DynamoDBClient,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { CreateEventBusCommand, EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CreateQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { useSampleTextract } from './sample-textract';
import { startSampleSheets } from './sample-sheets';
import { runStateMachine, Workers } from './state-machine';

const READ_MODELS = ['EXECUTION', 'WORKFLOW', 'ASSET', 'TENANT', 'METRICS', 'AUDIT'];

export type Platform = Awaited<ReturnType<typeof startPlatform>>;

export async function startPlatform(motoUrl: string) {
  // Set before the handlers are loaded, because they create their clients then.
  Object.assign(process.env, {
    AWS_ENDPOINT_URL: motoUrl,
    AWS_REGION: 'ap-south-1',
    AWS_ACCESS_KEY_ID: 'local',
    AWS_SECRET_ACCESS_KEY: 'local',
  });
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  delete process.env.ALLOW_HEADER_AUTH;

  useSampleTextract();

  const id = randomUUID().slice(0, 8);
  process.env.ENVIRONMENT = id;
  const sheets = await startSampleSheets();
  const db = new DynamoDBClient({});
  const s3 = new S3Client({});

  process.env.EVENT_STORE_TABLE = await createTable(db, `${id}-event-store`);
  for (const model of READ_MODELS) {
    const name = `${id}-${model.toLowerCase()}`;
    process.env[`${model}_READ_MODEL_TABLE`] = await createTable(db, name, model === 'EXECUTION');
  }
  for (const bucket of ['raw', 'artifacts']) {
    await s3.send(
      new CreateBucketCommand({
        Bucket: `${id}-${bucket}`,
        CreateBucketConfiguration: { LocationConstraint: 'ap-south-1' },
      }),
    );
  }
  process.env.RAW_BUCKET = `${id}-raw`;
  process.env.ARTIFACT_BUCKET = `${id}-artifacts`;
  process.env.EVENT_BUS_NAME = `${id}-events`;
  await new EventBridgeClient({}).send(new CreateEventBusCommand({ Name: `${id}-events` }));
  const { QueueUrl } = await new SQSClient({}).send(
    new CreateQueueCommand({ QueueName: `${id}-outbox` }),
  );
  process.env.OUTBOX_QUEUE_URL = QueueUrl;
  process.env.DLQ_NAME = `${id}-dlq`;

  const services = '../../services';
  const load = async (path: string) => (await import(`${services}/${path}/src/handler`)).handler;
  const commandApi = await load('command-api');
  const queryApi = await load('query-api');
  const publisher = await load('lambda-workers/outbox-publisher');
  const compensator = await load('lambda-workers/saga-compensator');
  const deadLetters = await load('lambda-workers/dlq-handler');
  const executionProjection = await load('event-projections/execution-projection');
  const sheetsConnector = await load('lambda-workers/sheets-connector');
  const usageProjection = await load('event-projections/usage-projection');
  const workers: Workers = {
    validate_worker_arn: await load('activity-workers/validate-worker'),
    ocr_worker_arn: await load('activity-workers/ocr-worker'),
    classify_worker_arn: await load('activity-workers/classify-worker'),
    extract_worker_arn: await load('activity-workers/extract-worker'),
    saga_compensator_arn: compensator,
  };

  /** Executions in progress, so that settle() can wait for them. */
  const running = new Set<Promise<unknown>>();

  /** What the EventBridge rules in infra/environments/dev/main.tf do. */
  async function deliver(detail: any): Promise<void> {
    const event = { 'detail-type': detail.eventType, detail };
    await executionProjection(event);
    if (detail.eventType !== 'AssetRegistered') await usageProjection(event);
    if (detail.eventType === 'CompensationTriggered') await compensator(event);
    if (detail.eventType === 'DeliveryRequested') await sheetsConnector(event);
    if (detail.eventType === 'WorkflowExecutionStarted') {
      // The fields that infra/modules/eventbridge-sfn-target passes on.
      const { executionId, workflowName, workflowVersion, assetId, s3Key } = detail.payload;
      const { tenantId, correlationId, occurredAt } = detail;
      const input = {
        executionId, workflowName, workflowVersion, assetId, s3Key, tenantId, correlationId, occurredAt,
      };
      const run = runStateMachine('document-pipeline-v1', input, workers)
        .catch((err) => console.error('state machine failed', err))
        .finally(() => running.delete(run));
      running.add(run);
    }
  }

  /** Publishes and delivers what is in the outbox. Returns how many events it found. */
  async function pumpOutbox(): Promise<number> {
    const { Items = [] } = await db.send(
      new ScanCommand({
        TableName: process.env.EVENT_STORE_TABLE,
        FilterExpression: 'itemType = :event AND outboxStatus = :pending',
        ExpressionAttributeValues: { ':event': { S: 'EVENT' }, ':pending': { S: 'PENDING' } },
        ConsistentRead: true,
      }),
    );
    if (Items.length === 0) return 0;

    const { batchItemFailures } = await publisher({
      Records: Items.map((NewImage, i) => ({
        messageId: String(i),
        body: JSON.stringify({ eventName: 'INSERT', dynamodb: { NewImage, Keys: { PK: NewImage.PK, SK: NewImage.SK } } }),
      })),
    });
    const failed = new Set(batchItemFailures.map((f: any) => Number(f.itemIdentifier)));
    for (const [i, item] of Items.entries()) if (!failed.has(i)) await deliver(unmarshall(item));
    return Items.length;
  }

  return {
    /** Calls the API as API Gateway does. The claims are those of a checked token. */
    async api(method: string, url: string, claims?: Record<string, unknown>, body?: string) {
      const { pathname, searchParams } = new URL(url, 'http://local');
      const [, collection, itemId] = pathname.split('/');
      const parameter = ({ executions: 'executionId', assets: 'assetId', workflows: 'workflowName', tenants: 'tenantId' } as any)[collection];
      const response = await (method !== 'GET' || collection === 'dlq' ? commandApi : queryApi)({
        rawPath: pathname,
        queryStringParameters: Object.fromEntries(searchParams),
        pathParameters: itemId && { [parameter]: decodeURIComponent(itemId) },
        requestContext: { http: { method }, authorizer: claims && { jwt: { claims } } },
        body,
      });
      return response as { statusCode: number; headers: Record<string, string>; body: string };
    },
    /** Tests replace one of these to make a step fail. */
    workers,
    /** The Google Sheet that connect() gives to a tenant. */
    sheets,
    deliver,
    /** What Lambda does with a message on the dead-letter queue. */
    deadLetter: (record: Record<string, unknown>) => deadLetters({ Records: [record] }),
    pumpOutbox,
    /** Runs until every started execution has ended and every event is delivered. */
    async settle(): Promise<void> {
      while ((await pumpOutbox()) > 0 || running.size > 0) await Promise.all(running);
    },
    async events(executionId: string): Promise<any[]> {
      const { Items = [] } = await db.send(
        new QueryCommand({
          TableName: process.env.EVENT_STORE_TABLE,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: {
            ':pk': { S: `AGG#WorkflowExecution#${executionId}` },
            ':sk': { S: 'EVT#' },
          },
        }),
      );
      return Items.map((item) => unmarshall(item));
    },
  };
}

async function createTable(db: DynamoDBClient, TableName: string, byStartedAt = false): Promise<string> {
  await db.send(
    new CreateTableCommand({
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: ['PK', 'SK', ...(byStartedAt ? ['startedAt'] : [])].map((AttributeName) => ({
        AttributeName,
        AttributeType: 'S',
      })),
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      ...(byStartedAt && {
        GlobalSecondaryIndexes: [
          {
            IndexName: 'ByStartedAt',
            KeySchema: [
              { AttributeName: 'PK', KeyType: 'HASH' },
              { AttributeName: 'startedAt', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    }),
  );
  return TableName;
}
