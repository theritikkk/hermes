import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { DeliveryError, addRow, parseServiceAccount } from './sheets';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = {
  client_email: 'hermes@example.com', token_uri: 'https://token.example/token',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
};

describe('Google Sheets', () => {
  let requests: { url: string; init: any }[];
  let answers: [number, unknown][];
  const add = () => addRow(account, 'sheet', ['ID', 'Vendor'], ['e1', '=IMPORTXML("x")']);

  beforeEach(() => {
    requests = [];
    answers = [[200, { access_token: 'secret' }]];
    mock.method(globalThis, 'fetch', async (url: string, init: any) => {
      requests.push({ url, init });
      const [status, body] = answers.shift()!;
      return new Response(JSON.stringify(body), { status });
    });
  });
  afterEach(() => mock.restoreAll());

  test('signs in with a token that the key really signed', async () => {
    answers.push([200, {}], [200, {}]);
    await add();
    const [head, claims, signature] = requests[0].init.body.get('assertion').split('.');
    assert.ok(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, signature, 'base64url'));
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).iss, 'hermes@example.com');
    assert.equal(requests[1].init.headers.authorization, 'Bearer secret');
  });

  test('an empty sheet gets the header, and formulas stay text', async () => {
    answers.push([200, {}], [200, {}]);
    assert.equal(await add(), true);
    assert.match(requests[2].url, /valueInputOption=RAW/);
    assert.deepEqual(JSON.parse(requests[2].init.body).values, [['ID', 'Vendor'], ['e1', '=IMPORTXML("x")']]);
  });

  test('a row that is already there is not added again', async () => {
    answers.push([200, { values: [['ID'], ['e1']] }]);
    assert.equal(await add(), false);
    assert.equal(requests.length, 2);
  });

  test('problems that somebody has to fix are told apart from those that pass', async () => {
    const outcome = async (status: number, body: unknown = {}) => {
      answers = [[200, { access_token: 't' }], [status, body]];
      return add().then(() => assert.fail(), (err) => err);
    };
    assert.match((await outcome(403)).message, /Share it with hermes@example.com/);
    assert.match((await outcome(403, { error: { details: [{ reason: 'SERVICE_DISABLED' }] } })).message, /turned off/);
    assert.ok((await outcome(404)) instanceof DeliveryError);
    assert.ok(!((await outcome(429)) instanceof DeliveryError));
    answers = [[400, { error: 'invalid_grant' }]];
    await assert.rejects(add(), DeliveryError);
  });

  test('a broken key does not appear in the error', () => {
    assert.throws(() => parseServiceAccount('{"private_key": "TOP-SECRET'), (err: Error) =>
      err instanceof DeliveryError && !err.message.includes('TOP-SECRET'));
  });
});
