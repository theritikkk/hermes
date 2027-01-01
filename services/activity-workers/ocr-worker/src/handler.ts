import type { Handler } from 'aws-lambda';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  Block,
  DetectDocumentTextCommand,
  GetDocumentTextDetectionCommand,
  StartDocumentTextDetectionCommand,
} from '@aws-sdk/client-textract';
import { DEFAULT_TENANT_ID, extractedTextKey } from '@hermes/domain';
import { runActivity, ActivityInput, NonRetryableError } from '@hermes/activity-runner';
import { transcribe, usesBedrock } from '@hermes/bedrock';
import { jobResult, readingFile, textract } from '@hermes/textract';
import { pdfText } from './pdf-text';

const PREVIEW_CHARACTERS = 500;

const s3 = new S3Client({});

interface Extraction {
  text: string;
  engine: 'amazon-textract' | 'plain-text' | 'pdf-text' | 'amazon-bedrock';
  pageCount: number;
  /** Textract's average confidence over all lines, 0 to 100. */
  confidence?: number;
  /** The model stopped before the end of a long document. */
  textCut?: boolean;
}

/**
 * Extracts the text of the uploaded file. The full text goes to S3, because it can
 * be larger than an event may be. The output has its key and the first characters.
 */
export async function ocr(input: ActivityInput): Promise<Record<string, unknown>> {
  const { s3Key, executionId, tenantId = DEFAULT_TENANT_ID } = input;
  if (!s3Key) throw new NonRetryableError('s3Key is required for ocr');

  const { text, ...extraction } = await extract(s3Key, executionId, input.priorOutput);

  const textKey = extractedTextKey(tenantId, executionId);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket('ARTIFACT_BUCKET'),
      Key: textKey,
      Body: text,
      // The SDK leaves this out for an empty body, and S3 requires it.
      ContentLength: Buffer.byteLength(text),
      ContentType: 'text/plain; charset=utf-8',
    }),
  );

  return {
    s3Key,
    ...extraction,
    characterCount: text.length,
    textKey,
    textPreview: text.slice(0, PREVIEW_CHARACTERS),
  };
}

async function extract(
  s3Key: string,
  executionId: string,
  checked: ActivityInput['priorOutput'] = {},
): Promise<Extraction> {
  const type = checked.detectedType;
  const pageCount = Number(checked.pageCount ?? 1);
  const Bucket = bucket('RAW_BUCKET');

  if (type === 'txt' || type === 'csv') {
    const { Body } = await s3.send(new GetObjectCommand({ Bucket, Key: s3Key }));
    return { text: await Body!.transformToString(), engine: 'plain-text', pageCount: 1 };
  }
  if (type === 'pdf') {
    // Most invoices that are sent by mail have their text inside. That is exact and free.
    const pages = await pdfText(await download(Bucket, s3Key));
    if (pages) return { text: pages.join('\n\n'), engine: 'pdf-text', pageCount: pages.length };
  }
  if (usesBedrock()) {
    const { text, cut } = await transcribe({ bytes: await download(Bucket, s3Key), type: type as string });
    return {
      text, engine: 'amazon-bedrock', pageCount, ...(cut && { textCut: true }),
    };
  }

  const S3Object = { Bucket, Name: s3Key };
  return readingFile(async () => {
    if (type === 'pdf') return fromBlocks(await detectInPdf(S3Object, executionId));
    const { Blocks } = await textract.send(
      new DetectDocumentTextCommand({ Document: { S3Object } }),
    );
    return fromBlocks(Blocks ?? []);
  });
}

async function download(Bucket: string, Key: string): Promise<Uint8Array> {
  const { Body } = await s3.send(new GetObjectCommand({ Bucket, Key }));
  return Body!.transformToByteArray();
}

async function detectInPdf(
  S3Object: { Bucket: string; Name: string },
  executionId: string,
): Promise<Block[]> {
  const { JobId } = await textract.send(
    new StartDocumentTextDetectionCommand({
      DocumentLocation: { S3Object },
      // With the same token, a retry of this step finds the first job again
      // instead of paying for a second one.
      ClientRequestToken: executionId,
    }),
  );
  const pages = await jobResult((NextToken) =>
    textract.send(new GetDocumentTextDetectionCommand({ JobId, NextToken })),
  );
  return pages.flatMap((page) => page.Blocks ?? []);
}

function fromBlocks(blocks: Block[]): Extraction {
  const lines = blocks.filter((block) => block.BlockType === 'LINE');
  const pages = new Map<number, string[]>();
  for (const { Page = 1, Text = '' } of lines) {
    pages.set(Page, [...(pages.get(Page) ?? []), Text]);
  }
  const total = lines.reduce((sum, line) => sum + (line.Confidence ?? 0), 0);

  return {
    text: [...pages.values()].map((page) => page.join('\n')).join('\n\n'),
    engine: 'amazon-textract',
    pageCount: blocks.filter((block) => block.BlockType === 'PAGE').length || 1,
    ...(lines.length > 0 && { confidence: Math.round((total / lines.length) * 10) / 10 }),
  };
}

function bucket(name: 'RAW_BUCKET' | 'ARTIFACT_BUCKET'): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export const handler: Handler = async (event) =>
  runActivity('ocr', event as ActivityInput, ocr);
