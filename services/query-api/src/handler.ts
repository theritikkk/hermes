import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  extractedTextKey,
  extractAuthContext,
  enforceTenantIsolation,
  enforceRBAC,
  TenantIsolationError,
  RBACError,
  UnauthenticatedError,
} from '@hermes/domain';
import { createLogger } from '@hermes/observability';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

const PAGE_SIZE = 25;

function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  let log = createLogger({ service: 'query-api' });
  const path = event.rawPath;

  try {
    const auth = extractAuthContext(event);
    log = createLogger({ service: 'query-api', tenantId: auth.tenantId, userId: auth.userId });

    // Enforce base read access (User, Admin, or Service role required)
    enforceRBAC(auth, 'User');

    // Extract requested tenantId if present in path, and enforce strict tenant isolation
    const requestedTenantId = event.pathParameters?.tenantId;
    const effectiveTenantId = enforceTenantIsolation(auth, requestedTenantId);

    log.info('processing query request', { path, roles: auth.roles, effectiveTenantId });

    // -----------------------------------------------------------------
    // 0. GET /executions?before=<startedAt> (newest first)
    // -----------------------------------------------------------------
    if (path === '/executions') {
      const before = event.queryStringParameters?.before;
      const result = await doc.send(new QueryCommand({
        TableName: process.env.EXECUTION_READ_MODEL_TABLE!,
        IndexName: 'ByStartedAt',
        KeyConditionExpression: before ? 'PK = :pk AND startedAt < :before' : 'PK = :pk',
        ExpressionAttributeValues: {
          ':pk': `TENANT#${effectiveTenantId}`,
          ...(before && { ':before': before }),
        },
        ScanIndexForward: false,
        Limit: PAGE_SIZE,
      }));

      const executions = result.Items ?? [];
      return json(200, {
        executions,
        // Pass this as ?before= to get the next page.
        ...(result.LastEvaluatedKey && { nextBefore: executions.at(-1)?.startedAt }),
      });
    }

    // -----------------------------------------------------------------
    // 1. GET /executions/{executionId} and /executions/{executionId}/text
    // -----------------------------------------------------------------
    if (path.startsWith('/executions/')) {
      const executionId = event.pathParameters?.executionId;
      if (!executionId) return json(400, { error: 'executionId required' });

      const result = await doc.send(new GetCommand({
        TableName: process.env.EXECUTION_READ_MODEL_TABLE!,
        Key: {
          PK: `TENANT#${effectiveTenantId}`,
          SK: `EXEC#${executionId}`,
        },
      }));

      if (!result.Item) return json(404, { error: 'execution not found' });

      if (path.endsWith('/text')) {
        const text = await extractedText(effectiveTenantId, executionId);
        if (text === undefined) return json(404, { error: 'no text has been extracted' });
        return json(200, { executionId, text });
      }
      return json(200, result.Item);
    }

    // -----------------------------------------------------------------
    // 2. GET /assets/{assetId}
    // -----------------------------------------------------------------
    if (path.startsWith('/assets/')) {
      const assetId = event.pathParameters?.assetId;
      if (!assetId) return json(400, { error: 'assetId required' });

      const result = await doc.send(new GetCommand({
        TableName: process.env.ASSET_READ_MODEL_TABLE!,
        Key: {
          PK: `TENANT#${effectiveTenantId}`,
          SK: `ASSET#${assetId}`,
        },
      }));

      if (!result.Item) return json(404, { error: 'asset not found' });
      return json(200, result.Item);
    }

    // -----------------------------------------------------------------
    // 3. GET /workflows/{workflowName}
    // -----------------------------------------------------------------
    if (path.startsWith('/workflows/')) {
      const workflowName = event.pathParameters?.workflowName;
      if (!workflowName) return json(400, { error: 'workflowName required' });

      const result = await doc.send(new QueryCommand({
        TableName: process.env.WORKFLOW_READ_MODEL_TABLE!,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
        ExpressionAttributeValues: {
          ':pk': `TENANT#${effectiveTenantId}`,
          ':skPrefix': `WF#${workflowName}`,
        },
        ScanIndexForward: false,
        Limit: 50,
      }));

      return json(200, { workflowName, executions: result.Items ?? [] });
    }

    // -----------------------------------------------------------------
    // 4. GET /tenants/{tenantId}/metrics
    // -----------------------------------------------------------------
    if (path.endsWith('/metrics')) {
      const result = await doc.send(new QueryCommand({
        TableName: process.env.METRICS_READ_MODEL_TABLE!,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: {
          ':pk': `TENANT#${effectiveTenantId}#METRICS`,
        },
        ScanIndexForward: false,
        Limit: 30,
      }));

      return json(200, { tenantId: effectiveTenantId, metrics: result.Items ?? [] });
    }

    // -----------------------------------------------------------------
    // 5. GET /tenants/{tenantId}/audit
    // -----------------------------------------------------------------
    if (path.endsWith('/audit')) {
      // Audit trail requires Admin or Service role
      enforceRBAC(auth, 'Admin');

      const result = await doc.send(new QueryCommand({
        TableName: process.env.AUDIT_READ_MODEL_TABLE!,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
        ExpressionAttributeValues: {
          ':pk': `TENANT#${effectiveTenantId}`,
          ':skPrefix': 'AUDIT#',
        },
        ScanIndexForward: false,
        Limit: 100,
      }));

      return json(200, { tenantId: effectiveTenantId, auditLog: result.Items ?? [] });
    }

    // -----------------------------------------------------------------
    // 6. GET /tenants/{tenantId}
    // -----------------------------------------------------------------
    if (path.startsWith('/tenants/')) {
      const result = await doc.send(new GetCommand({
        TableName: process.env.TENANT_READ_MODEL_TABLE!,
        Key: {
          PK: `TENANT#${effectiveTenantId}`,
          SK: 'PROFILE',
        },
      }));

      if (!result.Item) {
        return json(200, { tenantId: effectiveTenantId, status: 'ACTIVE', note: 'No recorded profile activity yet' });
      }
      return json(200, result.Item);
    }

    return json(404, { error: 'route not found' });
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      return json(401, { error: err.message });
    }

    if (err instanceof TenantIsolationError || err instanceof RBACError) {
      log.warn('authorization check failed', { error: err.message });
      return json(403, { error: err.message });
    }

    log.error('query failed', err);
    return json(500, { error: 'internal error' });
  }
}

/** The text the ocr step wrote, or undefined if it has not run or was rolled back. */
async function extractedText(tenantId: string, executionId: string): Promise<string | undefined> {
  try {
    const { Body } = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.ARTIFACT_BUCKET!,
        Key: extractedTextKey(tenantId, executionId),
      }),
    );
    return await Body!.transformToString();
  } catch (err) {
    if ((err as Error).name === 'NoSuchKey') return undefined;
    throw err;
  }
}
