/**
 * The whole path of a document through the real handlers, the real workflow
 * template and the outbox. Only AWS itself is replaced (see platform.ts).
 * Skipped unless MOTO_URL is set. See TESTING.md.
 */
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, startPlatform } from './platform';

const { MOTO_URL } = process.env;
const user = (tenantId: string) => ({
  sub: `user-of-${tenantId}`, 'custom:tenantId': tenantId, 'cognito:groups': '[User]',
});

describe('document pipeline', { skip: !MOTO_URL }, () => {
  let platform: Platform;

  before(async () => {
    for (const method of ['log', 'warn', 'error'] as const) mock.method(console, method, () => {});
    platform = await startPlatform(MOTO_URL!);
  });
  after(() => mock.restoreAll());

  const call = async (method: string, path: string, tenant: string, body?: unknown) => {
    const response = await platform.api(method, path, user(tenant), body && JSON.stringify(body));
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };

  /** What the browser does: ask, send the file to S3, register it. */
  async function upload(tenant: string, fileName: string, content: string | Buffer): Promise<string> {
    const { body } = await call('POST', '/uploads', tenant, { fileName });
    const form = new FormData();
    for (const [name, value] of Object.entries(body.upload.fields)) form.append(name, value as string);
    form.append('file', new Blob([content as string]));
    const sent = await fetch(body.upload.url, { method: 'POST', body: form });
    assert.ok(sent.ok, `S3 answered ${sent.status}`);

    const { assetId, s3Key } = body;
    const registered = await call('POST', '/assets', tenant, {
      assetId, s3Key, workflowName: 'document-pipeline-v1', workflowVersion: 1,
    });
    assert.equal(registered.status, 202);
    return registered.body.executionId;
  }
  const eventTypes = async (id: string) => (await platform.events(id)).map((e) => e.eventType);

  test('a file goes from upload to a result that only its tenant can read', async () => {
    const id = await upload('acme', 'bill.txt', 'Invoice number 7. Amount due 10.');
    await platform.settle();

    const { body: execution } = await call('GET', `/executions/${id}`, 'acme');
    assert.equal(execution.status, 'COMPLETED');
    assert.equal(execution.output.classification, 'invoice');
    assert.deepEqual(Object.keys(execution.steps).sort(), ['classify', 'extract', 'ocr', 'validate']);

    const { body: list } = await call('GET', '/executions', 'acme');
    assert.deepEqual(list.executions.map((e: any) => e.SK), [`EXEC#${id}`]);
    const { body: text } = await call('GET', `/executions/${id}/text`, 'acme');
    assert.equal(text.text, 'Invoice number 7. Amount due 10.');

    for (const path of [`/executions/${id}`, `/executions/${id}/text`]) {
      assert.equal((await call('GET', path, 'other')).status, 404);
    }
    assert.deepEqual((await call('GET', '/executions', 'other')).body.executions, []);

    assert.ok((await platform.events(id)).every((e) => e.outboxStatus === 'PUBLISHED'));
  });

  test('the result of a scanned invoice has its fields and items', async () => {
    const png = '\x89PNG\r\n\x1a\n';
    const id = await upload('acme', 'scan.png', Buffer.from(png, 'latin1'));
    await platform.settle();

    const { output } = (await call('GET', `/executions/${id}`, 'acme')).body;
    assert.equal(output.classification, 'invoice');
    const total = output.fields.find((f: any) => f.name === 'total');
    assert.equal(total.value, '1,062.00');
    assert.deepEqual(output.lineItems, [
      { description: 'Office chair', quantity: '2', unitPrice: '450.00', amount: '900.00' },
    ]);
  });

  const INVOICE = 'Asha Traders Ltd\nInvoice No: INV-7\nDate: 14 Dec 2026\nSubtotal 900.00\nCGST 9% 81.00\nSGST 9% 81.00\nTotal 1,602.00';
  const review = (tenant: string, id: string, body: unknown) => call('POST', `/executions/${id}/review`, tenant, body);
  const read = async (tenant: string, id: string) => (await call('GET', `/executions/${id}`, tenant)).body;

  test('an invoice is corrected, approved, and sent to the Google Sheet once', async () => {
    await platform.sheets.connect('shop');
    const id = await upload('shop', 'bill.txt', INVOICE);
    await platform.settle();
    const { output } = await read('shop', id);
    assert.deepEqual(output.checks.map((c: any) => c.code), ['total_mismatch']);

    assert.equal((await review('shop', id, { decision: 'approved', fields: [] })).status, 400);
    assert.equal((await review('shop', id, { decision: 'approved', fields: [{ name: 'x', value: 'y' }] })).status, 400);
    assert.equal((await review('other', id, { decision: 'approved' })).status, 403);

    const fields = output.fields.map((f: any) => (f.name === 'total' ? { ...f, value: '1,062.00' } : f));
    assert.equal((await review('shop', id, { decision: 'approved', fields })).status, 202);
    await platform.settle();

    const execution = await read('shop', id);
    assert.equal(execution.review.decision, 'approved');
    assert.equal(execution.review.reviewedBy, 'user-of-shop');
    assert.deepEqual(execution.review.corrections, [{ name: 'total', label: 'Total', from: '1,602.00', to: '1,062.00' }]);
    assert.equal(execution.delivery.status, 'delivered');
    assert.equal(platform.sheets.rows.length, 2);
    assert.deepEqual(platform.sheets.rows[1].slice(2, 5), ['Asha Traders Ltd', 'INV-7', '2026-12-14']);
    assert.deepEqual(platform.sheets.rows[1].slice(8, 11), [900, 162, 1062]);

    // The same event again, and the same decision again.
    const requested = (await platform.events(id)).find((e) => e.eventType === 'DeliveryRequested');
    await platform.deliver(requested);
    assert.equal((await review('shop', id, { decision: 'approved' })).status, 202);
    assert.equal((await review('shop', id, { decision: 'rejected' })).status, 409);
    await platform.settle();
    assert.equal(platform.sheets.rows.length, 2);
  });

  test('a second copy of an invoice is reported and cannot be approved', async () => {
    const good = INVOICE.replace('1,602', '1,062');
    const first = await upload('copies', 'first.txt', good);
    await platform.settle();
    const second = await upload('copies', 'second.txt', good);
    await platform.settle();
    const { output } = await read('copies', second);
    assert.deepEqual(output.checks.map((c: any) => [c.code, c.executionId]), [['duplicate', first]]);

    const answers = await Promise.all([first, second].map((id) => review('copies', id, { decision: 'approved' })));
    assert.deepEqual(answers.map((a) => a.status).sort(), [202, 409]);
    await platform.settle();

    const other = await upload('someone', 'first.txt', good);
    await platform.settle();
    assert.deepEqual((await read('someone', other)).output.checks, []);
  });

  test('a delivery that fails says why, and can be repeated', async () => {
    const id = await upload('later', 'bill.txt', INVOICE.replace('1,602', '1,062'));
    await platform.settle();
    const deliver = async () => {
      const { status } = await call('POST', `/executions/${id}/deliveries`, 'later', {});
      await platform.settle();
      return status;
    };
    assert.equal(await deliver(), 409); // not approved yet
    await review('later', id, { decision: 'approved' });
    await platform.settle();
    assert.equal((await read('later', id)).delivery.status, 'not_configured');

    await platform.sheets.connect('later');
    platform.sheets.failWith = 403;
    assert.equal(await deliver(), 202);
    assert.match((await read('later', id)).delivery.error, /Share it with hermes@example.com/);
    platform.sheets.failWith = 0;
    await deliver();
    assert.equal((await read('later', id)).delivery.status, 'delivered');
  });

  test('a damaged file fails at once, with the reason', async () => {
    const id = await upload('acme', 'broken.pdf', 'not a pdf');
    await platform.settle();

    const { body } = await call('GET', `/executions/${id}`, 'acme');
    assert.equal(body.status, 'FAILED');
    assert.equal(body.failureReason, 'the file is not a valid pdf file');
    // One StepFailed: the template does not retry a NonRetryableError.
    assert.deepEqual(await eventTypes(id), [
      'WorkflowExecutionStarted', 'StepFailed', 'WorkflowExecutionFailed',
    ]);
  });

  test('a step that keeps failing is retried, then the finished steps are rolled back', async () => {
    const { runActivity } = await import('@hermes/activity-runner');
    const classify = platform.workers.classify_worker_arn;
    platform.workers.classify_worker_arn = (event) =>
      runActivity('classify', event, async () => {
        throw new Error('model down');
      });
    const id = await upload('acme', 'notes.txt', 'some text');
    await platform.settle();
    platform.workers.classify_worker_arn = classify;

    assert.deepEqual(await eventTypes(id), [
      'WorkflowExecutionStarted', 'StepCompleted', 'StepCompleted',
      'StepFailed', 'StepFailed', 'StepFailed', 'StepFailed', // the first try and 3 retries
      'WorkflowExecutionFailed', 'CompensationTriggered', 'CompensationCompleted',
    ]);
    const { body } = await call('GET', `/executions/${id}`, 'acme');
    assert.equal(body.status, 'FAILED');
    assert.equal(body.failureReason, 'model down');
    assert.equal(body.compensationStatus, 'COMPENSATED');
    // The text that the ocr step had stored is gone.
    assert.equal((await call('GET', `/executions/${id}/text`, 'acme')).status, 404);

    // Trying again reads the file again, because of that.
    const retry = await call('POST', `/executions/${id}/replay`, 'acme', {});
    assert.equal(retry.status, 202);
    await platform.settle();
    const { body: second } = await call('GET', `/executions/${retry.body.executionId}`, 'acme');
    assert.equal(second.status, 'COMPLETED');
    assert.equal(second.replayOf, id);
    assert.deepEqual(
      ['validate', 'ocr'].map((step) => second.steps[step].reusedFrom), [id, undefined],
    );
    assert.equal((await call('GET', `/executions/${id}`, 'acme')).body.status, 'FAILED');
  });

  test('a replay from a later step does not read the document again', async () => {
    const first = await upload('acme', 'bill.txt', 'Invoice number 7. Amount due 10.');
    await platform.settle();
    const ocr = platform.workers.ocr_worker_arn;
    const { runActivity } = await import('@hermes/activity-runner');
    platform.workers.ocr_worker_arn = (event) =>
      runActivity('ocr', event, async () => { throw new Error('ocr must not run'); });

    const { body } = await call('POST', `/executions/${first}/replay`, 'acme', { fromStep: 'classify' });
    await platform.settle();
    platform.workers.ocr_worker_arn = ocr;

    const { body: second } = await call('GET', `/executions/${body.executionId}`, 'acme');
    assert.equal(second.status, 'COMPLETED');
    assert.equal(second.output.classification, 'invoice');
    const { body: text } = await call('GET', `/executions/${body.executionId}/text`, 'acme');
    assert.equal(text.text, 'Invoice number 7. Amount due 10.');
    assert.equal((await call('POST', `/executions/${first}/replay`, 'other', {})).status, 403);
  });

  test('an operator can list, send again and discard dead letters', async () => {
    const admin = { sub: 'operator', 'custom:tenantId': 'ops', 'cognito:groups': '[Admin]' };
    const dlq = async (method: string, path: string, body?: unknown) => {
      const response = await platform.api(method, `/dlq${path}`, admin, body && JSON.stringify(body));
      return { status: response.statusCode, body: JSON.parse(response.body) };
    };
    const record = (tenantId: string) => ({
      dynamodb: { NewImage: { tenantId: { S: tenantId }, eventId: { S: 'e' }, eventType: { S: 'X' } } },
    });
    await platform.deadLetter({ messageId: 'm1', body: JSON.stringify(record('t1')), attributes: { ApproximateReceiveCount: '5' } });
    await platform.deadLetter({ messageId: 'm2', body: 'garbled' });

    const { body: list } = await dlq('GET', '?maxMessages=20');
    assert.deepEqual(
      list.messages.map((m: any) => [m.id, m.tenantId, m.isPoisonMessage, m.canRedrive]),
      [['m1', 't1', true, true], ['m2', 'unknown', false, false]],
    );
    assert.equal((await dlq('GET', '?maxMessages=1')).body.hasMore, true);

    assert.equal((await dlq('POST', '/m1/redrive')).status, 200);
    const { SQSClient, ReceiveMessageCommand } = await import('@aws-sdk/client-sqs');
    const { Messages } = await new SQSClient({}).send(
      new ReceiveMessageCommand({ QueueUrl: process.env.OUTBOX_QUEUE_URL }),
    );
    assert.deepEqual(JSON.parse(Messages![0].Body!), record('t1'));

    assert.equal((await dlq('POST', '/m1/redrive')).status, 409);
    assert.equal((await dlq('POST', '/m2/redrive')).status, 409);
    assert.equal((await dlq('DELETE', '/m2', {})).status, 400);
    assert.equal((await dlq('DELETE', '/m2', { reason: 'garbled' })).status, 200);
    assert.equal((await dlq('DELETE', '/nope', { reason: 'x' })).status, 404);
    assert.deepEqual((await dlq('GET', '')).body, { messages: [], hasMore: false });

    assert.equal((await call('GET', '/dlq', 'acme')).status, 403);
  });

  test('a start event that is delivered twice does the work once', async () => {
    const id = await upload('acme', 'twice.txt', 'some text');
    await platform.settle();
    const before = await eventTypes(id);
    const { body: result } = await call('GET', `/executions/${id}`, 'acme');

    await platform.deliver((await platform.events(id))[0]);
    await platform.settle();

    assert.deepEqual(await eventTypes(id), before);
    assert.deepEqual((await call('GET', `/executions/${id}`, 'acme')).body, result);
  });

  test('two state machines at the same time still record each step once', async () => {
    const id = await upload('acme', 'race.txt', 'some text');
    const started = { ...(await platform.events(id))[0], eventId: 'duplicate' };
    await Promise.all([platform.settle(), platform.deliver(started)]);
    await platform.settle();
    assert.deepEqual(await eventTypes(id), [
      'WorkflowExecutionStarted', 'StepCompleted', 'StepCompleted', 'StepCompleted', 'StepCompleted',
      'WorkflowExecutionCompleted',
    ]);
  });

  test('the daily limit counts each user on their own', async () => {
    process.env.DAILY_UPLOAD_LIMIT = '2';
    const ask = async (tenant: string) =>
      (await call('POST', '/uploads', tenant, { fileName: 'a.txt' })).status;
    // At once, so that a check followed by a separate write would let too many through.
    const answers = await Promise.all(Array.from({ length: 8 }, () => ask('limited')));
    delete process.env.DAILY_UPLOAD_LIMIT;
    assert.deepEqual(answers.sort(), [201, 201, 429, 429, 429, 429, 429, 429]);
    assert.equal(await ask('someone-else'), 201);
  });

  test('without a login, nothing is served', async () => {
    assert.equal((await platform.api('GET', '/executions')).statusCode, 401);
    assert.equal((await platform.api('POST', '/uploads', undefined, '{}')).statusCode, 401);
  });
});
