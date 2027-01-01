import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleRegisterAsset,
  handleRecordStepResult,
  handleFailExecution,
  handleCompensateStep,
  handleReplayExecution,
  ReplayPlan,
} from './index';
import { AppendEventInput, ConcurrencyError, EventStore } from '@hermes/event-store';
import {
  EventEnvelope,
  EventTypes,
  TenantIsolationError,
  getWorkflowDefinition,
} from '@hermes/domain';

const TENANT = 'tenant-test';

/** Keeps streams in memory and checks versions the way the DynamoDB store does. */
class MemoryEventStore implements EventStore {
  events: EventEnvelope[] = [];
  /** Conflicts to simulate before appends start to succeed. */
  conflicts = 0;

  async loadStream(type: string, id: string, afterSequence = 0) {
    return this.events.filter(
      (e) => e.aggregateType === type && e.aggregateId === id && e.sequence > afterSequence,
    );
  }

  async loadAggregate<T>(type: any, id: string, initial: T, apply: (s: T, e: EventEnvelope) => T) {
    return (await this.loadStream(type, id)).reduce(apply, initial);
  }

  async append(input: AppendEventInput) {
    return (await this.appendAll([input]))[0];
  }

  async appendAll(inputs: AppendEventInput[]) {
    if (this.conflicts > 0) {
      this.conflicts--;
      throw new ConcurrencyError(inputs[0].aggregateType, inputs[0].aggregateId);
    }
    const added = inputs.map((input, i) => ({
      ...input,
      eventId: `evt-${this.events.length + i + 1}`,
      occurredAt: new Date().toISOString(),
      sequence: input.expectedVersion + 1,
    }));
    for (const event of added) {
      const stream = [...this.events, ...added.slice(0, added.indexOf(event))].filter(
        (e) => e.aggregateId === event.aggregateId,
      );
      assert.equal(event.expectedVersion, stream.length, 'events must be consecutive');
    }
    this.events.push(...added);
    return added;
  }

  types(aggregateId?: string) {
    return this.events
      .filter((e) => !aggregateId || e.aggregateId === aggregateId)
      .map((e) => e.eventType);
  }
}

const registerCommand = {
  commandType: 'RegisterAsset' as const,
  tenantId: TENANT,
  assetId: 'asset-100',
  s3Key: 'test/doc.pdf',
  contentType: 'application/pdf',
  workflowName: 'document-pipeline-v1',
  workflowVersion: 1,
};

const stepCommand = (executionId: string, stepName: string, extra = {}) => ({
  commandType: 'RecordStepResult' as const,
  tenantId: TENANT,
  executionId,
  stepName,
  status: 'completed' as const,
  ...extra,
});

const failed = (error: string, retryable: boolean) => ({
  status: 'failed' as const,
  error,
  retryable,
});

describe('handleRegisterAsset', () => {
  test('appends AssetRegistered and WorkflowExecutionStarted in one call', async () => {
    const eventStore = new MemoryEventStore();
    let calls = 0;
    const appendAll = eventStore.appendAll.bind(eventStore);
    eventStore.appendAll = async (inputs) => (calls++, appendAll(inputs));

    const result = await handleRegisterAsset(registerCommand, { eventStore });

    assert.equal(calls, 1);
    assert.deepEqual(eventStore.types(), [
      EventTypes.AssetRegistered,
      EventTypes.WorkflowExecutionStarted,
    ]);
    assert.equal(result.aggregateId, 'asset-100');
    assert.equal(eventStore.events[1].eventVersion, 3);
    assert.equal(eventStore.events[1].payload.executionId, result.executionId);
  });

  test('a repeated request returns the first execution and writes nothing', async () => {
    const eventStore = new MemoryEventStore();
    const first = await handleRegisterAsset(registerCommand, { eventStore });
    const second = await handleRegisterAsset(registerCommand, { eventStore });
    assert.equal(second.executionId, first.executionId);
    assert.deepEqual(second.events, []);
    assert.equal(eventStore.events.length, 2);
  });

  test('retries after losing a write race, and gives up after three', async () => {
    const eventStore = new MemoryEventStore();
    eventStore.conflicts = 2;
    assert.ok((await handleRegisterAsset(registerCommand, { eventStore })).executionId);

    const contended = new MemoryEventStore();
    contended.conflicts = 3;
    await assert.rejects(
      handleRegisterAsset(registerCommand, { eventStore: contended }),
      ConcurrencyError,
    );
  });

  test("does not reveal or touch another tenant's asset", async () => {
    const eventStore = new MemoryEventStore();
    await handleRegisterAsset(registerCommand, { eventStore });
    await assert.rejects(
      handleRegisterAsset({ ...registerCommand, tenantId: 'tenant-other' }, { eventStore }),
      TenantIsolationError,
    );
  });
});

