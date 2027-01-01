import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export interface InvoiceCopy {
  tenantId: string;
  /** From invoiceKey() in @hermes/domain. */
  key: string;
  executionId: string;
  s3Key: string;
}

export interface KnownCopy {
  executionId: string;
  fileName: string;
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Notes that this document has the invoice, and returns the other documents that
 * have it too. The note comes first, so of two copies read at the same moment at
 * least one finds the other. A file that is processed again is not its own copy.
 */
export async function recordInvoiceCopy(copy: InvoiceCopy): Promise<KnownCopy[]> {
  const TableName = process.env.EVENT_STORE_TABLE!;
  await doc.send(new PutCommand({ TableName, Item: item(copy, `COPY#${copy.executionId}`) }));

  const { Items = [] } = await doc.send(
    new QueryCommand({
      TableName,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :copy)',
      ExpressionAttributeValues: { ':pk': partition(copy), ':copy': 'COPY#' },
      ConsistentRead: true,
    }),
  );
  return Items.filter((other) => other.s3Key !== copy.s3Key).map(toKnownCopy);
}

/**
 * Reserves the invoice for this document when it is approved. Returns undefined,
 * or the document that was approved before it. Safe to repeat.
 */
export async function claimInvoice(copy: InvoiceCopy): Promise<KnownCopy | undefined> {
  try {
    await doc.send(
      new PutCommand({
        TableName: process.env.EVENT_STORE_TABLE!,
        Item: item(copy, 'APPROVED'),
        ConditionExpression: 'attribute_not_exists(PK) OR executionId = :me',
        ExpressionAttributeValues: { ':me': copy.executionId },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    return undefined;
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    const { executionId, fileName } = err.Item ?? {};
    return { executionId: executionId?.S ?? '', fileName: fileName?.S ?? 'another document' };
  }
}

const partition = ({ tenantId, key }: InvoiceCopy) => `INVOICE#${tenantId}#${key}`;

const item = (copy: InvoiceCopy, SK: string) => ({
  PK: partition(copy),
  SK,
  itemType: 'INVOICE',
  executionId: copy.executionId,
  s3Key: copy.s3Key,
  fileName: copy.s3Key.split('/').pop(),
});

const toKnownCopy = (row: Record<string, unknown>): KnownCopy => ({
  executionId: row.executionId as string,
  fileName: row.fileName as string,
});
