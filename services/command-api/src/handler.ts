import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import {
  RegisterAssetCommand,
  RecordStepResultCommand,
  extractAuthContext,
  enforceTenantIsolation,
  enforceRBAC,
  ForeignExecutionError,
  TenantIsolationError,
  RBACError,
  UnauthenticatedError,
} from '@hermes/domain';
import { ConcurrencyError, DynamoEventStore, claimInvoice } from '@hermes/event-store';
import {
  ReplayRefusedError,
  ReviewRefusedError,
  handleRecordStepResult,
  handleRegisterAsset,
  handleReplayExecution,
  handleRequestDelivery,
  handleReviewDocument,
} from '@hermes/command-handlers';
import { createLogger } from '@hermes/observability';
import { DeadLetterError, listDeadLetters, purgeDeadLetter, redriveDeadLetter } from './dlq';
import { copyArtifacts } from './replay';
import {
  InvalidUploadError,
  UploadLimitError,
  countUpload,
  createUpload,
  enforceKeyAccess,
} from './uploads';

const REPLAY_REFUSED_STATUS = { not_found: 404, not_finished: 409, unknown_step: 400 };
const REVIEW_REFUSED_STATUS = { not_found: 404, conflict: 409, invalid: 400 };

const eventStore = new DynamoEventStore(process.env.EVENT_STORE_TABLE!);

