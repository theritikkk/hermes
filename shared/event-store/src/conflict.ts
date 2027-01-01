import { setTimeout as sleep } from 'node:timers/promises';

const ATTEMPTS = 8;
const MAX_WAIT_MS = 500;

/**
 * Runs a DynamoDB write again if it met another write to the same item.
 *
 * DynamoDB refuses one of two writes that meet in a transaction, and the SDK does
 * not repeat it. This is normal for the counters of a tenant, because the events of
 * one document arrive almost together. Failing the event instead would leave it to
 * the retry of Lambda, a minute later.
 *
 * A refused write has changed nothing, so it is safe to repeat. Gives up after
 * about a second, and Lambda's retry takes over.
 */
export async function retryOnConflict<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt === ATTEMPTS || !isConflict(error)) throw error;
      await sleep(Math.random() * Math.min(MAX_WAIT_MS, 20 * 2 ** attempt));
    }
  }
}

function isConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // A single write that met a transaction.
  if (error.name === 'TransactionConflictException') return true;
  if (error.name !== 'TransactionCanceledException') return false;
  const { CancellationReasons: reasons = [] } = error as Error & {
    CancellationReasons?: { Code?: string }[];
  };
  return reasons.some(({ Code }) => Code === 'TransactionConflict');
}
