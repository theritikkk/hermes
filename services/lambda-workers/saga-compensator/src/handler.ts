/**
 * saga-compensator (ADR-019)
 *
 * Called in two ways:
 *
 *  1. By Step Functions, from the CompensateSaga state, when a step has used up
 *     its retries. Records WorkflowExecutionFailed and triggers the rollback of
 *     the last completed step.
 *  2. By EventBridge, for each CompensationTriggered event. Rolls that step back
 *     and records CompensationCompleted, which triggers the step before it.
 *
 * So steps are undone one at a time, in reverse order of completion. A failing
 * action is retried by Lambda and then lands in the DLQ. Redriving it resumes the
 * rollback where it stopped.
 */
import type { EventBridgeEvent } from 'aws-lambda';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  CompensationAction,
  CompensationTriggeredPayload,
  EventEnvelope,
  artifactPrefix,
} from '@hermes/domain';
import { DynamoEventStore } from '@hermes/event-store';
import {
  CompensationRunner,
  handleCompensateStep,
  handleFailExecution,
} from '@hermes/command-handlers';
import { createLogger } from '@hermes/observability';

const s3 = new S3Client({});

interface FailedExecutionInput {
  executionId: string;
  tenantId: string;
  reason?: string;
}

type CompensationEvent = EventBridgeEvent<
  'CompensationTriggered',
  EventEnvelope<CompensationTriggeredPayload>
>;

export const handler = async (event: FailedExecutionInput | CompensationEvent) => {
  const eventStore = new DynamoEventStore(process.env.EVENT_STORE_TABLE!);

  if ('detail' in event) {
    const { tenantId, correlationId, payload } = event.detail;
    const log = createLogger({ service: 'saga-compensator', tenantId, executionId: correlationId });
    const result = await handleCompensateStep(
      {
        commandType: 'CompensateStep',
        tenantId,
        executionId: payload.executionId,
        stepName: payload.stepName,
      },
      { eventStore, run },
    );
    const compensated = result.events.length > 0;
    log.info(compensated ? 'step compensated' : 'step already compensated', {
      stepName: payload.stepName,
    });
    if (compensated) emitCompensationMetric();
    return { compensated };
  }

  const { executionId, tenantId, reason } = event;
  if (!executionId || !tenantId) throw new Error('executionId and tenantId are required');

  const log = createLogger({ service: 'saga-compensator', tenantId, executionId });
  const result = await handleFailExecution(
    { commandType: 'FailExecution', tenantId, executionId, reason: reason ?? 'workflow failed' },
    { eventStore },
  );
  const triggered = result.events.some((e) => e.eventType === 'CompensationTriggered');
  log.warn('execution failed', { compensationTriggered: triggered });
  return { executionId, compensationTriggered: triggered };
};

const actions: Record<CompensationAction, CompensationRunner> = {
  'delete-step-artifacts': deleteStepArtifacts,
};

const run: CompensationRunner = (input) => actions[input.action](input);

/**
 * Deletes what a step wrote to S3. The prefix is built here rather than taken from
 * the step's output, so a bad output cannot delete anything else.
 *
 * Deleting an empty prefix does nothing, which makes a repeat harmless.
 */
async function deleteStepArtifacts({
  tenantId,
  executionId,
  stepName,
}: Parameters<CompensationRunner>[0]): Promise<Record<string, unknown>> {
  const Bucket = process.env.ARTIFACT_BUCKET;
  if (!Bucket) throw new Error('Missing ARTIFACT_BUCKET');

  const Prefix = artifactPrefix(tenantId, executionId, stepName);
  let deleted = 0;

  for (;;) {
    // Always lists from the start, because the previous page is gone by now.
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix }));
    const Objects = (page.Contents ?? []).map(({ Key }) => ({ Key: Key! }));
    if (Objects.length === 0) return { deletedObjects: deleted };

    const result = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }));
    if (result.Errors?.length) {
      throw new Error(`Could not delete ${result.Errors.length} objects under ${Prefix}`);
    }
    deleted += Objects.length;
  }
}

function emitCompensationMetric(): void {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'Hermes/Saga',
            Dimensions: [[]],
            Metrics: [{ Name: 'SagaStepCompensated', Unit: 'Count' }],
          },
        ],
      },
      service: 'saga-compensator',
      SagaStepCompensated: 1,
    }),
  );
}
