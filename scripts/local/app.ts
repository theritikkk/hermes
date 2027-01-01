/**
 * The whole product on this machine, without an AWS account. See DEVELOPMENT.md.
 *
 *   docker run --rm -p 5000:5000 motoserver/moto
 *   npm run local
 */
import { createServer, IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  CognitoIdentityProviderClient,
  CreateGroupCommand,
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { startPlatform } from './platform';

const MOTO_URL = process.env.MOTO_URL ?? 'http://127.0.0.1:5000';
const PORT = Number(process.env.PORT ?? 3000);
const USER = { email: 'demo@example.com', password: 'Welcome-to-Hermes-1' };
const PAGES = join(__dirname, '../../web/app');
const CONTENT_TYPES: Record<string, string> = {
  '/index.html': 'text/html; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/styles.css': 'text/css; charset=utf-8',
};

async function main() {
  const platform = await startPlatform(MOTO_URL);
  await platform.sheets.connect('demo');
  const cognitoClientId = await createLogin();
  const config = { apiUrl: '/api', cognitoUrl: '/cognito', cognitoClientId };

  const server = createServer(async (request, response) => {
    const url = request.url!;
    try {
      if (url.startsWith('/api/')) {
        const answer = await platform.api(
          request.method!, url.slice('/api'.length), claimsOf(request), await bodyOf(request),
        );
        response.writeHead(answer.statusCode, answer.headers).end(answer.body);
        return;
      }
      if (url === '/cognito') {
        // Cognito answers browsers directly. moto refuses their CORS preflight.
        const answer = await fetch(MOTO_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-amz-json-1.1',
            'x-amz-target': String(request.headers['x-amz-target']),
          },
          body: await bodyOf(request),
        });
        response.writeHead(answer.status).end(await answer.text());
        return;
      }
      const path = url === '/' ? '/index.html' : url;
      const type = path === '/config.js' ? CONTENT_TYPES['/app.js'] : CONTENT_TYPES[path];
      if (!type) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, {
          'content-type': type,
          // The policy of infra/modules/web-app, so that a violation shows up here.
          'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ${MOTO_URL}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
        })
        .end(
          path === '/config.js'
            ? `window.HERMES_CONFIG = ${JSON.stringify(config)};\n`
            : await readFile(join(PAGES, path)),
        );
    } catch (err) {
      console.error(err);
      response.writeHead(500).end();
    }
  });
  server.listen(PORT, '127.0.0.1');

  console.log(`\nOpen http://127.0.0.1:${PORT}\nEmail     ${USER.email}\nPassword  ${USER.password} (you choose a new one)\n`);

  let shown = 0;
  for (;;) {
    await platform.pumpOutbox();
    for (const row of platform.sheets.rows.slice(shown)) console.log('Row in the sample Google Sheet:', row.join(' | '));
    shown = platform.sheets.rows.length;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** API Gateway checks the signature. Nothing does here, so this listens on 127.0.0.1 only. */
function claimsOf(request: IncomingMessage): Record<string, unknown> | undefined {
  const payload = request.headers.authorization?.split('.')[1];
  if (!payload) return undefined;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return claims.exp * 1000 > Date.now() ? claims : undefined;
}

async function bodyOf(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length > 0 ? Buffer.concat(chunks).toString() : undefined;
}

/** A user pool like infra/modules/cognito-user-pool, with one invited user. */
async function createLogin(): Promise<string> {
  // moto looks for the pool of an unsigned request in this region.
  const cognito = new CognitoIdentityProviderClient({ region: 'us-east-1' });
  const { UserPool } = await cognito.send(
    new CreateUserPoolCommand({
      PoolName: 'hermes-local',
      Schema: [{ Name: 'tenantId', AttributeDataType: 'String' }],
    }),
  );
  const UserPoolId = UserPool!.Id!;
  const { UserPoolClient } = await cognito.send(
    new CreateUserPoolClientCommand({
      UserPoolId,
      ClientName: 'web',
      ExplicitAuthFlows: ['ALLOW_USER_PASSWORD_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
    }),
  );
  await cognito.send(new CreateGroupCommand({ UserPoolId, GroupName: 'User' }));
  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId,
      Username: USER.email,
      TemporaryPassword: USER.password,
      UserAttributes: [
        { Name: 'email', Value: USER.email },
        { Name: 'custom:tenantId', Value: 'demo' },
      ],
    }),
  );
  await cognito.send(
    new AdminAddUserToGroupCommand({ UserPoolId, Username: USER.email, GroupName: 'User' }),
  );
  return UserPoolClient!.ClientId!;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
