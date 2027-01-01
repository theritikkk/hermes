import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { TextractClient } from '@aws-sdk/client-textract';
import { ActivityInput } from '@hermes/activity-runner';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { extract } from './handler';

const field = (type: string, value: string, confidence = 99, label?: string) => ({
  Type: { Text: type },
  ValueDetection: { Text: value, Confidence: confidence },
  ...(label && { LabelDetection: { Text: label } }),
});

const INVOICE = {
  SummaryFields: [
    field('VENDOR_NAME', 'Asha\nTraders'),
    field('INVOICE_RECEIPT_ID', 'INV-1042', 98.76, 'Invoice No:'),
    field('TOTAL', '1,000.00', 60),
    field('TOTAL', '1,062.00', 97, 'Grand Total'),
    field('TAX', '81.00', 95, 'CGST 9%'),
    field('TAX', '81.00', 96, 'SGST 9%'),
    field('OTHER', 'ignored'),
    field('DUE_DATE', ''),
  ],
  LineItemGroups: [
    { LineItems: [{ LineItemExpenseFields: [field('ITEM', 'Chair'), field('QUANTITY', '2'), field('PRICE', '900.00'), field('EXPENSE_ROW', 'x')] }] },
  ],
};

describe('extract worker', () => {
  let send: any;
  /** What the ocr step stored, and other documents with the same invoice. */
  let text: string;
  let copies: any[];
  const input = (classification: string, detectedType: string, pageCount = 1): ActivityInput => ({
    executionId: 'e1', tenantId: 't1', stepName: 'extract', s3Key: `a.${detectedType}`,
    priorOutput: { classification, confidence: 0.8, matchedTerms: ['invoice'] },
    document: { detectedType, pageCount },
  });
  const answer = (...responses: any[]) => {
    send = mock.method(TextractClient.prototype, 'send', async () => {
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    });
  };

  const model = (toolInput: unknown) =>
    mock.method(BedrockRuntimeClient.prototype, 'send', async () => ({
      stopReason: 'tool_use', output: { message: { content: [{ toolUse: { input: toolInput } }] } },
    })) as any;

  beforeEach(() => {
    process.env.RAW_BUCKET = 'raw';
    process.env.ARTIFACT_BUCKET = 'artifacts';
    text = '';
    copies = [];
    mock.method(S3Client.prototype, 'send', async () => ({
      Body: { transformToByteArray: async () => new TextEncoder().encode(text) },
    }));
    mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({ Items: copies }));
    answer();
  });
  afterEach(() => {
    mock.restoreAll();
    delete process.env.DOCUMENT_READER;
  });

  test('an invoice: keeps the clearest value of each field, every tax and the items', async () => {
    answer({ ExpenseDocuments: [INVOICE] });
    assert.deepEqual(await extract(input('invoice', 'png')), {
      s3Key: 'a.png', classification: 'invoice', confidence: 0.8, matchedTerms: ['invoice'],
      fields: [
        { name: 'number', value: 'INV-1042', confidence: 98.8, label: 'Invoice No' },
        { name: 'vendor', value: 'Asha Traders', confidence: 99 },
        { name: 'tax', value: '81.00', confidence: 96, label: 'SGST 9%' },
        { name: 'tax', value: '81.00', confidence: 95, label: 'CGST 9%' },
        { name: 'total', value: '1,062.00', confidence: 97, label: 'Grand Total' },
      ],
      lineItems: [{ description: 'Chair', quantity: '2', amount: '900.00' }],
      reader: 'amazon-textract',
      checks: [{ code: 'missing', field: 'date', message: 'The date is missing.', blocking: true }],
    });
  });

  test('a PDF receipt is read in a job, and pages that repeat a tax count once', async () => {
    answer(
      { JobId: 'job' },
      { JobStatus: 'SUCCEEDED', NextToken: 'n', ExpenseDocuments: [INVOICE] },
      { JobStatus: 'SUCCEEDED', ExpenseDocuments: [INVOICE] },
    );
    const result: any = await extract(input('receipt', 'pdf', 2));
    assert.equal(send.mock.calls[0].arguments[0].input.ClientRequestToken, 'e1');
    assert.equal(result.fields.filter((f: any) => f.name === 'tax').length, 2);
    assert.equal(result.lineItems.length, 2);
  });

  test('nothing is paid for other types, text files and long documents', async () => {
    assert.equal((await extract(input('letter', 'pdf'))).fieldsSkipped, undefined);
    assert.equal((await extract(input('invoice', 'txt'))).reader, 'invoice-rules-v1');
    assert.match((await extract(input('invoice', 'csv'))).fieldsSkipped as string, /PDF, PNG, JPG and TXT/);
    assert.match((await extract(input('invoice', 'pdf', 6))).fieldsSkipped as string, /up to 5 pages/);
    assert.equal(send.mock.callCount(), 0);
  });

  test('a file that Textract refuses keeps its type, other errors are retried', async () => {
    const error = (name: string) => Object.assign(new Error('no'), { name });
    answer(error('UnsupportedDocumentException'));
    const result = await extract(input('invoice', 'png'));
    assert.equal(result.classification, 'invoice');
    assert.match(result.fieldsSkipped as string, /cannot read/);
    answer(error('ThrottlingException'));
    await assert.rejects(extract(input('invoice', 'png')));
  });

  test('a very long table is cut, and the result says so', async () => {
    const LineItems = Array.from({ length: 250 }, (_, i) => ({ LineItemExpenseFields: [field('ITEM', `item ${i}`)] }));
    answer({ ExpenseDocuments: [{ LineItemGroups: [{ LineItems }] }] });
    const result: any = await extract(input('invoice', 'png'));
    assert.equal(result.lineItems.length, 200);
    assert.equal(result.lineItemsLeftOut, 50);
  });

  const TEXT = 'Asha Traders Ltd\nInvoice No: INV-7\nDate: 14 Dec 2026\nSubtotal: 500.00\nTotal: 500.00';
  const fromPdfText = () => {
    const request = input('invoice', 'pdf', 9);
    request.priorOutput!.engine = 'pdf-text';
    return request;
  };

  test('a PDF that contains its text is read for free, whatever its length', async () => {
    text = TEXT;
    const result: any = await extract(fromPdfText());
    assert.equal(send.mock.callCount(), 0);
    assert.equal(result.reader, 'invoice-rules-v1');
    assert.equal(result.fields.find((f: any) => f.name === 'number').value, 'INV-7');
    assert.deepEqual(result.checks, []);
  });

  test('the same invoice in another file is reported, the same file is not', async () => {
    text = TEXT;
    copies = [
      { executionId: 'e0', s3Key: 'other/first.pdf', fileName: 'first.pdf' },
      { executionId: 'older-run', s3Key: 'a.pdf', fileName: 'a.pdf' },
    ];
    const { checks }: any = await extract(fromPdfText());
    assert.deepEqual(checks.map((c: any) => [c.code, c.executionId]), [['duplicate', 'e0']]);
  });

  test('with the model: asked only if the rules leave something open', async () => {
    process.env.DOCUMENT_READER = 'bedrock';
    const calls = model({ fields: [], lineItems: [] });
    text = TEXT;
    const short = { ...fromPdfText(), document: { detectedType: 'pdf', pageCount: 1 } };
    await extract(short);
    assert.equal(calls.mock.callCount(), 0);
    text = 'Invoice, but written in an unusual way';
    await extract(short);
    assert.equal(calls.mock.callCount(), 1);
  });

  test('with the model: a value that the text does not contain is reported', async () => {
    process.env.DOCUMENT_READER = 'bedrock';
    text = TEXT;
    model({
      fields: [
        { name: 'vendor', value: 'Asha Traders' }, { name: 'number', value: 'INV-7' },
        { name: 'date', value: '14 Dec 2026' }, { name: 'total', value: '900.00' },
        { name: 'made_up_name', value: 'x' }, { name: 'total', value: '1' },
      ],
      lineItems: 'none',
    });
    const result: any = await extract(input('invoice', 'png'));
    assert.equal(result.fields.length, 4);
    assert.deepEqual(result.lineItems, []);
    assert.deepEqual(result.checks.map((c: any) => [c.code, c.field]), [['not_compared', 'total'], ['not_in_text', 'total']]);
  });
});
