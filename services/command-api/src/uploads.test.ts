import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoEventStore } from '@hermes/event-store';

process.env.AWS_REGION = 'ap-south-1';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';

import { handler } from './handler';

const request = (path: string, body: unknown, role = 'User') =>
  ({
    rawPath: path,
    requestContext: {
      http: { method: 'POST' },
      authorizer: { jwt: { claims: { sub: 'user-1', 'custom:tenantId': 't1', 'cognito:groups': `[${role}]` } } },
    },
    body: JSON.stringify(body),
  }) as any;

describe('uploads', () => {
  let send: any;
  const call = async (path: string, body: unknown, role?: string) => {
    const response = (await handler(request(path, body, role))) as any;
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };

  beforeEach(() => {
    process.env.EVENT_STORE_TABLE = 'events';
    process.env.RAW_BUCKET = 'raw';
    process.env.DAILY_UPLOAD_LIMIT = '5';
    mock.method(console, 'log', () => {});
    mock.method(console, 'warn', () => {});
    send = mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({ Attributes: { uploads: 2 } }));
    mock.method(DynamoEventStore.prototype, 'loadAggregate', async (_t: any, _id: any, initial: any) => initial);
    mock.method(DynamoEventStore.prototype, 'appendAll', async (inputs: any[]) => inputs);
  });
  afterEach(() => mock.restoreAll());

  test('POST /uploads allows one file, at one key, of one type, up to 10 MB', async () => {
    const { status, body } = await call('/uploads', { fileName: 'My bill (1).PDF' });
    assert.equal(status, 201);
    assert.equal(body.s3Key, `uploads/t1/${body.assetId}/My bill _1_.PDF`);
    assert.equal(body.remainingToday, 3);

    assert.equal(body.upload.fields.key, body.s3Key);
    const policy = JSON.parse(Buffer.from(body.upload.fields.Policy, 'base64').toString());
    const conditions = JSON.stringify(policy.conditions);
    assert.match(conditions, /\["content-length-range",1,10485760\]/);
    assert.match(conditions, /\["eq","\$Content-Type","application\/pdf"\]/);
    assert.ok(new Date(policy.expiration).getTime() - Date.now() <= 300_000);

    const { Key, ExpressionAttributeValues } = send.mock.calls[0].arguments[0].input;
    assert.equal(Key.PK, 'QUOTA#t1#user-1');
    assert.equal(ExpressionAttributeValues[':limit'], 5);
  });

  test('a file name cannot lead out of the upload folder', async () => {
    const { body } = await call('/uploads', { fileName: '../../t2/secret.pdf' });
    assert.equal(body.s3Key, `uploads/t1/${body.assetId}/secret.pdf`);
  });

  test('unsupported or missing file names are rejected before they count', async () => {
    for (const fileName of ['virus.exe', 'noextension', '.pdf', '', undefined, 7]) {
      assert.equal((await call('/uploads', { fileName })).status, 400, String(fileName));
    }
    assert.equal(send.mock.callCount(), 0);
  });

  test('over the daily limit: 429 with a clear message', async () => {
    send.mock.mockImplementation(async () => {
      throw new ConditionalCheckFailedException({ message: 'x', $metadata: {} });
    });
    const { status, body } = await call('/uploads', { fileName: 'a.pdf' });
    assert.equal(status, 429);
    assert.match(body.error, /limit of 5 files per day/);
  });

  test('a Service has no daily limit', async () => {
    const { status, body } = await call('/uploads', { fileName: 'a.pdf' }, 'Service User');
    assert.equal(status, 201);
    assert.equal(body.remainingToday, undefined);
    assert.equal(send.mock.callCount(), 0);
  });

  test('POST /assets: which files each role may have processed', async () => {
    const register = async (s3Key: string, role: string) =>
      (await call('/assets', { assetId: 'a1', s3Key }, role)).status;

    assert.equal(await register('uploads/t1/a1/file.pdf', 'User'), 202);
    assert.equal(await register('uploads/t1/a2/file.pdf', 'User'), 403); // would dodge the daily limit
    assert.equal(await register('uploads/t2/a1/file.pdf', 'User'), 403);
    assert.equal(await register('uploads/t1/a2/file.pdf', 'Service User'), 202);
    assert.equal(await register('uploads/t2/a1/file.pdf', 'Service User'), 403);
    assert.equal(await register('anything.pdf', 'Admin'), 202);
  });
});
