import { test, describe, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';
import { classify } from './handler';
import { classifyText } from './classifier';

const SAMPLES: Record<string, string> = {
  invoice: `TAX INVOICE\nInvoice Number: INV-1042\nBill To: Asha Traders\nSubtotal 900.00\nAmount Due 1062.00`,
  receipt: `CITY MART\nCashier: 04\nSubtotal 210.00\nAmount Paid 210.00\nThank you for shopping with us`,
  bank_statement: `Statement Period 01 Nov to 30 Nov\nOpening Balance 12,000\nClosing\nBalance 9,500`,
  contract: `This Agreement is made between the parties.\nWHEREAS the Client wishes to engage... Governing Law: India`,
  resume: `Work Experience\nSoftware Engineer, 2019 to 2024\nEducation\nB.Tech\nSkills\nJava, TypeScript`,
  identity_document: `REPUBLIC OF INDIA\nPassport No. Z1234567\nNationality INDIAN\nDate of Birth 01/01/1990`,
  medical_report: `Patient: R. Rao\nHaemoglobin 13.1 (reference range 13 to 17)\nDiagnosis: mild anaemia`,
  letter: `To whom it may concern,\nI am writing about the noise on our street.\nYours faithfully,`,
};

describe('classifier', () => {
  for (const [category, text] of Object.entries(SAMPLES)) {
    test(`recognises: ${category}`, () => {
      const result = classifyText(text);
      assert.equal(result.classification, category);
      assert.ok(result.confidence > 0.5 && result.confidence < 1, String(result.confidence));
      assert.ok(result.matchedTerms.length > 0);
    });
  }

  test('without clear evidence the answer is general, with no confidence', () => {
    for (const text of ['', 'The weather was good and we went for a walk.', 'education', 'invoice receipt']) {
      assert.deepEqual(classifyText(text), { classification: 'general', confidence: 0, matchedTerms: [] }, text);
    }
  });

  test('matches whole words only, and repeating one does not add confidence', () => {
    assert.equal(classifyText('receipts invoiced').classification, 'general');
    assert.deepEqual(classifyText('invoice'), classifyText('invoice '.repeat(50)));
  });
});

describe('classify worker', () => {
  afterEach(() => mock.restoreAll());

  test('reads the text of its own execution from S3', async () => {
    process.env.ARTIFACT_BUCKET = 'artifacts';
    const send = mock.method(S3Client.prototype, 'send', async () => ({
      Body: { transformToString: async () => SAMPLES.invoice },
    })) as any;
    const result = await classify({
      executionId: 'ex1', tenantId: 't1', stepName: 'classify', s3Key: 'file.pdf',
      priorOutput: { textKey: 'artifacts/another-tenant/ex2/ocr/text.txt' },
    });
    assert.equal(send.mock.calls[0].arguments[0].input.Key, 'artifacts/t1/ex1/ocr/text.txt');
    assert.equal(result.classification, 'invoice');
    assert.equal(result.classifier, 'keyword-rules-v1');
    assert.equal(result.s3Key, 'file.pdf');
  });
});
