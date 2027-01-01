import type { Handler } from 'aws-lambda';
import {
  AnalyzeExpenseCommand,
  ExpenseDocument,
  ExpenseField,
  GetExpenseAnalysisCommand,
  StartExpenseAnalysisCommand,
} from '@aws-sdk/client-textract';
import { runActivity, ActivityInput, NonRetryableError } from '@hermes/activity-runner';
import { jobResult, readingFile, textract } from '@hermes/textract';

/** Textract charges about seven times more per page here than for reading the text. */
const DEFAULT_MAX_PAGES = 5;
/** Keeps the output below the size limits of Step Functions and DynamoDB. */
const MAX_LINE_ITEMS = 200;

const EXPENSE_TYPES = ['invoice', 'receipt'];
const TEXTRACT_FILE_TYPES = ['pdf', 'png', 'jpg', 'jpeg'];

/** Textract's names for the fields that are kept, and ours. */
const FIELDS: Record<string, string> = {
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
const LINE_ITEM_FIELDS: Record<string, string> = {
  ITEM: 'description',
  QUANTITY: 'quantity',
  UNIT_PRICE: 'unitPrice',
  PRICE: 'amount',
};

interface Field {
  name: string;
  value: string;
  /** Textract's confidence, 0 to 100. */
  confidence: number;
  /** What the document itself calls it, such as "CGST 9%". */
  label?: string;
}

type LineItem = Record<string, string>;

/**
 * Pulls the fields out of an invoice or a receipt. For any other document it only
 * passes the classification on. Its output is the result of the whole workflow.
 */
export async function extract(input: ActivityInput): Promise<Record<string, unknown>> {
  const { classification, confidence, matchedTerms } = input.priorOutput ?? {};
  const result = { s3Key: input.s3Key, classification, confidence, matchedTerms };

  if (!EXPENSE_TYPES.includes(classification as string)) return result;

  const { detectedType = '', pageCount = 1 } = input.document ?? {};
  if (!TEXTRACT_FILE_TYPES.includes(detectedType)) {
    return { ...result, fieldsSkipped: 'Fields are read from PDF, PNG and JPG files only' };
  }
  const maxPages = Number(process.env.MAX_EXPENSE_PAGES ?? DEFAULT_MAX_PAGES);
  if (pageCount > maxPages) {
    return { ...result, fieldsSkipped: `Fields are read from documents of up to ${maxPages} pages` };
  }

  try {
    const documents = await analyze(input.s3Key!, detectedType, input.executionId);
    return { ...result, ...summarize(documents) };
  } catch (err) {
    // The text and the type are still worth keeping.
    if (err instanceof NonRetryableError) return { ...result, fieldsSkipped: err.message };
    throw err;
  }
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

function summarize(documents: ExpenseDocument[]) {
  const found = documents
    .flatMap((document) => document.SummaryFields ?? [])
    .flatMap((field) => toField(field) ?? []);

  // A field can be on every page. Keep the clearest one, but keep each tax.
  const fields = Object.values(FIELDS).flatMap((name) => {
    const candidates = found
      .filter((field) => field.name === name)
      .sort((a, b) => b.confidence - a.confidence);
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

  return {
    fields,
    lineItems: lineItems.slice(0, MAX_LINE_ITEMS),
    ...(lineItems.length > MAX_LINE_ITEMS && { lineItemsLeftOut: lineItems.length - MAX_LINE_ITEMS }),
  };
}

function toField(field: ExpenseField): Field | undefined {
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
