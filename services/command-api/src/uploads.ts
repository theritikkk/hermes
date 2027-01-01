import { randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { AuthContext, RBACError, TenantIsolationError } from '@hermes/domain';

const MAX_BYTES = 10 * 1024 * 1024;
const URL_EXPIRES_SECONDS = 300;
const DEFAULT_DAILY_LIMIT = 20;

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  txt: 'text/plain',
  csv: 'text/csv',
};

const s3 = new S3Client({});
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export class InvalidUploadError extends Error {}
export class UploadLimitError extends Error {}

/**
 * Lets the caller's browser send one file straight to S3. The file's key contains
 * the new assetId, and a User can only register that key with that id, so every
 * file that is processed has been counted here first.
 */
export async function createUpload(auth: AuthContext, tenantId: string, fileName: unknown) {
  const Bucket = process.env.RAW_BUCKET;
  if (!Bucket) throw new Error('Missing RAW_BUCKET');

  const name = safeFileName(fileName);
  const contentType = CONTENT_TYPES[name.split('.').pop()!.toLowerCase()];
  if (!contentType) {
    throw new InvalidUploadError(
      `This file type is not supported. Use one of: ${Object.keys(CONTENT_TYPES).join(', ')}`,
    );
  }

  const remainingToday = await countUpload(auth, tenantId);

  const assetId = randomUUID();
  const s3Key = `${uploadPrefix(tenantId)}${assetId}/${name}`;
  // S3 itself refuses a file that breaks these conditions.
  const upload = await createPresignedPost(s3, {
    Bucket,
    Key: s3Key,
    Fields: { 'Content-Type': contentType },
    Conditions: [
      ['content-length-range', 1, MAX_BYTES],
      ['eq', '$Content-Type', contentType],
    ],
    Expires: URL_EXPIRES_SECONDS,
  });

  return { assetId, s3Key, upload, maxBytes: MAX_BYTES, remainingToday };
}

/** Throws unless the caller may have this file processed. */
export function enforceKeyAccess(
  auth: AuthContext,
  tenantId: string,
  assetId: string,
  s3Key: string,
): void {
  if (auth.roles.includes('Admin')) return;
  if (!s3Key.startsWith(uploadPrefix(tenantId))) {
    throw new TenantIsolationError('s3Key is outside the uploads of this tenant');
  }
  if (!isUnlimited(auth) && !s3Key.startsWith(`${uploadPrefix(tenantId)}${assetId}/`)) {
    throw new RBACError('assetId and s3Key must come from the same upload');
  }
}

const uploadPrefix = (tenantId: string) => `uploads/${tenantId}/`;

const isUnlimited = (auth: AuthContext) =>
  auth.roles.includes('Admin') || auth.roles.includes('Service');

function safeFileName(fileName: unknown): string {
  const name = typeof fileName === 'string' ? fileName.split(/[\\/]/).pop()! : '';
  if (!/[^.]\.[^.]+$/.test(name)) {
    throw new InvalidUploadError('fileName with an extension is required');
  }
  return name.replace(/[^\p{L}\p{M}\p{N}._ -]/gu, '_').slice(-120);
}

/** Counts one document and returns how many are left today (UTC). Undefined means no limit. */
export async function countUpload(auth: AuthContext, tenantId: string): Promise<number | undefined> {
  if (isUnlimited(auth)) return undefined;

  const limit = Number(process.env.DAILY_UPLOAD_LIMIT ?? DEFAULT_DAILY_LIMIT);
  const day = new Date().toISOString().slice(0, 10);
  try {
    const { Attributes } = await doc.send(
      new UpdateCommand({
        TableName: process.env.EVENT_STORE_TABLE!,
        Key: { PK: `QUOTA#${tenantId}#${auth.userId}`, SK: `UPLOADS#${day}` },
        UpdateExpression: 'SET itemType = :type, expiresAt = :expiresAt ADD uploads :one',
        ConditionExpression: 'attribute_not_exists(uploads) OR uploads < :limit',
        ExpressionAttributeValues: {
          ':type': 'QUOTA',
          ':expiresAt': Math.floor(Date.now() / 1000) + 2 * 86400,
          ':one': 1,
          ':limit': limit,
        },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return limit - Attributes!.uploads;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      throw new UploadLimitError(
        `You have reached the limit of ${limit} files per day. It resets at midnight UTC.`,
      );
    }
    throw err;
  }
}
