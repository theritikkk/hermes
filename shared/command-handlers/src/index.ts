import { randomUUID } from 'node:crypto';
import {
  RegisterAssetCommand,
  RecordStepResultCommand,
  FailExecutionCommand,
  CompensateStepCommand,
  ReplayExecutionCommand,
  ReviewDocumentCommand,
  RequestDeliveryCommand,
  RecordDeliveryCommand,
  Correction,
  INVOICE_FIELDS,
  InvoiceField,
  CompensationAction,
  EventTypes,
  WorkflowExecutionAggregate,
  WorkflowDefinition,
  AssetAggregate,
  EventEnvelope,
  DEFAULT_TENANT_ID,
  ForeignExecutionError,
  TenantIsolationError,
  applyAssetEvent,
  applyWorkflowEvent,
  blockingChecks,
  compensationFor,
  getWorkflowDefinition,
  initialWorkflowExecution,
  invoiceKey,
  toInvoiceRecord,
} from '@hermes/domain';
import {
  AppendEventInput,
  ConcurrencyError,
  EventStore,
  correlationGroupId,
  currentEventVersion,
} from '@hermes/event-store';

const DOCUMENT_PIPELINE = 'document-pipeline';
const DOCUMENT_PIPELINE_VERSION = 1;
const MAX_ATTEMPTS = 3;

export interface CommandResult {
  accepted: true;
  aggregateId: string;
  executionId?: string;
  events: EventEnvelope[];
}

/**
 * Handlers only write to the event store. They do not publish: every event row
 * is also its own outbox entry, and the table's stream takes it to EventBridge
 * (ADR-016). Publishing here as well would bring back the dual write.
 */
export interface CommandHandlerDeps {
  eventStore: EventStore;
}

export async function handleRegisterAsset(
  command: RegisterAssetCommand,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  const tenantId = command.tenantId || DEFAULT_TENANT_ID;
  const workflowName = command.workflowName ?? DOCUMENT_PIPELINE;
  const workflowVersion = command.workflowVersion ?? DOCUMENT_PIPELINE_VERSION;

  return retryOnConflict(async () => {
    const asset = await deps.eventStore.loadAggregate<AssetAggregate>(
      'Asset',
      command.assetId,
      {
        assetId: command.assetId,
        tenantId,
        s3Key: command.s3Key,
        contentType: command.contentType,
        workflowName,
        workflowVersion,
        registered: false,
        version: 0,
      },
      applyAssetEvent,
    );
    assertSameTenant(asset, tenantId);

    if (asset.registered) {
      return {
        accepted: true,
        aggregateId: command.assetId,
        executionId: asset.executionId,
        events: [],
      };
    }

    const executionId = randomUUID();

    // One transaction: an asset can never be registered without the execution
    // that processes it. EventBridge starts Step Functions from the second event
    // (infra/modules/eventbridge-sfn-target).
    const events = await deps.eventStore.appendAll([
      {
        aggregateType: 'Asset',
        aggregateId: command.assetId,
        tenantId,
        correlationId: command.assetId,
        eventType: EventTypes.AssetRegistered,
        eventVersion: currentEventVersion(EventTypes.AssetRegistered),
        payload: {
          assetId: command.assetId,
          s3Key: command.s3Key,
          contentType: command.contentType,
          workflowName,
          workflowVersion,
          executionId,
          requestedBy: command.requestedBy,
        },
        expectedVersion: asset.version,
      },
      {
        aggregateType: 'WorkflowExecution',
        aggregateId: executionId,
        tenantId,
        correlationId: executionId,
        eventType: EventTypes.WorkflowExecutionStarted,
        eventVersion: currentEventVersion(EventTypes.WorkflowExecutionStarted),
        payload: {
          ...startedPayload(executionId, {
            workflowName,
            workflowVersion,
            assetId: command.assetId,
            s3Key: command.s3Key,
          }),
          requestedBy: command.requestedBy,
        },
        expectedVersion: 0,
      },
    ]);

    return { accepted: true, aggregateId: command.assetId, executionId, events };
  });
}

