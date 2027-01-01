import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  InvoiceField, blockingChecks, checkInvoice, invoiceKey, parseAmount, parseDate, toInvoiceRecord,
} from './invoice';

const FIELDS: InvoiceField[] = [
  { name: 'vendor', value: 'Asha Traders' },
  { name: 'number', value: 'INV-1042' },
  { name: 'date', value: '14 Dec 2026' },
  { name: 'subtotal', value: '900.00' },
  { name: 'tax', value: '81.00', label: 'CGST 9%' },
  { name: 'tax', value: '81.00', label: 'SGST 9%' },
  { name: 'total', value: '₹1,062.00' },
];
const change = (name: string, value?: string) =>
  FIELDS.flatMap((f) => (f.name !== name ? [f] : value === undefined ? [] : [{ ...f, value }]));
const codes = (...args: Parameters<typeof checkInvoice>) => checkInvoice(...args).map((c) => c.code);

describe('amounts', () => {
  for (const [text, expected] of Object.entries({
    '1,062.00': 106200, '₹1,06,200.50': 10620050, 'Rs. 500/-': 50000, '1.062,00': 106200,
    '1 062,5': 106250, '1,062': 106200, 'INR 0.05': 5, '(81.00)': -8100, '-81': -8100, '81.00-': -8100,
    '€ 12': 1200, '1062': 106200, 'INR.118.0': 11800, 'Rs500': 50000, '12.50CR': 1250, '3pcs': 300, '100 Nos': 10000,
  })) {
    test(text, () => assert.equal(parseAmount(text), expected));
  }
  test('text that is not one amount', () => {
    for (const text of ['', 'n/a', '9% 81.00', '9 81.00', '1.2.3', '12-34', '29ABCDE1234F1Z5', '64GB', '7F', 'EX2400001', '9000000001']) {
      assert.equal(parseAmount(text), undefined, text);
    }
  });
});

describe('dates', () => {
  for (const [text, iso, ambiguous] of [
    ['14 Dec 2026', '2026-12-14', false], ['14-Dec-26', '2026-12-14', false],
    ['December 14, 2026', '2026-12-14', false], ['14th December, 2026', '2026-12-14', false],
    ['2026-12-14T10:00', undefined, false], ['2026-12-14', '2026-12-14', false],
    ['14/12/2026', '2026-12-14', false], ['12/14/2026', '2026-12-14', false],
    ['05/03/2026', '2026-03-05', true], ['05.05.26', '2026-05-05', false],
    ['31/02/2026', undefined, false], ['soon', undefined, false],
  ] as const) {
    test(text, () =>
      assert.deepEqual(parseDate(text), iso && { iso, ambiguous }));
  }
});

