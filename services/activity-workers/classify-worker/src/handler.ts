import type { Handler } from 'aws-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DEFAULT_TENANT_ID, extractedTextKey } from '@hermes/domain';
import { runActivity, ActivityInput } from '@hermes/activity-runner';
import { CLASSIFIER, classifyText } from './classifier';

const s3 = new S3Client({});

export async function classify(input: ActivityInput): Promise<Record<string, unknown>> {
  const { executionId, tenantId = DEFAULT_TENANT_ID } = input;
  const Bucket = process.env.ARTIFACT_BUCKET;
  if (!Bucket) throw new Error('Missing ARTIFACT_BUCKET');

  // Built from the execution, not read from the previous output, so a step can
  // only ever see text of its own execution.
  const { Body } = await s3.send(
    new GetObjectCommand({ Bucket, Key: extractedTextKey(tenantId, executionId) }),
  );
  const text = await Body!.transformToString();

  return {
    s3Key: input.s3Key,
    ...classifyText(text),
    classifier: CLASSIFIER,
    engine: input.priorOutput?.engine, // the extract step reads text of a PDF for free
  };
}

export const handler: Handler = async (event) =>
  runActivity('classify', event as ActivityInput, classify);