export async function handleRecordStepResult(
  command: RecordStepResultCommand,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  return retryOnConflict(async () => {
    const execution = await loadExecution(command, deps);

    if (execution.steps[command.stepName]?.status === 'completed') {
      return unchanged(execution);
    }

    const { stepName } = command;
    const append = appender(execution);

    if (command.status === 'failed') {
      const error = command.error ?? 'unknown error';
      append(EventTypes.StepFailed, {
        stepName,
        error,
        retryable: command.retryable ?? false,
      });
      if (!command.retryable) {
        appendFailure(append, execution, command.error ?? 'step failed', stepName);
      }
    } else {
      append(EventTypes.StepCompleted, { stepName, output: command.output ?? {} });

      const definition = getWorkflowDefinition(execution.workflowName, execution.workflowVersion);
      if (stepName === definition.terminalStep) {
        append(EventTypes.WorkflowExecutionCompleted, {
          workflowName: execution.workflowName,
          output: command.output ?? {},
        });
      }
    }

    return commit(execution, append, deps);
  });
}

/**
 * Marks an execution as failed once Step Functions has used up its retries, and
 * starts the rollback. Safe to call again: a finished execution is left alone.
 */
export async function handleFailExecution(
  command: FailExecutionCommand,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  return retryOnConflict(async () => {
    const execution = await loadExecution(command, deps);
    if (execution.status === 'COMPLETED' || execution.status === 'FAILED') {
      return unchanged(execution);
    }

    const failedStep = Object.values(execution.steps).find((step) => step.status === 'failed');
    const append = appender(execution);
    appendFailure(append, execution, failedStep?.error ?? command.reason, failedStep?.stepName);
    return commit(execution, append, deps);
  });
}

export type CompensationRunner = (input: {
  action: CompensationAction;
  tenantId: string;
  executionId: string;
  stepName: string;
}) => Promise<Record<string, unknown>>;

/**
 * Rolls back one step and asks for the next one. Only one step is outstanding at
 * a time, which is what keeps the order last-in, first-out: EventBridge does not
 * preserve the order of events published together.
 *
 * If `run` throws, nothing is recorded and the event is retried, then parked in
 * the DLQ. A redrive continues the rollback from the same step.
 */
export async function handleCompensateStep(
  command: CompensateStepCommand,
  deps: CommandHandlerDeps & { run: CompensationRunner },
): Promise<CommandResult> {
  const { tenantId, executionId, stepName } = command;

  const before = await loadExecution(command, deps);
  if (isSettled(before, stepName)) return unchanged(before);

  const definition = getWorkflowDefinition(before.workflowName, before.workflowVersion);
  const action = compensationFor(definition, stepName);
  if (!action) throw new Error(`Step ${stepName} has no compensation defined`);

  const result = await deps.run({ action, tenantId, executionId, stepName });

  return retryOnConflict(async () => {
    const execution = await loadExecution(command, deps);
    if (isSettled(execution, stepName)) return unchanged(execution);

    const remaining = pendingCompensations(execution).filter((name) => name !== stepName);
    const append = appender(execution);
    append(EventTypes.CompensationCompleted, {
      stepName,
      action,
      remaining: remaining.length,
      result,
    });
    if (remaining.length > 0) {
      appendCompensation(append, execution, remaining[0], `rollback after ${stepName}`);
    }
    return commit(execution, append, deps);
  });
}

export class ReplayRefusedError extends Error {
  constructor(
    readonly reason: 'not_found' | 'not_finished' | 'unknown_step',
    message: string,
  ) {
    super(message);
  }
}

export interface ReplayPlan {
  tenantId: string;
  sourceExecutionId: string;
  executionId: string;
  /** Steps whose output is taken over, so that they are not run or paid for again. */
  reusedSteps: string[];
}

/**
 * Processes a document again as a new execution, and leaves the history of the
 * first one as it is.
 *
 * The new stream begins with the outputs of the steps before `fromStep`. The
 * workflow then runs as always, and runActivity() returns a recorded output
 * instead of doing the step.
 *
 * `prepare` is called once the replay is known to be possible and before it is
 * stored. It has to give the new execution its own copy of the files that the
 * reused steps wrote, because a rollback deletes them by execution.
 */
