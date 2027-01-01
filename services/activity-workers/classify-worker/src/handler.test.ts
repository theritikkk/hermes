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
  insurance: `CERTIFICATE OF INSURANCE\nName of the insured: R. Rao\nDate of birth 01/01/1990\nPassport No.\nSum insured 5,00,000\nNominee: S. Rao`,
  ticket: `Electronic Reservation Slip\nPNR 0000000000\nPassenger Details\nBooking Status CNF\nCarry a passport or driving licence.`,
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
    for (const text of ['', 'The weather was good and we went for a walk.', 'education']) {
      assert.deepEqual(classifyText(text), { classification: 'general', confidence: 0, matchedTerms: [] }, text);
    }
  });

  test('matches whole words only, and repeating one does not add confidence', () => {
    assert.equal(classifyText('receipts invoiced').classification, 'general');
    assert.deepEqual(classifyText('Your invoice is here.'), classifyText('Your invoice is here. '.repeat(50)));
  });

  test('the title decides between an invoice and a receipt, and without one either is better than neither', () => {
    const page = 'Invoice number 7   Bill to Asha Rao\nAmount paid 118.00\nReceipt number 8';
    assert.equal(classifyText(page).classification, 'invoice');
    assert.equal(classifyText(`Receipt\n${page}`).classification, 'receipt');
    assert.equal(classifyText(`Tax Invoice\n${page}`).classification, 'invoice');
    assert.equal(classifyText('Receipt\nInvoice number 7   Bill to Asha Rao\nSubtotal 100.00').classification, 'receipt');
    const flight = 'PNR ABC123   Flight No EX 101\nPassenger Details\nBooking Status confirmed\nDeparture 10:00';
    assert.equal(classifyText(`TAX INVOICE\n${flight}`).classification, 'invoice');
    assert.equal(classifyText(`INVOICE\n${flight}\nGrand Total\n5,000.00`).classification, 'invoice');
    assert.equal(classifyText(`Ticket\n${flight}\nAsk for the invoice at the counter.`).classification, 'ticket');
    const report = 'Diagnosis\nPatient name Asha Rao\nPrescription\nTotal cholesterol 180';
    assert.equal(classifyText(`${report}\nInvoice\nis sent later.`).classification, 'medical_report');
    assert.equal(classifyText('This is the invoice, and the receipt is below.').classification, 'invoice');
  });

  test('one term in a long text is only a mention', () => {
    const terms = 'The cover starts after the first year and ends when the plan ends. '.repeat(40);
    assert.equal(classifyText(`${terms} Please keep the invoice.`).classification, 'general');
    assert.equal(classifyText(`Invoice\n${terms}`).classification, 'invoice');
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