function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  let log = createLogger({ service: 'command-api', correlationId: randomUUID() });

  try {
    const auth = extractAuthContext(event);
    log = createLogger({
      service: 'command-api',
      correlationId: randomUUID(),
      tenantId: auth.tenantId,
      userId: auth.userId,
    });

    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // -----------------------------------------------------------------
    // 0. POST /uploads (permission to send one file to S3)
    // -----------------------------------------------------------------
    if (method === 'POST' && path === '/uploads') {
      enforceRBAC(auth, 'User');

      const body = JSON.parse(event.body ?? '{}');
      const effectiveTenantId = enforceTenantIsolation(auth, body.tenantId);
      const upload = await createUpload(auth, effectiveTenantId, body.fileName);
      log.info('upload prepared', { assetId: upload.assetId });
      return json(201, upload);
    }

    // -----------------------------------------------------------------
    // 1. POST /assets (RegisterAsset command)
    // -----------------------------------------------------------------
    if (method === 'POST' && path === '/assets') {
      // User or Admin role required
      enforceRBAC(auth, 'User');

      const body = JSON.parse(event.body ?? '{}');
      const effectiveTenantId = enforceTenantIsolation(auth, body.tenantId);

      const command: RegisterAssetCommand = {
        commandType: 'RegisterAsset',
        tenantId: effectiveTenantId,
        assetId: body.assetId ?? randomUUID(),
        s3Key: body.s3Key,
        contentType: body.contentType ?? 'application/octet-stream',
        workflowName: body.workflowName,
        workflowVersion: body.workflowVersion,
        clientRequestId: body.clientRequestId,
        requestedBy: auth.userId,
      };

      if (!command.s3Key) {
        return json(400, { error: 's3Key is required' });
      }
      enforceKeyAccess(auth, effectiveTenantId, command.assetId, command.s3Key);

      const result = await handleRegisterAsset(command, { eventStore });
      log.info('RegisterAsset command accepted', {
        executionId: result.executionId,
        tenantId: command.tenantId,
        roles: auth.roles,
      });

      return json(202, result);
    }

    // -----------------------------------------------------------------
    // 2. POST /step-results (RecordStepResult command)
    // -----------------------------------------------------------------
    if (method === 'POST' && path === '/step-results') {
      // Service or Admin role required
      enforceRBAC(auth, 'Service');

      const body = JSON.parse(event.body ?? '{}');
      const effectiveTenantId = enforceTenantIsolation(auth, body.tenantId);

      const command: RecordStepResultCommand = {
        commandType: 'RecordStepResult',
        tenantId: effectiveTenantId,
        executionId: body.executionId,
        stepName: body.stepName,
        status: body.status ?? 'completed',
        output: body.output,
        error: body.error,
        retryable: body.retryable,
      };

      if (!command.executionId || !command.stepName) {
        return json(400, { error: 'executionId and stepName are required' });
      }

      const result = await handleRecordStepResult(command, { eventStore });
      log.info('RecordStepResult command accepted', {
        executionId: command.executionId,
        tenantId: command.tenantId,
        stepName: command.stepName,
      });

      return json(202, result);
    }

    // -----------------------------------------------------------------
    // 3. POST /executions/{executionId}/replay (process the document again)
    // -----------------------------------------------------------------
    const replayOf = path.match(/^\/executions\/([^/]+)\/replay$/)?.[1];
    if (method === 'POST' && replayOf) {
      enforceRBAC(auth, 'User');

      const body = JSON.parse(event.body ?? '{}');
      const effectiveTenantId = enforceTenantIsolation(auth, body.tenantId);

      const result = await handleReplayExecution(
        {
          commandType: 'ReplayExecution',
          tenantId: effectiveTenantId,
          executionId: replayOf,
          fromStep: body.fromStep,
          reason: body.reason,
          requestedBy: auth.userId,
        },
        {
          eventStore,
          prepare: async (plan) => {
            // Reading a document again costs as much as reading a new one.
            await countUpload(auth, effectiveTenantId);
            await copyArtifacts(plan);
          },
        },
      );
      log.info('replay accepted', { replayOf, executionId: result.executionId });
      return json(202, result);
    }

    // -----------------------------------------------------------------
    // 4. POST /executions/{executionId}/review (approve or reject an invoice)
    //    POST /executions/{executionId}/deliveries (send an approved one again)
    // -----------------------------------------------------------------
    const [, reviewed, action] = path.match(/^\/executions\/([^/]+)\/(review|deliveries)$/) ?? [];
    if (method === 'POST' && reviewed) {
      enforceRBAC(auth, 'User');

      const body = JSON.parse(event.body ?? '{}');
      const target = {
        tenantId: enforceTenantIsolation(auth, body.tenantId),
        executionId: reviewed,
      };
      if (action === 'deliveries') {
        await handleRequestDelivery(
          { commandType: 'RequestDelivery', ...target, requestedBy: auth.userId },
          { eventStore },
        );
        return json(202, { executionId: reviewed });
      }

      const { decision, fields, reason } = body;
      if (decision !== 'approved' && decision !== 'rejected') {
        return json(400, { error: 'decision must be approved or rejected' });
      }
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
        return json(400, { error: 'reason must be a text of up to 500 characters' });
      }
      await handleReviewDocument(
        { commandType: 'ReviewDocument', ...target, decision, fields, reason, reviewedBy: auth.userId },
        { eventStore, claimInvoice },
      );
      log.info('invoice reviewed', { executionId: reviewed, decision });
      return json(202, { executionId: reviewed, decision });
    }

    // -----------------------------------------------------------------
    // 5. /dlq: messages that ran out of retries (operators only)
    // -----------------------------------------------------------------
    if (path === '/dlq' || path.startsWith('/dlq/')) {
      enforceRBAC(auth, 'Admin');
      const [, , id, operation] = path.split('/');

      if (method === 'GET' && !id) {
        return json(200, await listDeadLetters(event.queryStringParameters?.maxMessages));
      }
      if (method === 'POST' && id && operation === 'redrive') {
        const result = await redriveDeadLetter(id, auth.userId);
        log.info('dead letter sent again', { messageId: id });
        return json(200, result);
      }
      if (method === 'DELETE' && id && !operation) {
        const { reason } = JSON.parse(event.body ?? '{}');
        const result = await purgeDeadLetter(id, auth.userId, reason);
        log.warn('dead letter discarded', { messageId: id, reason });
        return json(200, result);
      }
    }

    return json(404, { error: 'not found' });
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      return json(401, { error: err.message });
    }

    if (err instanceof SyntaxError) {
      return json(400, { error: 'request body is not valid JSON' });
    }

    if (err instanceof InvalidUploadError) {
      return json(400, { error: err.message });
    }

    if (err instanceof ReplayRefusedError) {
      return json(REPLAY_REFUSED_STATUS[err.reason], { error: err.message });
    }

    if (err instanceof ReviewRefusedError) {
      return json(REVIEW_REFUSED_STATUS[err.reason], { error: err.message });
    }

    if (err instanceof DeadLetterError) {
      return json(err.statusCode, { error: err.message });
    }

    if (err instanceof UploadLimitError) {
      log.warn('daily upload limit reached');
      return json(429, { error: err.message });
    }

    if (err instanceof ConcurrencyError) {
      log.warn('command lost a write race', { error: err.message });
      return json(409, { error: 'the resource was modified at the same time, please retry' });
    }

    if (err instanceof ForeignExecutionError) {
      log.warn('execution of another tenant requested');
      return json(404, { error: err.message });
    }

    if (err instanceof TenantIsolationError || err instanceof RBACError) {
      log.warn('authorization check failed', { error: err.message });
      return json(403, { error: err.message });
    }

    log.error('command execution failed', err);
    return json(500, { error: 'internal error' });
  }
}