export async function handleReplayExecution(
  command: ReplayExecutionCommand,
  deps: CommandHandlerDeps & { prepare: (plan: ReplayPlan) => Promise<void> },
): Promise<CommandResult> {
  const source = await loadExecution(command, deps);
  if (source.version === 0) {
    throw new ReplayRefusedError('not_found', 'execution not found');
  }
  if (source.status !== 'COMPLETED' && source.status !== 'FAILED') {
    throw new ReplayRefusedError('not_finished', 'this execution is still running');
  }

  const definition = getWorkflowDefinition(source.workflowName, source.workflowVersion);
  const reusedSteps = reusableSteps(source, definition, command.fromStep);
  const executionId = randomUUID();
  await deps.prepare({
    tenantId: source.tenantId,
    sourceExecutionId: source.executionId,
    executionId,
    reusedSteps,
  });

  const append = appender(
    initialWorkflowExecution(executionId, source.tenantId, source.workflowName, source.workflowVersion),
  );
  append(EventTypes.WorkflowExecutionStarted, {
    ...startedPayload(executionId, source),
    replayOf: source.executionId,
    replayFromStep: definition.steps[reusedSteps.length].name,
    replayReason: command.reason,
    requestedBy: command.requestedBy,
  });
  for (const stepName of reusedSteps) {
    append(EventTypes.StepCompleted, {
      stepName,
      output: source.steps[stepName].output ?? {},
      reusedFrom: source.executionId,
    });
  }
  const events = await deps.eventStore.appendAll(append.inputs);
  return { accepted: true, aggregateId: executionId, executionId, events };
}

/** The steps before `fromStep`, up to the first one that has no result to take over. */
function reusableSteps(
  source: WorkflowExecutionAggregate,
  definition: WorkflowDefinition,
  fromStep = definition.steps.find(({ name }) => source.steps[name]?.status === 'failed')?.name ??
    definition.steps[0].name,
): string[] {
  const names = definition.steps.map((step) => step.name);
  if (!names.includes(fromStep)) {
    throw new ReplayRefusedError('unknown_step', `fromStep must be one of: ${names.join(', ')}`);
  }
  const before = names.slice(0, names.indexOf(fromStep));
  const missing = before.findIndex(
    (name) =>
      source.steps[name]?.status !== 'completed' ||
      // The rollback of a failed execution deletes what these steps wrote.
      (source.status === 'FAILED' && compensationFor(definition, name)),
  );
  return missing === -1 ? before : before.slice(0, missing);
}

export class ReviewRefusedError extends Error {
  constructor(
    readonly reason: 'not_found' | 'invalid' | 'conflict',
    message: string,
  ) {
    super(message);
  }
}

/** Reserves an invoice for one document. Returns the document that already has it, if any. */
export type ClaimInvoice = (input: {
  tenantId: string;
  key: string;
  executionId: string;
  s3Key: string;
}) => Promise<{ executionId: string; fileName: string } | undefined>;

/**
 * Records a person's decision about an invoice. An approval also asks for the
 * delivery to other systems, in the same transaction, and is final because of that.
 *
 * Not retried after a conflict: someone else has just decided, and the caller has
 * to see that first.
 */