describe('checks', () => {
  const items = [{ description: 'Chair', amount: '900.00' }];

  test('an invoice whose numbers agree has none', () => {
    assert.deepEqual(checkInvoice('invoice', FIELDS, items), []);
    assert.deepEqual(checkInvoice('invoice', change('total', '1,062.40'), items), []);
  });
  test('numbers that do not agree', () => {
    assert.deepEqual(codes('invoice', change('total', '1,162.00'), items), ['total_mismatch']);
    assert.deepEqual(codes('invoice', FIELDS, [{ amount: '700.00' }]), ['items_mismatch']);
    assert.deepEqual(codes('invoice', FIELDS, [{ amount: '1,062.00' }]), [], 'prices with tax');
    assert.deepEqual(codes('invoice', change('subtotal'), items), [], 'no subtotal on the page');
    assert.deepEqual(codes('invoice', FIELDS, [{ amount: '700.00' }], { itemsLeftOut: true }), []);
  });
  test('a total that nothing can confirm, and a tax that cannot be right', () => {
    assert.deepEqual(codes('invoice', change('subtotal')), ['not_compared']);
    assert.ok(codes('invoice', FIELDS, [], { text: 'a\n\n[Page 2 is a picture and was not read.]' }).includes('page_not_read'));
    // A discount or a charge that is printed explains the difference, but only the right way round.
    const text = (line: string, total: string) =>
      codes('invoice', change('total', total), [], { text: `${FIELDS.map((f) => f.value).join('\n')}\nSubtotal 900.00\n${line}` });
    assert.deepEqual(text('Discount   -₹100.00\nTotal 962.00', '962.00'), []);
    assert.deepEqual(text('Shipping ₹50.00\nTotal 1,112.00', '1,112.00'), []);
    assert.deepEqual(text('Discount   -₹90.00\nTotal 962.00', '962.00'), ['total_mismatch']);
    assert.deepEqual(text('Discount   ₹50.00\nTotal 1,112.00', '1,112.00'), ['total_mismatch']);
    for (const line of ['Credit card fee   100.00', 'Credit: Visa   100.00', 'Voucher no   100', 'Coupon   100']) {
      assert.deepEqual(text(`${line}\nTotal 962.00`, '962.00'), ['total_mismatch'], line);
    }
    assert.deepEqual(text('Credit note   100.00\nTotal 962.00', '962.00'), []);
    assert.deepEqual(text('Credit applied   100.00\nTotal 962.00', '962.00'), []);
    assert.deepEqual(text('Total 962.00\nCoupon for your next order: 100.00', '962.00'), ['total_mismatch']);
    const tax = [...change('tax'), { name: 'tax', value: '900.00' } as const];
    assert.deepEqual(codes('invoice', tax, [{ amount: '1,062.00' }]), ['total_mismatch', 'tax_too_high']);
  });
  test('a tax list that also has its own sum', () => {
    const taxTotal = { name: 'tax', value: '162.00', label: 'Total tax' } as const;
    assert.deepEqual(codes('invoice', [...FIELDS, taxTotal], items), []);
    assert.equal(toInvoiceRecord([...FIELDS, taxTotal]).tax, 162);
    // Two small taxes and one of zero are not a list with a sum.
    const taxes = ['0.00', '0.50', '0.50'].map((value) => ({ name: 'tax', value }) as const);
    assert.equal(toInvoiceRecord([...change('tax'), ...taxes]).tax, 1);
  });
  test('missing and unreadable values block the approval', () => {
    assert.deepEqual(blockingChecks('invoice', []).map((c) => c.field), ['vendor', 'number', 'date', 'total']);
    assert.deepEqual(blockingChecks('receipt', change('number')), []);
    assert.deepEqual(blockingChecks('invoice', change('total', 'see below')).map((c) => c.field), ['total']);
    assert.ok(blockingChecks('invoice', change('date', 'soon'))[0].blocking);
    assert.deepEqual(blockingChecks('invoice', change('vendor', '***')).map((c) => c.field), ['vendor']);
  });
  test('dates that need a look', () => {
    const due = (value: string) => [...FIELDS, { name: 'dueDate', value } as const];
    assert.deepEqual(codes('invoice', due('1 Dec 2026')), ['due_before_date']);
    assert.deepEqual(codes('invoice', due('05/06/2027')), ['ambiguous_date']);
  });
  test('a value that the document does not contain, and one that was hard to read', () => {
    const text = 'Asha\nTraders INV-1042, 14 Dec 2026. 900.00 81.00 Total 1062.00';
    assert.deepEqual(codes('invoice', FIELDS, items, { text }), []);
    assert.deepEqual(codes('invoice', change('number', 'INV-9999'), items, { text }), ['not_in_text']);
    assert.deepEqual(codes('invoice', [...change('vendor'), { name: 'vendor', value: 'A', confidence: 41 }]), ['unsure']);
  });
});

test('the record has parsed values, with the taxes added up', () => {
  assert.deepEqual(toInvoiceRecord(FIELDS), {
    vendor: 'Asha Traders', number: 'INV-1042', date: '2026-12-14', subtotal: 900, tax: 162, total: 1062,
  });
});

test('two copies of an invoice have the same key', () => {
  assert.equal(invoiceKey(FIELDS), invoiceKey(change('number', 'inv 1042')));
  assert.notEqual(invoiceKey(FIELDS), invoiceKey(change('number', 'INV-1043')));
  assert.equal(invoiceKey(change('number')), 'ashatraders|2026-12-14|106200');
  assert.equal(invoiceKey(change('vendor')), undefined);
});
