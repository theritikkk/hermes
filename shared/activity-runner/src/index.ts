import { DynamoEventStore } from '@hermes/event-store';
import { handleRecordStepResult } from '@hermes/command-handlers';
import {
  DEFAULT_TENANT_ID,
  applyWorkflowEvent,
  idempotencyKey,
  initialWorkflowExecution,
} from '@hermes/domain';
import { logInfo, logError } from '@hermes/observability';

export interface ActivityInput {
  executionId: string;
  tenantId?: string;
  stepName: string;
  s3Key?: string;
  priorOutput?: Record<string, unknown>;
  /** What the validate step found out about the file. */
  document?: { detectedType?: string; pageCount?: number };
}

/**
 * Throw this when running the step again cannot help, such as for a damaged file.
 * The workflow templates do not retry an error with this name.
 */
export class NonRetryableError extends Error {
  readonly name = 'NonRetryableError';
}

export type ActivityFn = (input: ActivityInput) => Promise<Record<string, unknown>>;

/**
 * Runs one workflow step and records the outcome in the event store.
 *
 * A step that already completed is not run again: its recorded output is
 * returned (ADR-008). That covers Step Functions retries, and a second state
 * machine started by a duplicate delivery of WorkflowExecutionStarted.
 */
export async function runActivity(
  stepName: string,
  input: ActivityInput,
  execute: ActivityFn,
): Promise<Record<string, unknown>> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  const { executionId } = input;
  const ctx = {
    service: `activity-${stepName}`,
    correlationId: executionId,
    executionId,
    tenantId,
  };

  const eventStore = new DynamoEventStore(process.env.EVENT_STORE_TABLE!);
  const record = (result: {
    status: 'completed' | 'failed';
    output?: Record<string, unknown>;
    error?: string;
    retryable?: boolean;
  }) =>
    handleRecordStepResult(
      { commandType: 'RecordStepResult', tenantId, executionId, stepName, ...result },
      { eventStore },
    );

  const execution = await eventStore.loadAggregate(
    'WorkflowExecution',
    executionId,
    initialWorkflowExecution(executionId, tenantId),
    applyWorkflowEvent,
  );
  const previous = execution.steps[stepName];
  if (previous?.status === 'completed') {
    logInfo('activity already completed, returning recorded output', ctx);
    return previous.output ?? {};
  }

  logInfo('activity started', ctx, { idempotencyKey: idempotencyKey(executionId, stepName) });

  let output: Record<string, unknown>;
  try {
    output = await execute({ ...input, tenantId, stepName });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // For a retryable error Step Functions decides when to give up. It then calls
    // saga-compensator, which records WorkflowExecutionFailed.
    await record({
      status: 'failed',
      error: message,
      retryable: !(err instanceof NonRetryableError),
    });
    logError('activity failed', ctx, { error: message });
    throw err;
  }

  // Outside the try: a store error here is not a failure of the step itself.
  await record({ status: 'completed', output });
  logInfo('activity completed', ctx);
  return output;
}