export async function handleReviewDocument(
  command: ReviewDocumentCommand,
  deps: CommandHandlerDeps & { claimInvoice: ClaimInvoice },
): Promise<CommandResult> {
  const execution = await loadExecution(command, deps);
  if (execution.version === 0) throw new ReviewRefusedError('not_found', 'execution not found');

  const output = execution.steps.extract?.output ?? {};
  if (execution.status !== 'COMPLETED' || !Array.isArray(output.fields)) {
    throw new ReviewRefusedError('conflict', 'This document has no invoice fields to review.');
  }
  const { decision, reason, reviewedBy } = command;
  if (execution.review?.decision === 'approved') {
    if (decision === 'approved') return unchanged(execution);
    throw new ReviewRefusedError('conflict', 'This invoice is already approved.');
  }

  const read = output.fields as InvoiceField[];
  const fields = command.fields === undefined ? read : parseFields(command.fields);
  const append = appender(execution);
  const review = { decision, reviewedBy, reason, fields, corrections: corrections(read, fields) };

  if (decision === 'rejected') {
    append(EventTypes.DocumentReviewed, review);
    return commit(execution, append, deps);
  }

  const problems = blockingChecks(output.classification as string, fields);
  if (problems.length > 0) {
    throw new ReviewRefusedError('invalid', problems.map((problem) => problem.message).join(' '));
  }
  const { tenantId, executionId, s3Key } = execution;
  const other = await deps.claimInvoice({ tenantId, key: invoiceKey(fields)!, executionId, s3Key });
  if (other) {
    throw new ReviewRefusedError('conflict', `The same invoice is already approved, from ${other.fileName}.`);
  }
  const invoice = toInvoiceRecord(fields);
  append(EventTypes.DocumentReviewed, { ...review, invoice });
  append(EventTypes.DeliveryRequested, {
    invoice, fileName: s3Key.split('/').pop(), requestedBy: reviewedBy,
  });
  return commit(execution, append, deps);
}

/** Asks for the delivery again. The connector skips an invoice that did arrive. */
export async function handleRequestDelivery(
  command: RequestDeliveryCommand,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  return retryOnConflict(async () => {
    const execution = await loadExecution(command, deps);
    if (execution.version === 0) throw new ReviewRefusedError('not_found', 'execution not found');
    if (!execution.review?.invoice) {
      throw new ReviewRefusedError('conflict', 'This invoice is not approved.');
    }
    if (execution.delivery?.status === 'delivered') return unchanged(execution);

    const append = appender(execution);
    append(EventTypes.DeliveryRequested, {
      invoice: execution.review.invoice,
      fileName: execution.s3Key.split('/').pop(),
      requestedBy: command.requestedBy,
    });
    return commit(execution, append, deps);
  });
}

export async function handleRecordDelivery(
  command: RecordDeliveryCommand,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  return retryOnConflict(async () => {
    const execution = await loadExecution(command, deps);
    const { target, status, reference, error } = command;
    // The event that asked for the delivery can arrive twice.
    if (execution.delivery?.status !== 'requested') return unchanged(execution);

    const append = appender(execution);
    append(EventTypes.DeliveryRecorded, { target, status, reference, error });
    return commit(execution, append, deps);
  });
}

const MAX_FIELDS = 40;
const MAX_FIELD_LENGTH = 300;

/** The fields a person sent, or a refusal. A field without a value counts as removed. */
function parseFields(input: unknown): InvoiceField[] {
  const text = (value: unknown) =>
    typeof value === 'string' && value.length <= MAX_FIELD_LENGTH ? value.trim() : undefined;
  if (!Array.isArray(input) || input.length > MAX_FIELDS) {
    throw new ReviewRefusedError('invalid', `fields must be a list of up to ${MAX_FIELDS} fields.`);
  }
  return input.flatMap((field): InvoiceField[] => {
    const name = INVOICE_FIELDS.find((known) => known === field?.name);
    const value = text(field?.value);
    if (!name || value === undefined) {
      throw new ReviewRefusedError('invalid', `Each field needs a known name and a text of up to ${MAX_FIELD_LENGTH} characters.`);
    }
    const label = text(field.label);
    return value ? [{ name, value, ...(label && { label }) }] : [];
  });
}

