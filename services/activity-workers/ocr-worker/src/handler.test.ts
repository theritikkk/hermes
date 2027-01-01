import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';
import { TextractClient } from '@aws-sdk/client-textract';
import { ActivityInput, NonRetryableError } from '@hermes/activity-runner';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { PDFDocument } from 'pdf-lib';
import { ocr } from './handler';

const line = (Text: string, Page?: number, Confidence = 99) => ({ BlockType: 'LINE', Text, Page, Confidence });
const page = { BlockType: 'PAGE' };

/** A PDF with these lines, each at its own height, and optionally a picture. */
async function pdf(...pages: string[][][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const lines of pages.length > 0 ? pages : [[]]) {
    const paper = doc.addPage();
    lines.forEach((columns, row) =>
      columns.forEach((text, column) => paper.drawText(text, { x: 40 + column * 200, y: 700 - row * 30, size: 12 })));
    paper.drawImage(await doc.embedPng(DOT), { x: 0, y: 0, width: 500, height: 500 });
  }
  return doc.save();
}
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('ocr worker', () => {
  let s3: any;
  let file: Uint8Array;
  const input = (detectedType: string): ActivityInput => ({
    executionId: 'ex1', tenantId: 't1', stepName: 'ocr', s3Key: `file.${detectedType}`, priorOutput: { detectedType },
  });
  /** Answers each Textract call with the next response. */
  const textract = (...responses: any[]) =>
    mock.method(TextractClient.prototype, 'send', async () => {
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    }) as any;
  const sent = (client: any, call: number) => client.mock.calls[call].arguments[0];

  beforeEach(async () => {
    file = await pdf(); // a page without text, as in a scan
    process.env.RAW_BUCKET = 'raw';
    process.env.ARTIFACT_BUCKET = 'artifacts';
    s3 = mock.method(S3Client.prototype, 'send', async () => ({
      Body: { transformToString: async () => 'plain text', transformToByteArray: async () => file },
    }));
  });
  afterEach(() => {
    mock.restoreAll();
    delete process.env.RAW_BUCKET;
    delete process.env.ARTIFACT_BUCKET;
  });

  test('an image goes through Textract, and the full text is stored in S3', async () => {
    const long = 'x'.repeat(600);
    const client = textract({ Blocks: [page, line(long, undefined, 90), line('second', undefined, 95)] });
    const result = await ocr(input('png'));

    assert.deepEqual(sent(client, 0).input.Document, { S3Object: { Bucket: 'raw', Name: 'file.png' } });
    const put = sent(s3, 0).input;
    assert.equal(put.Bucket, 'artifacts');
    assert.equal(put.Key, 'artifacts/t1/ex1/ocr/text.txt');
    assert.equal(put.Body, `${long}\nsecond`);
    assert.deepEqual(result, {
      s3Key: 'file.png', engine: 'amazon-textract', pageCount: 1, confidence: 92.5,
      characterCount: 607, textKey: put.Key, textPreview: 'x'.repeat(500),
    });
  });

  test('a PDF: waits for the job and reads every result page', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const client = textract(
      { JobId: 'job' },
      { JobStatus: 'IN_PROGRESS' },
      { JobStatus: 'SUCCEEDED', NextToken: 'more', Blocks: [page, line('one', 1), line('two', 1)] },
      { JobStatus: 'SUCCEEDED', Blocks: [page, line('three', 2)] },
    );
    const running = ocr(input('pdf'));
    while (client.mock.callCount() < 3) {
      await new Promise(setImmediate);
      mock.timers.tick(5000);
    }
    const result = await running;
    mock.timers.reset();

    assert.equal(sent(client, 0).input.ClientRequestToken, 'ex1');
    assert.equal(sent(client, 3).input.NextToken, 'more');
    assert.equal(result.pageCount, 2);
    assert.equal(sent(s3, 1).input.Body, 'one\ntwo\n\nthree');
  });

  test('text files are read directly, without paying for Textract', async () => {
    const client = textract();
    const result = await ocr(input('txt'));
    assert.equal(client.mock.callCount(), 0);
    assert.equal(result.engine, 'plain-text');
    assert.equal(sent(s3, 1).input.Body, 'plain text');
  });

  test('a page without any text is a valid result', async () => {
    textract({ Blocks: [page] });
    const result = await ocr(input('jpg'));
    assert.equal(result.characterCount, 0);
    assert.equal(result.confidence, undefined);
  });

  test('a file that Textract cannot read is not retried, throttling is', async () => {
    const error = (name: string) => Object.assign(new Error('no'), { name });
    textract(error('UnsupportedDocumentException'));
    await assert.rejects(ocr(input('png')), NonRetryableError);
    textract({ JobId: 'job' }, { JobStatus: 'FAILED', StatusMessage: 'bad' });
    await assert.rejects(ocr(input('pdf')), NonRetryableError);
    textract(error('SubscriptionRequiredException'));
    await assert.rejects(ocr(input('png')), /not enabled in this AWS account/);
    textract(error('ProvisionedThroughputExceededException'));
    await assert.rejects(ocr(input('png')), (err) => !(err instanceof NonRetryableError));
    const stored = s3.mock.calls.filter((c: any) => c.arguments[0].constructor.name === 'PutObjectCommand');
    assert.deepEqual(stored, []);
  });

  test('a PDF that contains its text is read for free, with its columns kept apart', async () => {
    const client = textract();
    file = await pdf([['Asha Traders', 'TAX INVOICE'], ['Total', '1,062.00']]);
    const result = await ocr(input('pdf'));
    assert.equal(client.mock.callCount(), 0);
    assert.equal(result.engine, 'pdf-text');
    assert.equal(sent(s3, 1).input.Body, 'Asha Traders   TAX INVOICE\nTotal   1,062.00');
  });

  test('one page that is a picture gets a note, but half of the pages have to be looked at', async () => {
    const client = textract({ JobId: 'job' }, { JobStatus: 'SUCCEEDED', Blocks: [page] });
    const text = [['B I L L T O', 'A C C O U N T'], ['A B C Traders Ltd']];
    file = await pdf(text, text, []);
    const result = await ocr(input('pdf'));
    assert.equal(result.engine, 'pdf-text');
    assert.match(sent(s3, 1).input.Body, /^BILL TO   ACCOUNT\nA B C Traders Ltd\n[^]*\n\n\[Page 3 is a picture and was not read\.\]$/);
    assert.equal(client.mock.callCount(), 0);

    file = await pdf(text, []);
    assert.equal((await ocr(input('pdf'))).engine, 'amazon-textract');
  });

  test('with a model instead of Textract', async () => {
    process.env.DOCUMENT_READER = 'bedrock';
    const client = textract();
    let answer: any = { stopReason: 'max_tokens', output: { message: { content: [{ text: 'a line' }] } } };
    const bedrock: any = mock.method(BedrockRuntimeClient.prototype, 'send', async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    try {
      const result = await ocr(input('png'));
      assert.equal(result.engine, 'amazon-bedrock');
      assert.equal(result.textCut, true);
      assert.equal(bedrock.mock.calls[0].arguments[0].input.messages[0].content[0].image.format, 'png');
      assert.equal(client.mock.callCount(), 0);

      const error = (name: string, message: string) => Object.assign(new Error(message), { name });
      answer = error('ThrottlingException', 'Too many tokens per day, please wait before trying again.');
      await assert.rejects(ocr(input('png')), NonRetryableError);
      answer = error('ThrottlingException', 'Too many requests');
      await assert.rejects(ocr(input('png')), /Too many requests/);
    } finally {
      delete process.env.DOCUMENT_READER;
    }
  });
});