describe('handleRecordStepResult', () => {
  test('completes the execution on the terminal step', async () => {
    const eventStore = new MemoryEventStore();
    await handleRecordStepResult(
      stepCommand('exec-200', 'extract', { output: { classification: 'INVOICE' } }),
      { eventStore },
    );
    assert.deepEqual(eventStore.types(), [
      EventTypes.StepCompleted,
      EventTypes.WorkflowExecutionCompleted,
    ]);
    assert.deepEqual(eventStore.events[1].payload.output, { classification: 'INVOICE' });
    assert.ok(eventStore.events[1].payload.workflowName);
  });

  test('fails the execution on a non-retryable error', async () => {
    const eventStore = new MemoryEventStore();
    await handleRecordStepResult(
      stepCommand('exec-300', 'validate', failed('Unparseable PDF header', false)),
      { eventStore },
    );
    assert.deepEqual(eventStore.types(), [
      EventTypes.StepFailed,
      EventTypes.WorkflowExecutionFailed,
    ]);
    assert.equal(eventStore.events[1].payload.failedStep, 'validate');
  });

  test('a retryable failure leaves the execution running', async () => {
    const eventStore = new MemoryEventStore();
    await handleRecordStepResult(stepCommand('e', 'ocr', failed('timeout', true)), { eventStore });
    assert.deepEqual(eventStore.types(), [EventTypes.StepFailed]);
  });

  test('a completed step is recorded once', async () => {
    const eventStore = new MemoryEventStore();
    await handleRecordStepResult(stepCommand('e', 'validate'), { eventStore });
    const repeat = await handleRecordStepResult(stepCommand('e', 'validate'), { eventStore });
    assert.deepEqual(repeat.events, []);
    assert.equal(eventStore.events.length, 1);
  });

  test("rejects a result for another tenant's execution", async () => {
    const eventStore = new MemoryEventStore();
    const { executionId } = await handleRegisterAsset(registerCommand, { eventStore });
    await assert.rejects(
      handleRecordStepResult(
        { ...stepCommand(executionId!, 'validate'), tenantId: 'tenant-other' },
        { eventStore },
      ),
      TenantIsolationError,
    );
  });
});