/** What the person changed, for the audit trail. */
function corrections(before: InvoiceField[], after: InvoiceField[]): Correction[] {
  const changes: Correction[] = [];
  for (const name of INVOICE_FIELDS) {
    const rest = after.filter((field) => field.name === name);
    for (const old of before.filter((field) => field.name === name)) {
      // Several taxes can have the same name, so the label counts too.
      const at = rest.findIndex((field) => field.label === old.label);
      const [match] = at === -1 ? [] : rest.splice(at, 1);
      if (match?.value !== old.value) {
        changes.push({ name, label: old.label, from: old.value, to: match?.value });
      }
    }
    changes.push(...rest.map(({ label, value }) => ({ name, label, to: value })));
  }
  return changes;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startedPayload(
  executionId: string,
  source: Pick<WorkflowExecutionAggregate, 'workflowName' | 'workflowVersion' | 'assetId' | 's3Key'>,
): Record<string, unknown> {
  const { workflowName, workflowVersion, assetId, s3Key } = source;
  return {
    executionId,
    workflowName,
    workflowVersion,
    assetId,
    s3Key,
    priority: 'NORMAL',
    correlationGroupId: correlationGroupId(executionId),
  };
}

type Append = ((eventType: string, payload: Record<string, unknown>) => void) & {
  inputs: AppendEventInput[];
};

/** Collects events for one execution, numbering them in order. */
function appender(execution: WorkflowExecutionAggregate): Append {
  const { executionId, tenantId, version } = execution;
  const inputs: AppendEventInput[] = [];
  const append = (eventType: string, payload: Record<string, unknown>) => {
    inputs.push({
      aggregateType: 'WorkflowExecution',
      aggregateId: executionId,
      tenantId,
      correlationId: executionId,
      eventType,
      eventVersion: currentEventVersion(eventType),
      payload: { executionId, ...payload },
      expectedVersion: version + inputs.length,
    });
  };
  return Object.assign(append, { inputs });
}

function appendFailure(
  append: Append,
  execution: WorkflowExecutionAggregate,
  reason: string,
  failedStep?: string,
): void {
  append(EventTypes.WorkflowExecutionFailed, {
    workflowName: execution.workflowName,
    reason,
    failedStep,
  });
  const [next] = pendingCompensations(execution);
  if (next) appendCompensation(append, execution, next, reason);
}

function appendCompensation(
  append: Append,
  execution: WorkflowExecutionAggregate,
  stepName: string,
  reason: string,
): void {
  const definition = getWorkflowDefinition(execution.workflowName, execution.workflowVersion);
  append(EventTypes.CompensationTriggered, {
    stepName,
    action: compensationFor(definition, stepName),
    reason,
  });
}

/** Completed steps that still need rolling back, most recently completed first. */
function pendingCompensations(execution: WorkflowExecutionAggregate): string[] {
  const definition = getWorkflowDefinition(execution.workflowName, execution.workflowVersion);
  return [...execution.completedStepOrder]
    .reverse()
    .filter(
      (name) =>
        compensationFor(definition, name) && !execution.compensation.completed.includes(name),
    );
}

/** True when this step must not be rolled back: already done, or never asked for. */
function isSettled(execution: WorkflowExecutionAggregate, stepName: string): boolean {
  return (
    execution.compensation.completed.includes(stepName) ||
    !execution.compensation.triggered.includes(stepName)
  );
}

async function loadExecution(
  command: { executionId: string; tenantId: string },
  deps: CommandHandlerDeps,
): Promise<WorkflowExecutionAggregate> {
  const execution = await deps.eventStore.loadAggregate(
    'WorkflowExecution',
    command.executionId,
    initialWorkflowExecution(command.executionId, command.tenantId),
    applyWorkflowEvent,
  );
  if (execution.tenantId !== command.tenantId) throw new ForeignExecutionError('execution not found');
  return execution;
}

function assertSameTenant(aggregate: { tenantId: string }, tenantId: string): void {
  if (aggregate.tenantId !== tenantId) {
    // Do not name the owner: the caller must not learn that the id exists elsewhere.
    throw new TenantIsolationError('TenantIsolationError: resource is not available to this tenant');
  }
}

async function commit(
  execution: WorkflowExecutionAggregate,
  append: Append,
  deps: CommandHandlerDeps,
): Promise<CommandResult> {
  const events = await deps.eventStore.appendAll(append.inputs);
  return { accepted: true, aggregateId: execution.executionId, events };
}

function unchanged(execution: WorkflowExecutionAggregate): CommandResult {
  return { accepted: true, aggregateId: execution.executionId, events: [] };
}

/** Reloads and tries again when another writer got to the aggregate first. */
async function retryOnConflict<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ConcurrencyError) || tries >= MAX_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * tries));
    }
  }
}
