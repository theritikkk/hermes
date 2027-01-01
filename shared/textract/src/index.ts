import { TextractClient } from '@aws-sdk/client-textract';
import { NonRetryableError } from '@hermes/activity-runner';

export const textract = new TextractClient({});

/** Less than the timeout of the functions that wait, so a slow job ends in a clear error. */
const JOB_WAIT_MS = 150_000;

/** Textract errors that say the file itself is the problem. */
const BAD_FILE_ERRORS = new Set([
  'BadDocumentException',
  'DocumentTooLargeException',
  'InvalidS3ObjectException',
  'UnsupportedDocumentException',
]);

/** Runs a Textract call. An error that a retry cannot solve becomes a NonRetryableError. */
export async function readingFile<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const { name, message } = err as Error;
    if (BAD_FILE_ERRORS.has(name)) {
      throw new NonRetryableError(`Textract cannot read this file: ${message}`);
    }
    // The free plan of AWS does not include Textract.
    if (name === 'SubscriptionRequiredException') {
      throw new NonRetryableError('Reading photos and scanned PDFs is not enabled in this AWS account');
    }
    throw err;
  }
}

interface JobPage {
  JobStatus?: string;
  StatusMessage?: string;
  NextToken?: string;
}

/**
 * Waits for a Textract job and returns every page of its result. Textract reads a
 * PDF of more than one page only in such a job.
 */
export async function jobResult<T extends JobPage>(
  getPage: (nextToken?: string) => Promise<T>,
): Promise<T[]> {
  const deadline = Date.now() + JOB_WAIT_MS;
  for (let wait = 1000; ; wait = Math.min(wait * 1.5, 5000)) {
    let page = await getPage();
    if (page.JobStatus === 'FAILED') {
      throw new NonRetryableError(`Textract failed: ${page.StatusMessage ?? 'no reason given'}`);
    }
    if (page.JobStatus !== 'IN_PROGRESS') {
      const pages = [page];
      while (page.NextToken) {
        page = await getPage(page.NextToken);
        pages.push(page);
      }
      return pages;
    }
    if (Date.now() + wait > deadline) throw new Error('Textract is still working on this file');
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
