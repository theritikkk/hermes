/**
 * sheets-connector
 *
 * Adds each approved invoice as a row to the tenant's Google Sheet. Triggered by
 * EventBridge on DeliveryRequested, and records the outcome as DeliveryRecorded.
 *
 * Configuration in SSM Parameter Store (RUNBOOK.md):
 *   /hermes/{environment}/googleServiceAccount               JSON key, SecureString
 *   /hermes/{environment}/tenants/{tenantId}/googleSheetId   the id in the sheet's address
 *
 * An event can arrive twice, so the first column has the execution id, and a row
 * that is already there is not added again.
 *
 * A problem that somebody has to fix, such as a sheet that is not shared, is
 * recorded with its reason. Anything else throws: Lambda tries again, and the
 * event then waits in the dead-letter queue.
 */
import type { EventBridgeEvent } from 'aws-lambda';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { handleRecordDelivery } from '@hermes/command-handlers';
import { DeliveryRequestedPayload, EventEnvelope } from '@hermes/domain';
import { DynamoEventStore } from '@hermes/event-store';
import { createLogger } from '@hermes/observability';
import { DeliveryError, addRow, parseServiceAccount } from './sheets';

const TARGET = 'google-sheets';
const HEADER = [
  'Hermes ID', 'Approved', 'Vendor', 'Invoice number', 'Invoice date', 'Due date',
  'Purchase order', 'Currency', 'Subtotal', 'Tax', 'Total', 'Customer', 'File',
];

const ssm = new SSMClient({});

type Event = EventBridgeEvent<string, EventEnvelope<DeliveryRequestedPayload>>;

export const handler = async ({ detail }: Event): Promise<void> => {
  const { tenantId, correlationId: executionId, payload } = detail;
  const log = createLogger({ service: 'sheets-connector', tenantId, executionId, correlationId: executionId });
  const eventStore = new DynamoEventStore(process.env.EVENT_STORE_TABLE!);
  const record = (outcome: { status: 'delivered' | 'failed' | 'not_configured'; reference?: string; error?: string }) =>
    handleRecordDelivery(
      { commandType: 'RecordDelivery', tenantId, executionId, target: TARGET, ...outcome },
      { eventStore },
    );

  const root = `/hermes/${process.env.ENVIRONMENT ?? 'dev'}`;
  const [sheetId, key] = await Promise.all([
    parameter(`${root}/tenants/${tenantId}/googleSheetId`),
    parameter(`${root}/googleServiceAccount`),
  ]);
  if (!sheetId || !key) {
    log.info('no Google Sheet is connected');
    await record({ status: 'not_configured' });
    return;
  }

  const { invoice, fileName } = payload;
  const row = [
    executionId, detail.occurredAt, invoice.vendor, invoice.number, invoice.date, invoice.dueDate,
    invoice.purchaseOrder, invoice.currency, invoice.subtotal, invoice.tax, invoice.total,
    invoice.customer, fileName,
  ].map((value) => value ?? '');

  try {
    const added = await addRow(parseServiceAccount(key), sheetId, HEADER, row);
    log.info(added ? 'row added' : 'row was already there');
  } catch (err) {
    if (!(err instanceof DeliveryError)) throw err;
    log.warn('the invoice could not be delivered', { error: err.message });
    await record({ status: 'failed', error: err.message });
    return;
  }
  // Outside the try. If this fails, the retry finds the row and only records it.
  await record({ status: 'delivered', reference: `https://docs.google.com/spreadsheets/d/${sheetId}` });
};

/** Read every time, so that a corrected setting works without a new deployment. */
async function parameter(Name: string): Promise<string | undefined> {
  try {
    const { Parameter } = await ssm.send(new GetParameterCommand({ Name, WithDecryption: true }));
    return Parameter?.Value;
  } catch (err) {
    if (err instanceof ParameterNotFound) return undefined;
    throw err;
  }
}
