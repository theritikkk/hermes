import { TextractClient } from '@aws-sdk/client-textract';

const LINES = [
  'TAX INVOICE', 'Asha Traders', 'Invoice Number: INV-1042', 'Invoice Date: 14 Dec 2026',
  'Bill To: Ravi Stores', 'Office chair   2   450.00   900.00',
  'Subtotal 900.00', 'CGST 9% 81.00', 'SGST 9% 81.00', 'Amount Due 1,062.00',
];

const field = (type: string, value: string, label?: string) => ({
  Type: { Text: type },
  ValueDetection: { Text: value, Confidence: 97.5 },
  ...(label && { LabelDetection: { Text: label } }),
});

const TEXT = {
  Blocks: [
    { BlockType: 'PAGE', Page: 1 },
    ...LINES.map((Text) => ({ BlockType: 'LINE', Page: 1, Text, Confidence: 98.4 })),
  ],
};

const EXPENSE = {
  ExpenseDocuments: [
    {
      SummaryFields: [
        field('VENDOR_NAME', 'Asha Traders'),
        field('RECEIVER_NAME', 'Ravi Stores', 'Bill To'),
        field('INVOICE_RECEIPT_ID', 'INV-1042', 'Invoice Number'),
        field('INVOICE_RECEIPT_DATE', '14 Dec 2026', 'Invoice Date'),
        field('SUBTOTAL', '900.00', 'Subtotal'),
        field('TAX', '81.00', 'CGST 9%'),
        field('TAX', '81.00', 'SGST 9%'),
        field('TOTAL', '1,062.00', 'Amount Due'),
      ],
      LineItemGroups: [
        {
          LineItems: [
            {
              LineItemExpenseFields: [
                field('ITEM', 'Office chair'), field('QUANTITY', '2'),
                field('UNIT_PRICE', '450.00'), field('PRICE', '900.00'),
              ],
            },
          ],
        },
      ],
    },
  ],
};

const JOB = { JobId: 'sample' };
const ANSWERS: Record<string, unknown> = {
  DetectDocumentTextCommand: TEXT,
  StartDocumentTextDetectionCommand: JOB,
  GetDocumentTextDetectionCommand: { JobStatus: 'SUCCEEDED', ...TEXT },
  AnalyzeExpenseCommand: EXPENSE,
  StartExpenseAnalysisCommand: JOB,
  GetExpenseAnalysisCommand: { JobStatus: 'SUCCEEDED', ...EXPENSE },
};

/** Makes Textract answer with this invoice, whatever file it is asked to read. */
export function useSampleTextract(): void {
  TextractClient.prototype.send = async (command: object) => {
    const answer = ANSWERS[command.constructor.name];
    if (!answer) throw new Error(`No sample answer for ${command.constructor.name}`);
    return answer as any;
  };
}
