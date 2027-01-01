import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { checkInvoice } from '@hermes/domain';
import { readInvoice } from './rules';

const valuesOf = (text: string) => {
  const { fields, lineItems } = readInvoice(text);
  return { values: Object.fromEntries(fields.map((f) => [f.name, f.value])), fields, lineItems };
};

describe('invoice rules', () => {
  // The texts are what pdf-text.ts returned for three PDFs printed by a browser.
  test('labels next to an address, and a table with a tax code', () => {
    const { values, fields, lineItems } = valuesOf(`Asha Traders   TAX INVOICE
12 MG Road, Bengaluru 560001
GSTIN: 29ABCDE1234F1Z5
Bill To:
Invoice Number:   INV-1042
Ravi Stores
Invoice Date:   14 Dec 2026
Due Date:   13 Jan 2027
PO Number:   PO-778
#   Description   HSN   Qty   Rate   Amount
1   Office chair   9401   2   ₹4,500.00   ₹9,000.00
2   Desk lamp, black   9405   3   ₹1,200.00   ₹3,600.00
Subtotal   ₹12,600.00
CGST 9%   ₹1,134.00
SGST 9%   ₹1,134.00
Grand Total   ₹14,868.00`);
    assert.deepEqual(values, {
      vendor: 'Asha Traders', customer: 'Ravi Stores', number: 'INV-1042', date: '14 Dec 2026',
      dueDate: '13 Jan 2027', purchaseOrder: 'PO-778', subtotal: '₹12,600.00', tax: '₹1,134.00',
      total: '₹14,868.00', currency: 'INR',
    });
    assert.deepEqual(fields.filter((f) => f.name === 'tax').map((f) => f.label), ['CGST 9%', 'SGST 9%']);
    assert.deepEqual(lineItems[1], {
      description: 'Desk lamp, black', quantity: '3', unitPrice: '₹1,200.00', amount: '₹3,600.00',
    });
    // No label says that this is the sender, and the name does not look like a company.
    assert.deepEqual(checkInvoice('invoice', fields, lineItems).map((c) => c.code), ['unsure']);
  });

  test('values below their labels', () => {
    const { values, lineItems } = valuesOf(`INVOICE
From   Billed to
Northwind Studio Ltd   Fern & Co
Invoice no.   Issue date   Due date
2026-0317   05/11/2026   05/12/2026
Service   Hours   Rate   Total
Prototype build   12.5   £95.00   £1,187.50
Net amount   £1,187.50
VAT (20%)   £237.50
Total   £1,425.00
Balance due   £1,425.00`);
    assert.deepEqual(values, {
      vendor: 'Northwind Studio Ltd', customer: 'Fern & Co', number: '2026-0317', date: '05/11/2026',
      dueDate: '05/12/2026', subtotal: '£1,187.50', tax: '£237.50', total: '£1,425.00',
      amountDue: '£1,425.00', currency: 'GBP',
    });
    assert.equal(lineItems.length, 1);
  });

  test('labels and values with one space between them', () => {
    const { values, lineItems } = valuesOf(`Cloudpeak, Inc.
Invoice number F81C-0042
Date of issue November 3, 2026
Date due November 9, 2026
Description Qty Unit price Amount
Team plan 1 $49.00 $49.00
Nov 3 - Dec 3, 2026
Subtotal $49.00
Total $49.00`);
    assert.equal(values.number, 'F81C-0042');
    assert.equal(values.date, 'November 3, 2026');
    assert.equal(values.dueDate, 'November 9, 2026');
    assert.equal(values.total, '$49.00');
    assert.deepEqual(lineItems, [{ description: 'Team plan', quantity: '1', unitPrice: '$49.00', amount: '$49.00' }]);
  });

  // The layout of a real invoice from an online shop, with other values.
  test('a description above its numbers, a tax column, and a summary of the taxes', () => {
    const { values, fields, lineItems } = valuesOf(`TAX INVOICE
INVOICE NO : X11A001
ORDER DATE : 02-03-2026
ORDER NO : 5550001
INVOICE ISSUE DATE : 05-03-2026
BILLING ADDRESS:   SHIPPING ADDRESS:
Asha Rao   Asha Rao
1 Sample Road   1 Sample Road
City   City   GSTIN : 00AAAAA0000A0Z0
SL. No   Item   UPC   HSN   Selling Price Qty   Discount   Tax Amount   Net Amount
BLUE COTTON SHIRT
1   01112223 61010000   ₹1050.00   1   ₹0.00   ₹50.00   ₹1050.00
(000000000000000001)
Total   1   ₹0.00   ₹50.00   ₹1050.00
HSN Code   Tax Base   Tax Amount   IGST %   IGST Amount   Cess %   Cess Amount
61010000 1000.00000   ₹50.00   5.0   ₹50.00   0   ₹0.00
TAX BASE AMOUNT :   ₹1000.00
TOTAL DISCOUNT :   ₹0.00
TOTAL GST DISCOUNT * :   ₹0.00
TOTAL AMOUNT(GST INCLUDED) :   ₹1050.00
PAYMENT TENDER :   ONLINE
EXAMPLE SHOPS INDIA PVT. LTD.
Sold By: Example Shops Pvt Ltd, Warehouse Example, Plot No 9, Sample Area,Village-
Sampletown, 100000, XX
Customer Care No : +910000000000 | Customer Care Email :help@example.com`);
    assert.deepEqual(values, {
      number: 'X11A001', date: '05-03-2026', customer: 'Asha Rao', vendor: 'Example Shops Pvt Ltd',
      subtotal: '₹1000.00', tax: '₹50.00', total: '₹1050.00', currency: 'INR',
    });
    assert.deepEqual(lineItems, [
      { description: 'BLUE COTTON SHIRT', quantity: '1', unitPrice: '₹1050.00', amount: '₹1050.00' },
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems).map((c) => c.code), ['ambiguous_date']);
  });

  test('a table total counts only if there is no other', () => {
    const table = 'Item   Qty   CGST   SGST   Amount\nPen   2   9.00   9.00   118.00\nInk   1   4.50   4.50   59.00\nTotal   3   13.50   13.50   177.00';
    const { values, fields } = valuesOf(table);
    assert.equal(values.total, '177.00');
    assert.deepEqual(fields.filter((f) => f.name === 'tax').map((f) => [f.label, f.value]), [['CGST', '13.50'], ['SGST', '13.50']]);
    // A summary of the taxes after the grand total has a row called "Total" too.
    const after = valuesOf(`${table}\nGrand Total   177.00\nHSN/SAC   Taxable Value   CGST   SGST\n9608   150.00   13.50   13.50\nTotal   150.00   13.50   13.50`);
    assert.equal(after.values.total, '177.00');
    assert.equal(after.values.subtotal, undefined);
  });

  test('a tax that says what it was calculated from, and a sender below the dates', () => {
    const { values, fields, lineItems } = valuesOf(`Invoice
Invoice number   9F2A-0007
Date of issue   December 1, 2026
Date due   December 1, 2026
Acme Cloud, Inc.   Bill to
548 Market Street   Ravi Kumar
Description   Qty   Unit price   Tax   Amount
Pro plan   1   $20.00   18%   $20.00
Dec 1, 2026 – Jan 1, 2027
Subtotal   $20.00
Total excluding tax   $20.00
IGST - India (18% on $20.00)   $3.60
Total   $23.60
Amount due   $23.60 USD`);
    assert.equal(values.vendor, 'Acme Cloud, Inc.');
    assert.equal(values.customer, 'Ravi Kumar');
    assert.deepEqual(fields.find((f) => f.name === 'tax'), { name: 'tax', value: '$3.60', label: 'IGST' });
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('an invoice of an accounting program, with a summary after the total', () => {
    const { values, fields, lineItems } = valuesOf(`Tax Invoice
Asha Traders
12 MG Road
Invoice No.   Dated
AT/26-27/118   14-Dec-26
Buyer's Order No.   Dated
PO-9   10-Dec-26
Buyer (Bill to)
Ravi Stores
Sl No   Description of Goods   HSN/SAC   Quantity   Rate   per   Amount
1   Steel Bolt M8   7318   100 Nos   12.00   Nos   1,200.00
CGST   108.00
SGST   108.00
Total   100 Nos   ₹ 1,416.00
HSN/SAC   Taxable Value   CGST Rate   CGST Amount   SGST Rate   SGST Amount   Total Tax Amount
7318   1,200.00   9%   108.00   9%   108.00   216.00
Total   1,200.00   108.00   108.00   216.00`);
    assert.deepEqual(values, {
      number: 'AT/26-27/118', date: '14-Dec-26', customer: 'Ravi Stores', vendor: 'Asha Traders',
      tax: '108.00', total: '₹ 1,416.00', currency: 'INR',
    });
    assert.deepEqual(checkInvoice('invoice', fields, lineItems).map((c) => c.code), ['unsure']);
  });

  // The layouts of three more real documents, with other values.
  test('a sender in the middle of a sentence, a total below the taxes, and a tax of zero', () => {
    const { values, fields, lineItems } = valuesOf(`TAX INVOICE
Invoice To:   Asha Rao   Invoice issued by Example Foods Limited (formerly
known as Example Foods Private Limited and Sample
Technologies Private Limited) on behalf of:
GSTIN:   Unregistered   Restaurant Name:   Samplebakes
Customer Address:   A-1/100, Sample Road,   Restaurant GSTIN:   00AAAAA0000A0Z0
Invoice No:   0123456789012345   Service Description:   Restaurant Service
Date of Invoice:   23-03-2026   Category:   B2C
Sr No   Description   Unit Of Measure   Quantity   Unit Price   Amount(Rs.)   Discount   Net Assessable Value(Rs.)
1.   Order Packing Charges   OTH   1   20.00   20.00   0.00   20.00
Subtotal   20.00
Taxes   Rate
IGST   0%   0.00
CGST   2.5%   0.50
SGST/UTGST   2.5%   0.50
Total taxes   1.00
Invoice Total   21.00
Invoice total in words   Twenty One Rupees Only
Authorized Signature   Example Foods Limited.`);
    assert.deepEqual(values, {
      customer: 'Asha Rao', vendor: 'Example Foods Limited', number: '0123456789012345', date: '23-03-2026',
      subtotal: '20.00', tax: '0.50', total: '21.00', currency: 'INR',
    });
    assert.deepEqual(fields.filter((f) => f.name === 'tax').map((f) => f.label), ['IGST', 'CGST', 'SGST/UTGST']);
    assert.deepEqual(lineItems, [
      { description: 'Order Packing Charges', quantity: '1', unitPrice: '20.00', amount: '20.00' },
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('a subscription over two pages, with a note above the customer and tax codes below the items', () => {
    const { values, fields, lineItems } = valuesOf(`Tax Invoice from Example Network India Private Limited
Effective Date   Transaction ID   Invoice Number   Purchaser Email
3/18/2026   P1234567890   123456789012   asha@example.com
Billed To   Customer Tax ID
Add Custom receipt details within Admin Center.
Asha Rao   N/A
Summary
Item   Description   Rate   Quantity   Price
Premium Plan
1   From March 18, 2026 to April 18, 2026   ₹500.50   1   ₹500.50
SAC: 990000
Promotion (100% off for 3 month)
2   -   -   -₹500.50
SAC: 990000
GSTIN: 00AAAAA0000A0Z0 | PAN: AAAAA0000A | CIN: U00000XX2000XXX000000   Page 1 of 2

Tax Invoice from Example Network India Private Limited
Subtotal :   ₹0.00
CGST : 0%   ₹0.00
SGST : 0%   ₹0.00
Total :   ₹0.00`);
    assert.deepEqual(values, {
      vendor: 'Example Network India Private Limited', number: '123456789012', customer: 'Asha Rao',
      subtotal: '₹0.00', tax: '₹0.00', total: '₹0.00', date: '3/18/2026', currency: 'INR',
    });
    assert.deepEqual(lineItems, [
      { description: 'Premium Plan', quantity: '1', unitPrice: '₹500.50', amount: '₹500.50' },
      { description: 'Promotion (100% off for 3 month)', amount: '-₹500.50' },
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('a payment receipt with its colons in the second column', () => {
    const { values, fields } = valuesOf(`Transaction Details
Transaction Status   : Successful
Bill/Recharge Amount   : Rs 300
Total Amount   : Rs 300
Date & Time   : Mar 3, 2026, 5:10:20 PM
Provider Name   : Example Power Delhi
Bill Number   : 123123456
Bill Due Date   : 19/03/2026`);
    assert.deepEqual(values, {
      total: 'Rs 300', date: 'Mar 3, 2026', vendor: 'Example Power Delhi', number: '123123456',
      dueDate: '19/03/2026', currency: 'INR',
    });
    assert.deepEqual(checkInvoice('receipt', fields).map((c) => c.code), ['not_compared']);
  });

  test('names without their address, and labels that only look like one', () => {
    assert.equal(valuesOf('Seller: Cloudpeak, Inc.').values.vendor, 'Cloudpeak, Inc.');
    assert.equal(valuesOf('Seller: Cloudpeak, Inc., 5 Main Street, Austin').values.vendor, 'Cloudpeak, Inc.');
    assert.equal(valuesOf('Seller: Asha Ltd,Plot 9,Area,Pune,India').values.vendor, 'Asha Ltd');
    assert.equal(valuesOf('Seller: Rao, Shah, Mehta and Partners').values.vendor, 'Rao, Shah, Mehta and Partners');
    assert.equal(valuesOf("Buyer's Order No. 77\nCustomer ID: AB12").values.customer, undefined);
    assert.equal(valuesOf('Buyer (Bill to)\nRavi Stores').values.customer, 'Ravi Stores');
    assert.equal(valuesOf('Vendor Code: AB12\nSeller GSTIN: 29ABCDE1234F1Z5').values.vendor, undefined);
    assert.equal(valuesOf('Payment Details\nOrder Summary').values.vendor, undefined);
    assert.equal(valuesOf('Transaction Date: 1 Dec 2026\nInvoice Date: 3 Dec 2026').values.date, '3 Dec 2026');
  });

  test('what is not there stays missing', () => {
    const { fields, lineItems } = readInvoice('Please pay the invoice we talked about.');
    assert.deepEqual(fields.filter((f) => f.name !== 'vendor'), []);
    assert.deepEqual(lineItems, []);
    assert.equal(readInvoice('GSTIN: 29ABCDE1234F1Z5\nTax ID: 77').fields.some((f) => f.name === 'tax'), false);
  });
});
