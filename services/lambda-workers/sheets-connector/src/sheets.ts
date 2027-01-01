import { createSign } from 'node:crypto';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const TIMEOUT_MS = 10_000;

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

/** A problem that trying again does not solve. The message is for the user. */
export class DeliveryError extends Error {}

export function parseServiceAccount(json: string): ServiceAccount {
  try {
    const { client_email, private_key, token_uri } = JSON.parse(json);
    if (client_email && private_key && token_uri) return { client_email, private_key, token_uri };
  } catch {
    // The parser's message can contain a part of the key, so it is not passed on.
  }
  throw new DeliveryError('The key of the Google service account is not complete.');
}

/** Adds the row below the others, unless its first cell is already in the first column. */
export async function addRow(
  account: ServiceAccount,
  sheetId: string,
  header: string[],
  row: (string | number)[],
): Promise<boolean> {
  const token = await accessToken(account);
  const base = `${process.env.SHEETS_API_URL ?? 'https://sheets.googleapis.com'}/v4/spreadsheets/${encodeURIComponent(sheetId)}/values`;
  const call = async (path: string, body?: object) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw await problem(response, account);
    return response.json() as Promise<{ values?: string[][] }>;
  };

  // Without the name of a tab, a range means the first one.
  const { values = [] } = await call('/A:A');
  if (values.some(([id]) => id === row[0])) return false;
  // RAW stores the text as it is. Otherwise a vendor called "=IMPORTXML(...)" would run.
  await call('/A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', {
    values: values.length === 0 ? [header, row] : [row],
  });
  return true;
}

async function problem(response: Response, account: ServiceAccount): Promise<Error> {
  const { error } = (await response.json().catch(() => ({}))) as {
    error?: { message?: string; details?: { reason?: string }[] };
  };
  if (response.status === 404) return new DeliveryError('The connected Google Sheet does not exist.');
  if (response.status === 403) {
    return new DeliveryError(
      error?.details?.some(({ reason }) => reason === 'SERVICE_DISABLED')
        ? 'The Google Sheets API is turned off in the Google Cloud project of Hermes.'
        : `Hermes may not write to the Google Sheet. Share it with ${account.client_email} as an editor.`,
    );
  }
  return new Error(`Google Sheets answered ${response.status}: ${error?.message ?? ''}`);
}

/** Signs in as the service account (RFC 7523), so nobody's own Google login is needed. */
async function accessToken({ client_email, private_key, token_uri }: ServiceAccount): Promise<string> {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: client_email, scope: SCOPE, aud: token_uri, iat: now, exp: now + 600 };
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(private_key, 'base64url');

  const response = await fetch(token_uri, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 400 || response.status === 401) {
    throw new DeliveryError('Google does not accept the key of the service account.');
  }
  if (!response.ok) throw new Error(`Google sign-in answered ${response.status}`);
  return ((await response.json()) as { access_token: string }).access_token;
}
