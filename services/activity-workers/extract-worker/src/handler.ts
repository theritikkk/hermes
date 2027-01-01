import type { Handler } from 'aws-lambda';
import {
  AnalyzeExpenseCommand,
  ExpenseDocument,
  ExpenseField,
  GetExpenseAnalysisCommand,
  StartExpenseAnalysisCommand,
} from '@aws-sdk/client-textract';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DEFAULT_TENANT_ID,
  INVOICE_TYPES,
  InvoiceCheck,
  InvoiceField,
  InvoiceFieldName,
  LineItem,
  checkInvoice,
  extractedTextKey,
  invoiceKey,
} from '@hermes/domain';
import { modelId, readInvoiceWithModel, usesBedrock } from '@hermes/bedrock';
import { recordInvoiceCopy } from '@hermes/event-store';
import { runActivity, ActivityInput, NonRetryableError } from '@hermes/activity-runner';
import { jobResult, readingFile, textract } from '@hermes/textract';
import { RULES, readInvoice } from './rules';

/** Reading the fields of a scan costs money for every page. */
const DEFAULT_MAX_PAGES = 5;
/** Keeps the output below the size limits of Step Functions and DynamoDB. */
const MAX_LINE_ITEMS = 200;

const MAX_COPIES = 3;
const TEXTRACT = 'amazon-textract';
const PAID_FILE_TYPES = ['pdf', 'png', 'jpg', 'jpeg'];

/** Textract's names for the fields that are kept, and ours. */
const FIELDS: Record<string, InvoiceFieldName> = {
  INVOICE_RECEIPT_ID: 'number',
  INVOICE_RECEIPT_DATE: 'date',
  DUE_DATE: 'dueDate',
  PO_NUMBER: 'purchaseOrder',
  VENDOR_NAME: 'vendor',
  RECEIVER_NAME: 'customer',
  SUBTOTAL: 'subtotal',
  TAX: 'tax',
  TOTAL: 'total',
  AMOUNT_DUE: 'amountDue',
};
const LINE_ITEM_FIELDS: Record<string, keyof LineItem> = {
  ITEM: 'description',
  QUANTITY: 'quantity',
  UNIT_PRICE: 'unitPrice',
  PRICE: 'amount',
};

type Reading = {
  fields: InvoiceField[];
  lineItems: LineItem[];
  lineItemsLeftOut?: number;
  reader: string;
};

const s3 = new S3Client({});

/**
 * Pulls the fields out of an invoice or a receipt, checks them, and looks for the
 * same invoice in other documents. For any other document it only passes the
 * classification on. Its output is the result of the whole workflow.
 */
export async function extract(input: ActivityInput): Promise<Record<string, unknown>> {
  const { classification, confidence, matchedTerms, engine } = input.priorOutput ?? {};
  const result = { s3Key: input.s3Key, classification, confidence, matchedTerms };
  if (!INVOICE_TYPES.includes(classification as string)) return result;

  let reading: Reading | string;
  const text = await storedText(input);
  try {
    reading = await read(input, text, engine === 'pdf-text');
  } catch (err) {
    // The text and the type are still worth keeping.
    if (!(err instanceof NonRetryableError)) throw err;
    reading = err.message;
  }
  if (typeof reading === 'string') return { ...result, fieldsSkipped: reading };

  const { fields, lineItems, lineItemsLeftOut } = reading;
  const checks = checkInvoice(classification as string, fields, lineItems, {
    itemsLeftOut: Boolean(lineItemsLeftOut),
    // Textract measures how sure it is. The other readers are compared with the text.
    text: reading.reader === TEXTRACT ? undefined : text,
  });
  return { ...result, ...reading, checks: [...checks, ...(await findCopies(input, fields))] };
}

/** The fields, or the reason why this file has none. */
async function read(input: ActivityInput, text: string, pdfText: boolean): Promise<Reading | string> {
  const type = (input.priorOutput?.classification ?? '') as string;
  const { detectedType = '', pageCount = 1 } = input.document ?? {};
  const maxPages = Number(process.env.MAX_EXPENSE_PAGES ?? DEFAULT_MAX_PAGES);
  const tooLong = pageCount > maxPages;

  if (pdfText || detectedType === 'txt') {
    // The rules are free. A model is only asked when they leave something open.
    const byRules = limited({ ...readInvoice(text), reader: RULES });
    const { fields, lineItems } = byRules;
    // A date that can be read in two ways is just as unclear to a model, and a
    // sender without a label is not worth paying for.
    const open = checkInvoice(type, fields, lineItems).filter(({ code }) => !['ambiguous_date', 'unsure'].includes(code));
    if (!usesBedrock() || tooLong || open.length === 0) return byRules;
    return limited({ ...(await readInvoiceWithModel({ text })), reader: modelId() });
  }
  if (!PAID_FILE_TYPES.includes(detectedType)) {
    return 'Fields are read from PDF, PNG, JPG and TXT files only';
  }
  if (tooLong) return `Fields are read from documents of up to ${maxPages} pages`;

  if (usesBedrock()) {
    const bytes = await download(process.env.RAW_BUCKET, input.s3Key!);
    return limited({ ...(await readInvoiceWithModel({ bytes, type: detectedType })), reader: modelId() });
  }
  return summarize(await analyze(input.s3Key!, detectedType, input.executionId));
}