describe('saga compensation', () => {
  /** validate, ocr and classify's failure recorded, as Step Functions leaves it. */
  async function failedExecution() {
    const eventStore = new MemoryEventStore();
    const { executionId } = await handleRegisterAsset(registerCommand, { eventStore });
    const id = executionId!;
    await handleRecordStepResult(stepCommand(id, 'validate'), { eventStore });
    await handleRecordStepResult(stepCommand(id, 'ocr'), { eventStore });
    await handleRecordStepResult(stepCommand(id, 'classify', failed('model down', true)), {
      eventStore,
    });
    return { eventStore, id };
  }
  const fail = (executionId: string) => ({
    commandType: 'FailExecution' as const,
    tenantId: TENANT,
    executionId,
    reason: 'retries exhausted',
  });
  const compensate = (executionId: string, stepName: string) => ({
    commandType: 'CompensateStep' as const,
    tenantId: TENANT,
    executionId,
    stepName,
  });

  test('exhausted retries fail the execution and trigger the last completed step', async () => {
    const { eventStore, id } = await failedExecution();
    const { events } = await handleFailExecution(fail(id), { eventStore });

    assert.deepEqual(events.map((e) => e.eventType), [
      EventTypes.WorkflowExecutionFailed,
      EventTypes.CompensationTriggered,
    ]);
    assert.equal(events[0].payload.failedStep, 'classify');
    assert.equal(events[0].payload.reason, 'model down');
    assert.equal(events[1].payload.stepName, 'ocr');

    assert.deepEqual((await handleFailExecution(fail(id), { eventStore })).events, []);
  });

  test('rolls back in reverse order of completion, one step at a time', async (t) => {
    // Today only ocr has something to undo. Give classify something too.
    const classifyStep = getWorkflowDefinition('document-pipeline-v1', 1).steps[2];
    classifyStep.compensation = 'delete-step-artifacts';
    t.after(() => delete classifyStep.compensation);

    const eventStore = new MemoryEventStore();
    const { executionId } = await handleRegisterAsset(registerCommand, { eventStore });
    const id = executionId!;
    // Completed out of template order on purpose: the order of completion counts.
    for (const [i, stepName] of ['validate', 'classify', 'ocr'].entries()) {
      await eventStore.append({
        aggregateType: 'WorkflowExecution',
        aggregateId: id,
        tenantId: TENANT,
        correlationId: id,
        eventType: EventTypes.StepCompleted,
        eventVersion: 1,
        payload: { executionId: id, stepName, output: {} },
        expectedVersion: i + 1,
      });
    }

    const ran: string[] = [];
    const deps = { eventStore, run: async ({ stepName }: any) => (ran.push(stepName), {}) };
    let { events } = await handleFailExecution(fail(id), { eventStore });
    for (;;) {
      const triggered = events.filter((e) => e.eventType === EventTypes.CompensationTriggered);
      assert.ok(triggered.length <= 1);
      if (triggered.length === 0) break;
      const next = triggered[0].payload.stepName as string;
      ({ events } = await handleCompensateStep(compensate(id, next), deps));
    }

    assert.deepEqual(ran, ['ocr', 'classify']); // validate has nothing to undo
    const done = eventStore.events.filter((e) => e.eventType === EventTypes.CompensationCompleted);
    assert.deepEqual(done.map((e) => e.payload.remaining), [1, 0]);
  });

  test('a repeated trigger does not run the action again', async () => {
    const { eventStore, id } = await failedExecution();
    await handleFailExecution(fail(id), { eventStore });
    let runs = 0;
    const deps = { eventStore, run: async () => (runs++, {}) };
    await handleCompensateStep(compensate(id, 'ocr'), deps);
    const repeat = await handleCompensateStep(compensate(id, 'ocr'), deps);
    assert.equal(runs, 1);
    assert.deepEqual(repeat.events, []);
  });

  test('a failing action records nothing, so that it can be retried', async () => {
    const { eventStore, id } = await failedExecution();
    await handleFailExecution(fail(id), { eventStore });
    const before = eventStore.events.length;
    const run = async () => {
      throw new Error('S3 unavailable');
    };
    await assert.rejects(handleCompensateStep(compensate(id, 'ocr'), { eventStore, run }), /S3/);
    assert.equal(eventStore.events.length, before);
  });

  test('a step nobody asked to roll back is left alone', async () => {
    const { eventStore, id } = await failedExecution();
    const run = async () => assert.fail('must not run');
    const result = await handleCompensateStep(compensate(id, 'ocr'), { eventStore, run });
    assert.deepEqual(result.events, []);
  });

  test('a completed execution cannot be failed', async () => {
    const eventStore = new MemoryEventStore();
    await handleRecordStepResult(stepCommand('done', 'extract'), { eventStore });
    assert.deepEqual((await handleFailExecution(fail('done'), { eventStore })).events, []);
  });
});

