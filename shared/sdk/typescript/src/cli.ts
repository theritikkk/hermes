#!/usr/bin/env node

/**
 * Hermes CLI  Developer and Operator Command-Line Interface
 *
 * The API address and the token come from --url and --token, or from BASE_URL and
 * AUTH_TOKEN, as in the scripts folder:
 *
 *   export BASE_URL=$(cd infra/environments/dev && terraform output -raw api_invoke_url)
 *   export AUTH_TOKEN=$(./scripts/get-token.sh)
 *   npx tsx shared/sdk/typescript/src/cli.ts document process invoice.pdf
 */

import { parseArgs } from 'node:util';
import { basename } from 'node:path';
import * as fs from 'node:fs';
import { HermesClient } from './client.js';

const HELP = `
Hermes CLI  Workflow Platform Command Line Tool

Commands:
  document process <file>        Upload a file, wait, and print the result
  execution status <id>          Status, steps and output of an execution
  execution text <id>            The text of the document
  replay trigger <id>            Process the document again as a new execution
      --from-step <step>           take over the results of the steps before it
      --reason <text>
  dlq list                       Messages that ran out of retries (Admin group)
      --max <n>                    at most 100
  dlq redrive <messageId>        Send a message again
  dlq purge <messageId>          Discard a message
      --reason <text>              required
  workflow register <file.json>  Store a workflow definition in admin-service
      --name <name> --admin-url <url> --created-by <who>

Global Options:
  --url <url>      API address (default: BASE_URL)
  --token <token>  Cognito ID token (default: AUTH_TOKEN)
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: process.env.BASE_URL },
      token: { type: 'string', default: process.env.AUTH_TOKEN },
      'admin-url': { type: 'string' },
      'from-step': { type: 'string' },
      reason: { type: 'string' },
      max: { type: 'string', default: '20' },
      name: { type: 'string' },
      'created-by': { type: 'string', default: 'cli' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [group, action, target] = positionals;
  if (values.help || !group) {
    console.log(HELP);
    return;
  }

  const client = new HermesClient({
    apiUrl: values.url ?? '',
    idToken: values.token ?? '',
    adminApiUrl: values['admin-url'],
  });
  const required = (what: string) => {
    if (!target) throw new Error(`${what} required: hermes ${group} ${action} <${what}>`);
    return target;
  };
  const print = (result: unknown) => console.log(JSON.stringify(result, null, 2));

  switch (`${group} ${action}`) {
    case 'document process': {
      const file = required('file');
      const { executionId } = await client.processDocument(basename(file), fs.readFileSync(file));
      console.error(`Processing as ${executionId}`);
      return print(await client.waitForCompletion(executionId));
    }
    case 'execution status':
      return print(await client.getExecutionStatus(required('executionId')));
    case 'execution text':
      return console.log(await client.getText(required('executionId')));
    case 'replay trigger':
      return print(
        await client.replayExecution({
          executionId: required('executionId'),
          fromStep: values['from-step'],
          reason: values.reason ?? 'CLI trigger',
        }),
      );
    case 'dlq list':
      return print(await client.listDeadLetters(Number(values.max)));
    case 'dlq redrive':
      return client.redriveDeadLetter(required('messageId'));
    case 'dlq purge':
      return client.purgeDeadLetter(required('messageId'), values.reason ?? '');
    case 'workflow register': {
      const json = JSON.parse(fs.readFileSync(required('file.json'), 'utf-8'));
      const name = values.name ?? json.name;
      if (!name) throw new Error('--name is required');
      return print(
        await client.registerWorkflow({ name, version: 1, steps: [], asl: json.asl ?? json }, values['created-by']!),
      );
    }
    default:
      throw new Error(`Unknown command: ${group} ${action ?? ''}\n${HELP}`);
  }
}

main().catch((error: Error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