/** A warning for every other document of this tenant that has the same invoice. */
async function findCopies(input: ActivityInput, fields: InvoiceField[]): Promise<InvoiceCheck[]> {
  const key = invoiceKey(fields);
  if (!key) return [];
  const { tenantId = DEFAULT_TENANT_ID, executionId, s3Key } = input;
  const copies = await recordInvoiceCopy({ tenantId, key, executionId, s3Key: s3Key! });
  return copies.slice(0, MAX_COPIES).map((copy) => ({
    code: 'duplicate',
    message: `The same invoice was already uploaded as ${copy.fileName}.`,
    executionId: copy.executionId,
  }));
}

async function storedText({ tenantId = DEFAULT_TENANT_ID, executionId }: ActivityInput): Promise<string> {
  const bytes = await download(process.env.ARTIFACT_BUCKET, extractedTextKey(tenantId, executionId));
  return new TextDecoder().decode(bytes);
}

async function download(Bucket: string | undefined, Key: string): Promise<Uint8Array> {
  if (!Bucket) throw new Error('Missing RAW_BUCKET or ARTIFACT_BUCKET');
  const { Body } = await s3.send(new GetObjectCommand({ Bucket, Key }));
  return Body!.transformToByteArray();
}

function limited(reading: Reading): Reading {
  const leftOut = reading.lineItems.length - MAX_LINE_ITEMS;
  return {
    ...reading,
    lineItems: reading.lineItems.slice(0, MAX_LINE_ITEMS),
    ...(leftOut > 0 && { lineItemsLeftOut: leftOut }),
  };
}

async function analyze(Name: string, type: string, executionId: string): Promise<ExpenseDocument[]> {
  const Bucket = process.env.RAW_BUCKET;
  if (!Bucket) throw new Error('Missing RAW_BUCKET');
  const S3Object = { Bucket, Name };

  return readingFile(async () => {
    if (type !== 'pdf') {
      const answer = await textract.send(new AnalyzeExpenseCommand({ Document: { S3Object } }));
      return answer.ExpenseDocuments ?? [];
    }
    const { JobId } = await textract.send(
      new StartExpenseAnalysisCommand({
        DocumentLocation: { S3Object },
        ClientRequestToken: executionId, // a retry finds the same job, see ocr-worker
      }),
    );
    const pages = await jobResult((NextToken) =>
      textract.send(new GetExpenseAnalysisCommand({ JobId, NextToken })),
    );
    return pages.flatMap((page) => page.ExpenseDocuments ?? []);
  });
}

function summarize(documents: ExpenseDocument[]): Reading {
  const found = documents
    .flatMap((document) => document.SummaryFields ?? [])
    .flatMap((field) => toField(field) ?? []);

  // A field can be on every page. Keep the clearest one, but keep each tax.
  const fields = Object.values(FIELDS).flatMap((name) => {
    const candidates = found
      .filter((field) => field.name === name)
      .sort((a, b) => b.confidence! - a.confidence!);
    if (name !== 'tax') return candidates.slice(0, 1);
    return candidates.filter(
      (tax, i) => candidates.findIndex((t) => t.label === tax.label && t.value === tax.value) === i,
    );
  });

  const lineItems = documents
    .flatMap((document) => document.LineItemGroups ?? [])
    .flatMap((group) => group.LineItems ?? [])
    .map((item) => toLineItem(item.LineItemExpenseFields ?? []))
    .filter((item) => Object.keys(item).length > 0);

  return limited({ fields, lineItems, reader: TEXTRACT });
}

function toField(field: ExpenseField): InvoiceField | undefined {
  const name = FIELDS[field.Type?.Text ?? ''];
  const value = clean(field.ValueDetection?.Text);
  if (!name || !value) return undefined;
  const label = clean(field.LabelDetection?.Text).replace(/\s*:$/, '');
  return {
    name,
    value,
    confidence: Math.round((field.ValueDetection?.Confidence ?? 0) * 10) / 10,
    ...(label && { label }),
  };
}

function toLineItem(fields: ExpenseField[]): LineItem {
  const item: LineItem = {};
  for (const field of fields) {
    const name = LINE_ITEM_FIELDS[field.Type?.Text ?? ''];
    const value = clean(field.ValueDetection?.Text);
    if (name && value) item[name] ??= value;
  }
  return item;
}

const clean = (text = '') => text.replace(/\s+/g, ' ').trim();

export const handler: Handler = async (event) =>
  runActivity('extract', event as ActivityInput, extract);
