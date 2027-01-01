import type { Handler } from 'aws-lambda';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PDFDocument } from 'pdf-lib';
import { runActivity, ActivityInput, NonRetryableError } from '@hermes/activity-runner';

/** Textract's limit for images. Uploads have the same limit (command-api). */
const MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_PAGES = 20;

const s3 = new S3Client({});

const startsWith = (...signature: number[]) => (bytes: Uint8Array) =>
  signature.every((byte, i) => bytes[i] === byte);

const isPdf = startsWith(0x25, 0x50, 0x44, 0x46); // %PDF
const isPng = startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const isJpeg = startsWith(0xff, 0xd8, 0xff);

function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const CONTENT_CHECKS: Record<string, (bytes: Uint8Array) => boolean> = {
  pdf: isPdf,
  png: isPng,
  jpg: isJpeg,
  jpeg: isJpeg,
  txt: isText,
  csv: isText,
};

/**
 * Checks the uploaded file before anything is spent on it: its size, that its
 * content matches its extension, and the length of a PDF.
 */
export async function validate(input: ActivityInput): Promise<Record<string, unknown>> {
  const { s3Key } = input;
  if (!s3Key) {
    throw new NonRetryableError('s3Key is required for validate');
  }
  const extension = s3Key.includes('.') ? s3Key.split('.').pop()!.toLowerCase() : undefined;
  const matchesExtension = extension ? CONTENT_CHECKS[extension] : undefined;
  if (!matchesExtension) {
    throw new NonRetryableError(`unsupported file type: ${extension ?? 'unknown'}`);
  }

  const bytes = await download(s3Key);
  if (!matchesExtension(bytes)) {
    throw new NonRetryableError(`the file is not a valid ${extension} file`);
  }

  return {
    valid: true,
    s3Key,
    detectedType: extension,
    sizeBytes: bytes.length,
    pageCount: extension === 'pdf' ? await countPages(bytes) : 1,
  };
}

async function download(Key: string): Promise<Uint8Array> {
  const Bucket = process.env.RAW_BUCKET;
  if (!Bucket) throw new Error('Missing RAW_BUCKET');

  let size: number;
  try {
    size = (await s3.send(new HeadObjectCommand({ Bucket, Key }))).ContentLength ?? 0;
  } catch (err) {
    if ((err as Error).name === 'NotFound') {
      throw new NonRetryableError('the file was not uploaded');
    }
    throw err;
  }
  if (size === 0) throw new NonRetryableError('the file is empty');
  if (size > MAX_BYTES) throw new NonRetryableError('the file is larger than 10 MB');

  const { Body } = await s3.send(new GetObjectCommand({ Bucket, Key }));
  return Body!.transformToByteArray();
}

async function countPages(bytes: Uint8Array): Promise<number> {
  const maxPages = Number(process.env.MAX_DOCUMENT_PAGES ?? DEFAULT_MAX_PAGES);
  let pages: number;
  try {
    pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
  } catch (err) {
    const encrypted = /encrypted/i.test((err as Error).message);
    throw new NonRetryableError(
      encrypted ? 'the PDF is password protected' : 'the PDF is damaged and cannot be read',
    );
  }
  if (pages > maxPages) {
    throw new NonRetryableError(`the PDF has ${pages} pages, the limit is ${maxPages}`);
  }
  return pages;
}

export const handler: Handler = async (event) =>
  runActivity('validate', event as ActivityInput, validate);
