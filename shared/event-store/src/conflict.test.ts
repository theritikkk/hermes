import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { retryOnConflict } from './conflict';

/** DynamoDB Local never reports these conflicts, so they are made up here. */
const single = Object.assign(new Error('conflict'), { name: 'TransactionConflictException' });
const cancelled = (...codes: string[]) =>
  Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

/** Fails with the given errors, one per call, then succeeds. */
function failing(...errors: Error[]) {
  const write = async () => {
    write.calls++;
    const error = errors.shift();
    if (error) throw error;
    return 'written';
  };
  write.calls = 0;
  return write;
}

describe('retryOnConflict', () => {
  test('repeats a write that met another one', async () => {
    const write = failing(single, cancelled('None', 'TransactionConflict'));
    assert.equal(await retryOnConflict(write), 'written');
    assert.equal(write.calls, 3);
  });

  test('does not repeat any other failure', async () => {
    for (const error of [
      cancelled('ConditionalCheckFailed', 'None'),
      cancelled('None', 'ThrottlingError'),
      Object.assign(new Error('old'), { name: 'ConditionalCheckFailedException' }),
      new Error('no access'),
    ]) {
      const write = failing(error);
      await assert.rejects(retryOnConflict(write), error);
      assert.equal(write.calls, 1);
    }
  });

  test('gives up in the end, with the conflict as the error', async (t) => {
    t.mock.method(Math, 'random', () => 0); // no waiting
    const write = failing(...Array(20).fill(single));
    await assert.rejects(retryOnConflict(write), single);
    assert.equal(write.calls, 14);
  });
});
