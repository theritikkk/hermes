/**
 * Test support: throwaway tables in DynamoDB Local (or LocalStack).
 *
 * The *.integration.test.ts files check behaviour that only a real DynamoDB
 * engine enforces: transactions, conditions, reserved words, nested paths. They
 * are skipped unless AWS_ENDPOINT_URL_DYNAMODB is set. See TESTING.md.
 */
import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

export const dynamoDbLocalAvailable = Boolean(process.env.AWS_ENDPOINT_URL_DYNAMODB);

if (dynamoDbLocalAvailable) {
  // Always override: real credentials have no business in a local test, and
  // DynamoDB Local rejects key ids that are not plain letters and digits.
  process.env.AWS_REGION = 'ap-south-1';
  process.env.AWS_ACCESS_KEY_ID = 'local';
  process.env.AWS_SECRET_ACCESS_KEY = 'local';
  delete process.env.AWS_SESSION_TOKEN;
}

export async function createTestTable(prefix: string): Promise<string> {
  const TableName = `${prefix}-${randomUUID()}`;
  await new DynamoDBClient({}).send(
    new CreateTableCommand({
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
    }),
  );
  return TableName;
}

export async function dropTestTable(TableName: string): Promise<void> {
  await new DynamoDBClient({}).send(new DeleteTableCommand({ TableName }));
}
