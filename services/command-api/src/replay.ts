import { CopyObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ReplayPlan } from '@hermes/command-handlers';
import { artifactPrefix } from '@hermes/domain';

const s3 = new S3Client({});

/** Copies the files that the reused steps wrote, so that the new execution has its own. */
export async function copyArtifacts(plan: ReplayPlan): Promise<void> {
  const Bucket = process.env.ARTIFACT_BUCKET;
  if (!Bucket) throw new Error('Missing ARTIFACT_BUCKET');

  for (const stepName of plan.reusedSteps) {
    const from = artifactPrefix(plan.tenantId, plan.sourceExecutionId, stepName);
    const to = artifactPrefix(plan.tenantId, plan.executionId, stepName);
    // A step writes a handful of files, so one page of 1,000 is enough.
    const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: from }));
    for (const { Key } of Contents) {
      await s3.send(
        new CopyObjectCommand({
          Bucket,
          Key: to + Key!.slice(from.length),
          CopySource: `${Bucket}/${Key!.split('/').map(encodeURIComponent).join('/')}`,
        }),
      );
    }
  }
}