describe('handleReplayExecution', () => {
  const steps = ['validate', 'ocr', 'classify', 'extract'];
  let store: MemoryEventStore;
  let plans: ReplayPlan[];

  /** Registers a document and records these steps. The last one fails if `failed` is set. */
  async function run(names: string[], failed = false): Promise<string> {
    const { executionId } = await handleRegisterAsset(
      { ...registerCommand, assetId: `asset-${store.events.length}` }, { eventStore: store },
    );
    for (const name of names) {
      const result = failed && name === names.at(-1)
        ? { status: 'failed' as const, error: 'boom', retryable: false }
        : { output: { from: name } };
      await handleRecordStepResult(stepCommand(executionId!, name, result), { eventStore: store });
    }
    return executionId!;
  }
  const replay = (executionId: string, extra = {}) =>
    handleReplayExecution(
      { commandType: 'ReplayExecution', tenantId: TENANT, executionId, ...extra },
      { eventStore: store, prepare: async (plan) => void plans.push(plan) },
    );

  beforeEach(() => {
    store = new MemoryEventStore();
    plans = [];
  });

  test('takes over the steps before fromStep and leaves the first execution alone', async () => {
    const first = await run(steps);
    const history = await store.loadStream('WorkflowExecution', first);

    const { executionId, events } = await replay(first, { fromStep: 'classify', reason: 'new rules' });

    assert.notEqual(executionId, first);
    assert.deepEqual(events.map((e) => e.eventType), [
      'WorkflowExecutionStarted', 'StepCompleted', 'StepCompleted',
    ]);
    const [started, validate, ocr] = events.map((e) => e.payload);
    assert.equal(started.s3Key, 'test/doc.pdf');
    assert.equal(started.executionId, executionId);
    assert.equal(started.replayOf, first);
    assert.equal(started.replayFromStep, 'classify');
    assert.equal(started.replayReason, 'new rules');
    assert.deepEqual(validate.output, { from: 'validate' });
    assert.deepEqual([ocr.stepName, ocr.reusedFrom], ['ocr', first]);
    assert.deepEqual(plans, [
      { tenantId: TENANT, sourceExecutionId: first, executionId, reusedSteps: ['validate', 'ocr'] },
    ]);
    assert.deepEqual(await store.loadStream('WorkflowExecution', first), history);
  });

  test('a failed execution starts again at the first step whose files were rolled back', async () => {
    const first = await run(['validate', 'ocr', 'classify'], true);
    const { events } = await replay(first);
    assert.equal(events[0].payload.replayFromStep, 'ocr');
    assert.deepEqual(plans[0].reusedSteps, ['validate']);
  });

  test('a finished execution runs every step again unless told otherwise', async () => {
    const { events } = await replay(await run(steps));
    assert.equal(events[0].payload.replayFromStep, 'validate');
    assert.equal(events.length, 1);
  });

  test('is refused before anything is prepared', async () => {
    const running = await run(['validate']);
    const done = await run(steps);
    const count = store.events.length;
    await assert.rejects(replay('missing'), { reason: 'not_found' });
    await assert.rejects(replay(running), { reason: 'not_finished' });
    await assert.rejects(replay(done, { fromStep: 'shred' }), { reason: 'unknown_step' });
    await assert.rejects(replay(done, { tenantId: 'other' }), TenantIsolationError);
    assert.deepEqual(plans, []);
    assert.equal(store.events.length, count);
  });

  test('nothing is stored when the preparation fails', async () => {
    const first = await run(steps);
    const count = store.events.length;
    const prepare = async () => { throw new Error('over the limit'); };
    await assert.rejects(
      handleReplayExecution(
        { commandType: 'ReplayExecution', tenantId: TENANT, executionId: first },
        { eventStore: store, prepare },
      ),
      /over the limit/,
    );
    assert.equal(store.events.length, count);
  });
});
