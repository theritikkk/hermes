import {
  AssetAggregate,
  DeliveryRecordedPayload,
  DocumentReviewedPayload,
  EventEnvelope,
  EventTypes,
  WorkflowExecutionAggregate,
} from './index';

/**
 * Pure reducers for the two aggregates. They live in the domain package so the
 * command handlers and snapshot-trigger fold events the same way: a snapshot is
 * only usable if it was built by the reducer that later resumes from it.
 */

/**
 * Bump this when the shape of a reducer's state changes. Snapshots carry the
 * version they were taken with, and the loader ignores any other version and
 * falls back to the full stream.
 */
export const SNAPSHOT_SCHEMA_VERSION = 2;

export function initialWorkflowExecution(
  executionId: string,
  tenantId: string,
  workflowName = 'document-pipeline',
  workflowVersion = 1,
): WorkflowExecutionAggregate {
  return {
    executionId,
    tenantId,
    workflowName,
    workflowVersion,
    assetId: '',
    s3Key: '',
    status: 'PENDING',
    steps: {},
    completedStepOrder: [],
    compensation: { triggered: [], completed: [] },
    version: 0,
  };
}

export function applyWorkflowEvent(
  state: WorkflowExecutionAggregate,
  event: EventEnvelope,
): WorkflowExecutionAggregate {
  const next = { ...state, version: event.sequence };

  switch (event.eventType) {
    case EventTypes.WorkflowExecutionStarted: {
      const payload = event.payload as {
        workflowName?: string;
        workflowVersion?: number;
        assetId?: string;
        s3Key?: string;
      };
      return {
        ...next,
        tenantId: event.tenantId ?? state.tenantId,
        workflowName: payload.workflowName ?? state.workflowName,
        workflowVersion: payload.workflowVersion ?? state.workflowVersion,
        assetId: payload.assetId ?? state.assetId,
        s3Key: payload.s3Key ?? state.s3Key,
        status: 'RUNNING',
      };
    }
    case EventTypes.StepCompleted: {
      const { stepName, output } = event.payload as {
        stepName: string;
        output: Record<string, unknown>;
      };
      return {
        ...next,
        steps: {
          ...state.steps,
          [stepName]: {
            stepName,
            status: 'completed',
            output,
            completedAt: event.occurredAt,
            sequence: event.sequence,
          },
        },
        completedStepOrder: state.completedStepOrder.includes(stepName)
          ? state.completedStepOrder
          : [...state.completedStepOrder, stepName],
      };
    }
    case EventTypes.StepFailed: {
      const { stepName, error } = event.payload as { stepName: string; error: string };
      return {
        ...next,
        steps: {
          ...state.steps,
          [stepName]: {
            stepName,
            status: 'failed',
            error,
            completedAt: event.occurredAt,
            sequence: event.sequence,
          },
        },
      };
    }
    case EventTypes.WorkflowExecutionCompleted:
      return { ...next, status: 'COMPLETED' };
    case EventTypes.WorkflowExecutionFailed:
      return { ...next, status: 'FAILED' };
    case EventTypes.CompensationTriggered:
      return {
        ...next,
        compensation: {
          ...state.compensation,
          triggered: addOnce(state.compensation.triggered, event.payload.stepName as string),
        },
      };
    case EventTypes.CompensationCompleted:
      return {
        ...next,
        compensation: {
          ...state.compensation,
          completed: addOnce(state.compensation.completed, event.payload.stepName as string),
        },
      };
    case EventTypes.DocumentReviewed: {
      const { decision, invoice } = event.payload as unknown as DocumentReviewedPayload;
      return { ...next, review: { decision, invoice } };
    }
    case EventTypes.DeliveryRequested:
      return { ...next, delivery: { status: 'requested' } };
    case EventTypes.DeliveryRecorded: {
      const { status } = event.payload as unknown as DeliveryRecordedPayload;
      return { ...next, delivery: { status } };
    }
    default:
      return next;
  }
}

export function applyAssetEvent(state: AssetAggregate, event: EventEnvelope): AssetAggregate {
  if (event.eventType === EventTypes.AssetRegistered) {
    return {
      ...state,
      tenantId: event.tenantId ?? state.tenantId,
      registered: true,
      executionId: (event.payload.executionId as string | undefined) ?? state.executionId,
      version: event.sequence,
    };
  }
  return state;
}

function addOnce(list: string[], value: string): string[] {
  return list.includes(value) ? list : [...list, value];
}
