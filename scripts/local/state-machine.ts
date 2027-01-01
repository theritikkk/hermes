/**
 * Runs a workflow template from workflows/templates locally.
 *
 * Covers only what document-pipeline-v1 uses: Task states that name a Lambda, with
 * Parameters, Retry, Catch and ResultPath, and Succeed and Fail. Anything else
 * throws. Retries do not wait.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Json = Record<string, any>;
/** The template's Lambda placeholders, such as validate_worker_arn. */
export type Workers = Record<string, (input: any) => Promise<unknown>>;

export async function runStateMachine(
  template: string,
  input: Json,
  workers: Workers,
): Promise<'SUCCEEDED' | 'FAILED'> {
  const path = join(__dirname, '../../workflows/templates', `${template}.json`);
  const { StartAt, States } = JSON.parse(readFileSync(path, 'utf8'));

  let data = structuredClone(input);
  for (let name = StartAt; ; ) {
    const state = States[name];
    if (state.Type === 'Succeed') return 'SUCCEEDED';
    if (state.Type === 'Fail') return 'FAILED';
    if (state.Type !== 'Task') throw new Error(`${name}: ${state.Type} is not supported here`);

    const worker = workers[state.Resource.replace(/^\$\{(\w+)\}$/, '$1')];
    if (!worker) throw new Error(`${name}: no worker for ${state.Resource}`);
    try {
      const parameters = resolve(state.Parameters, data);
      data = place(data, state.ResultPath, await withRetries(state.Retry, () => worker(parameters)));
      name = state.Next;
    } catch (err) {
      const error = { Error: (err as Error).name, Cause: (err as Error).message };
      const caught = state.Catch?.find((c: Json) => matches(c.ErrorEquals, error.Error));
      if (!caught) return 'FAILED';
      data = place(data, caught.ResultPath, error);
      name = caught.Next;
    }
  }
}

const matches = (names: string[], error: string) =>
  names.includes('States.ALL') || names.includes(error);

async function withRetries(retriers: Json[] = [], run: () => Promise<unknown>): Promise<unknown> {
  const used = new Map<Json, number>();
  for (;;) {
    try {
      return await run();
    } catch (err) {
      const retrier = retriers.find((r) => matches(r.ErrorEquals, (err as Error).name));
      const count = used.get(retrier!) ?? 0;
      if (!retrier || count >= (retrier.MaxAttempts ?? 3)) throw err;
      used.set(retrier, count + 1);
    }
  }
}

function resolve(parameters: Json, data: Json): Json {
  return Object.fromEntries(
    Object.entries(parameters).map(([key, value]) => {
      if (!key.endsWith('.$')) return [key, value];
      const found = value.split('.').slice(1).reduce((v: any, k: string) => v?.[k], data);
      // Step Functions fails the execution when a path is missing.
      if (found === undefined) throw new Error(`${value} is not in the input`);
      return [key.slice(0, -2), found];
    }),
  );
}

/** Without a ResultPath the result replaces everything, as in Step Functions. */
function place(data: Json, resultPath: string | undefined, result: unknown): Json {
  return resultPath ? { ...data, [resultPath.slice(2)]: result } : (result as Json);
}
