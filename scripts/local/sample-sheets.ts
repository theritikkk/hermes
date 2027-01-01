import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

/**
 * A Google Sheet in memory, for the sheets-connector: Google's sign-in, reading the
 * first column and appending rows. It does not check the signature of the sign-in.
 */
export async function startSampleSheets() {
  const rows: (string | number)[][] = [];
  /** Set to answer every request for the sheet with this error, such as 403. */
  const state = { rows, failWith: 0 };

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const answer = (status: number, body: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    if (request.url === '/token') return answer(200, { access_token: 'sample' });
    if (state.failWith) return answer(state.failWith, { error: { message: 'sample error' } });
    if (request.method === 'GET') return answer(200, rows.length ? { values: rows.map((row) => [row[0]]) } : {});
    rows.push(...JSON.parse(Buffer.concat(chunks).toString()).values);
    return answer(200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.SHEETS_API_URL = url;

  const ssm = new SSMClient({});
  const put = (Name: string, Value: string) =>
    ssm.send(new PutParameterCommand({ Name, Value, Type: 'SecureString', Overwrite: true }));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await put(`/hermes/${process.env.ENVIRONMENT}/googleServiceAccount`, JSON.stringify({
    client_email: 'hermes@example.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: `${url}/token`,
  }));

  return Object.assign(state, {
    connect: (tenantId: string) => put(`/hermes/${process.env.ENVIRONMENT}/tenants/${tenantId}/googleSheetId`, 'sample-sheet'),
  });
}
