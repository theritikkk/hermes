/**
 * Step and compensation definitions, used by the command handlers to decide
 * when an execution is finished and what has to be rolled back (ADR-019).
 *
 * The execution order itself is owned by the Step Functions template in
 * workflows/templates. This only records what the write side needs to know.
 */
export type CompensationAction = 'delete-step-artifacts';

export interface StepDefinition {
  name: string;
  /** Omit for steps that leave nothing behind outside the event store. */
  compensation?: CompensationAction;
}

export interface WorkflowDefinition {
  name: string;
  version: number;
  steps: StepDefinition[];
  terminalStep: string;
}

const DOCUMENT_PIPELINE_V1: WorkflowDefinition = {
  name: 'document-pipeline',
  version: 1,
  steps: [
    { name: 'validate' },
    { name: 'ocr', compensation: 'delete-step-artifacts' },
    { name: 'classify' },
    { name: 'extract' },
  ],
  terminalStep: 'extract',
};

/**
 * Every WorkflowExecutionStarted event currently starts document-pipeline-v1
 * (infra/modules/eventbridge-sfn-target), whatever name or version the caller
 * sent, so v1 is the definition for every execution until routing by version
 * is added there.
 */
export function getWorkflowDefinition(_name: string, _version: number): WorkflowDefinition {
  return DOCUMENT_PIPELINE_V1;
}

export function compensationFor(
  definition: WorkflowDefinition,
  stepName: string,
): CompensationAction | undefined {
  return definition.steps.find((step) => step.name === stepName)?.compensation;
}
