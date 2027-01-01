import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';
import { PDFDocument } from 'pdf-lib';
import { ActivityInput, NonRetryableError } from '@hermes/activity-runner';
import { validate } from './handler';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

async function pdf(pages: number): Promise<Buffer> {
  const document = await PDFDocument.create();
  for (let i = 0; i < pages; i++) document.addPage();
  return Buffer.from(await document.save());
}

describe('validate worker', () => {
  let send: any;
  const input = (s3Key?: string): ActivityInput => ({ executionId: 'ex1', stepName: 'validate', s3Key });
  const file = (content: Buffer, size = content.length) => {
    send = mock.method(S3Client.prototype, 'send', async (command: any) =>
      command.constructor.name === 'HeadObjectCommand'
        ? { ContentLength: size }
        : { Body: { transformToByteArray: async () => new Uint8Array(content) } },
    );
  };
  const rejects = (s3Key: string | undefined, message: RegExp) =>
    assert.rejects(validate(input(s3Key)), (err: Error) => {
      assert.ok(err instanceof NonRetryableError);
      assert.match(err.message, message);
      return true;
    });

  beforeEach(() => {
    process.env.RAW_BUCKET = 'raw';
    file(Buffer.from(''));
  });
  afterEach(() => {
    mock.restoreAll();
    delete process.env.RAW_BUCKET;
    delete process.env.MAX_DOCUMENT_PAGES;
  });

  test('a PDF: reports its type, size and pages', async () => {
    const content = await pdf(3);
    file(content);
    assert.deepEqual(await validate(input('docs/file.pdf')), {
      valid: true, s3Key: 'docs/file.pdf', detectedType: 'pdf', sizeBytes: content.length, pageCount: 3,
    });
    assert.deepEqual(send.mock.calls[1].arguments[0].input, { Bucket: 'raw', Key: 'docs/file.pdf' });
  });

  for (const [name, content] of Object.entries({
    'img.png': PNG, 'img.jpg': JPEG, 'img.JPEG': JPEG,
    'doc.txt': Buffer.from('नमस्ते'), 'data.csv': Buffer.from('a,b\n1,2'),
  })) {
    test(`${name} is accepted`, async () => {
      file(content);
      const result = await validate(input(name));
      assert.equal(result.detectedType, name.split('.')[1].toLowerCase());
      assert.equal(result.pageCount, 1);
    });
  }

  test('content that does not match the extension is rejected', async () => {
    file(PNG);
    await rejects('file.pdf', /not a valid pdf/);
    await rejects('file.jpg', /not a valid jpg/);
    await rejects('file.txt', /not a valid txt/);
  });

  test('PDFs that are too long, damaged or empty are rejected', async () => {
    process.env.MAX_DOCUMENT_PAGES = '2';
    file(await pdf(3));
    await rejects('long.pdf', /3 pages, the limit is 2/);
    file(Buffer.from('%PDF-1.7 and then nothing'));
    await rejects('damaged.pdf', /damaged/);
    file(Buffer.from(''));
    await rejects('empty.pdf', /empty/);
  });

  test('a file over 10 MB is rejected without downloading it', async () => {
    file(PNG, 10 * 1024 * 1024 + 1);
    await rejects('big.png', /larger than 10 MB/);
    assert.equal(send.mock.callCount(), 1);
  });

  test('a file that was never uploaded is rejected', async () => {
    mock.method(S3Client.prototype, 'send', async () => {
      throw Object.assign(new Error('x'), { name: 'NotFound' });
    });
    await rejects('missing.pdf', /not uploaded/);
  });

  test('other S3 errors can be retried', async () => {
    mock.method(S3Client.prototype, 'send', async () => {
      throw new Error('slow down');
    });
    await assert.rejects(validate(input('a.pdf')), (err) => !(err instanceof NonRetryableError));
  });

  test('missing key and unsupported types are rejected', async () => {
    await rejects(undefined, /s3Key is required/);
    await rejects('file.exe', /unsupported file type: exe/);
    await rejects('filename', /unsupported file type/);
  });
});
