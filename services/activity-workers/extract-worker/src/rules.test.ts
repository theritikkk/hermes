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

  // The layouts of the next tests are from real documents, the names and values are not.
  test('a till slip: the total has a quantity, and the net total is below it', () => {
    const { values, fields, lineItems } = valuesOf(`TAX INVOICE
Example Retail India Pvt Ltd
Date: 28/01/2026
Invoice: 1234-56-S007890
CODE QTY   PRICE   AMOUNT   T
ABC 123456 1   1,180.00   1,180.00 P
1,000.00 Central tax9.00%   90.00
1,000.00 State tax 9.00%   90.00
TOTAL   1   1,180.00
UPI Online   INR 1,180.00
Total Net   1,000.00
Central tax 9.00%   90.00
Total Net   1,000.00
State tax 9.00%   90.00`);
    assert.deepEqual(values, {
      vendor: 'Example Retail India Pvt Ltd', date: '28/01/2026', number: '1234-56-S007890',
      subtotal: '1,000.00', tax: '90.00', total: '1,180.00', currency: 'INR',
    });
    assert.equal(fields.filter((f) => f.name === 'tax').length, 2);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('a shop invoice: codes, a line for each charge, and a table of the taxes', () => {
    const { values, fields, lineItems } = valuesOf(`EXAMPLE RETAIL LIMITED (trading as Example)
TAX INVOICE
Invoice No:   EX2400001
Date and Time:   13/01/2026 01:55 PM
Item Code   Item Description   Invoice value   Tax Code Net Amount
Example Memory Card 64GB
123456   Class 3 Card(123456)   1   100.00   118.0   0.0   7F   118.0
Shipping Charges   0.0
Payment Mode:   Pre-Paid   Invoice Value :   INR.118.0
Bill from Location:
Example Warehouse Pvt. Ltd, Example Road
Tax Summary
Tax Type   Tax Code   Tax Rate(%)   Taxable Value   Tax Amount   Invoice value
IGST   7F   18.00   100.00   18.00   118.00
Total Tax Amount: INR.18.00`);
    assert.deepEqual(values, {
      vendor: 'EXAMPLE RETAIL LIMITED (trading as Example)', number: 'EX2400001', date: '13/01/2026',
      subtotal: '100.00', tax: '18.00', total: '118.00', currency: 'INR',
    });
    assert.deepEqual(fields.filter((f) => f.name === 'tax').map((f) => f.label), ['IGST']);
    assert.deepEqual(lineItems, [
      { description: 'Class 3 Card(123456)', quantity: '1', unitPrice: '118.0', amount: '118.0' },
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('dollars with the tax in rupees as well, sold through another company', () => {
    const { values, fields, lineItems } = valuesOf(`Receipt
Invoice number AB12-0001
Date paid   December 22, 2026
Sold through Example Pay, LLC   Bill to
1 Example Road   Asha Rao
Description   Qty   Unit price   Tax   Amount
Example credits   1   $10.00   18%   $10.00
Subtotal   $10.00
Total excluding tax   $10.00
$1.80
IGST - India (18% on $10.00)
(₹150.00)
Total   $11.80
Charged ₹983.33 using 1 USD = 83.3333 INR`);
    assert.deepEqual(values, {
      number: 'AB12-0001', date: 'December 22, 2026', vendor: 'Example Pay, LLC', customer: 'Asha Rao',
      subtotal: '$10.00', tax: '$1.80', total: '$11.80', currency: 'USD',
    });
    assert.deepEqual(checkInvoice('receipt', fields, lineItems), []);
  });

  test('a list without columns, and a sender at the end with a letter that the font does not have', () => {
    const { values, fields, lineItems } = valuesOf(`Receipt
INVOICE ID   DATE
0a1b2c3d-0000   24 January 2026
Items
Example Plan (1 month)   ₹118.00
Total (including taxes)   ₹118.00
Total tax
IGST (18% × ₹100.00)   ₹18.00
Issued by: Exam\uFFFD India LLP, 1st Floor, Example Road, Mumbai 400001`);
    assert.deepEqual(values, {
      number: '0a1b2c3d-0000', date: '24 January 2026', total: '₹118.00', tax: '₹18.00',
      vendor: 'Exam\uFFFD India LLP', currency: 'INR',
    });
    assert.deepEqual(lineItems, [{ description: 'Example Plan (1 month)', amount: '₹118.00' }]);
    assert.deepEqual(checkInvoice('receipt', fields, lineItems).map((c) => [c.code, c.field]), [['unsure', 'vendor']]);
  });

  test('groups of items with a subtotal each, notes about a tax, and a number without a label', () => {
    const { values, fields, lineItems } = valuesOf(`Example Interior Ltd
INVOICE
# EX-0008
Date:   20 Mar 2026
Description   Quantity   Unit Price   Amount
Desk   1   70.00   $ 70.00
Tax: 10%
Lamp   2   15.00   $ 30.00
Subtotal $ 100.00
12345   Oil   10   5.00   $ 50.00
Subtotal $ 50.00
Subtotal   $ 150.00
Tax 10% on $ 150.00   $ 15.00
Total   $ 165.00`);
    assert.deepEqual(values, {
      vendor: 'Example Interior Ltd', number: 'EX-0008', date: '20 Mar 2026', subtotal: '$ 150.00',
      tax: '$ 15.00', total: '$ 165.00', currency: 'USD',
    });
    assert.deepEqual(lineItems.map((item) => item.description), ['Desk', 'Lamp', 'Oil']);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('a sender below the page, a tax number, and a date in the label of the total', () => {
    const { values } = valuesOf(`PAYMENT RECEIPT
Booking ID   Payment Mode
AB12   Cash
VAT/TIN: 12345678901
Total amount due on August 3 , 2026   $4.11
See the notes   Service Provider:
This is not a tax document   (Not to be used for payments)
Check the notes   Example Web Services, Inc.`);
    assert.equal(values.vendor, 'Example Web Services, Inc.');
    assert.equal(values.tax, undefined);
    assert.equal(values.total, '$4.11');
    assert.equal(valuesOf('PAYMENT RECEIPT\nBooking ID   Payment Mode\nNote : pay to\nExample Stays Pvt. Ltd.').values.vendor, 'Example Stays Pvt. Ltd.');
  });

  test('an online shop: a title next to the label of the seller, tax codes, and items over two pages', () => {
    const page = (items: string) => `ORDER   EX0000000001   Mode Of Payment: PREPAID
HSN   Item   Unit Price   Net   Tax Amt.
Item Details   Disc.(Rs)   Total (Rs.)
${items}
Convenience Fee   999799   5.00   0.90   5.90`;
    const { values, fields, lineItems } = valuesOf(`Seller/Consignor:   Tax Invoice
EXAMPLE RETAIL LIMITED   Original for Recipient
Tax Invoice No: EX211000000001   Dated: 15-01-2026
Recipient Address: Asha   Mobile No.   : 9000000001
G-1/100   State Code   : 07
${page('Plain Round-Neck\nTop,White,XL,123456789012 62110000\n1.0   999.00   500.00   400.00   20.00   420.00')}
An Electronic document issued under the Example Act, 2000((21 of 2000)
Regd Office: 3rd floor, Example Marg, Mumbai 400002
Page 1 of 2
${page('Knitted\nSweater   61100000\n1.0   799.00   300.00   200.00   10.00   210.00')}
Total :   2.0   100.00   610.00   31.80   641.80
Tax Summary
CGST   SGST/UTGST   IGST
Total Tax   0.00   0.00   31.80   0.00   31.80
Total Invoice Value   641.80
Total in Words : Six Hundred and Forty One Rupees Only`);
    assert.deepEqual(values, {
      vendor: 'EXAMPLE RETAIL LIMITED', number: 'EX211000000001', date: '15-01-2026', tax: '31.80',
      total: '641.80', customer: 'Asha', currency: 'INR',
    });
    assert.deepEqual(lineItems.map((item) => [item.description, item.amount]), [
      ['Plain Round-Neck Top,White,XL,123456789012', '420.00'], ['Convenience Fee', '5.90'],
      ['Knitted Sweater', '210.00'], ['Convenience Fee', '5.90'],
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('a food delivery: a name over two lines, and items before and after the discount', () => {
    const { values, fields, lineItems } = valuesOf(`TAX INVOICE
Invoice To:   Asha Rao   Invoice issued by Example Technologies Private
Limited on behalf of:
Invoice No:   0000000000000001
Date of Invoice:   19-11-2026
Sr No   Description   Unit Of Measure   Quantity   Unit Price   Amount(Rs.)   Discount   Net Assessable Value(Rs.)
1.   Pizza   OTH   2   50.00   100.00   40.00   60.00
Handling
2.   996331   OTH   1   40.00   40.00   0.00   40.00
Subtotal   100.00
CGST   2.5%   2.50
SGST/UTGST   2.5%   2.50
Total taxes   5.00
Invoice Total   105.00`);
    assert.equal(values.vendor, 'Example Technologies Private Limited');
    assert.equal(fields.filter((f) => f.name === 'tax').length, 2);
    assert.deepEqual(lineItems, [
      { description: 'Pizza', quantity: '2', unitPrice: '50.00', amount: '60.00' },
      { description: 'Handling', quantity: '1', unitPrice: '40.00', amount: '40.00' },
    ]);
    assert.deepEqual(checkInvoice('invoice', fields, lineItems), []);
  });

  test('two addresses side by side, with the name of the customer below another label', () => {
    const { values, fields } = valuesOf(`TAX INVOICE
Invoice From:   Example Limited (formerly known as Example   Invoice To:   Customer
Private Limited and Sample Technologies Private
Limited)
PAN:   AAAAA0000A   Legal Name:   Asha Rao
Invoice No:   EX01
Date of Invoice:   29-12-2026
Subtotal   100.00
CGST   9%   9.00
HSN Code   Code Description   SGST/UTGST   9%   9.00
Invoice Total   118.00`);
    assert.equal(values.vendor, 'Example Limited');
    assert.equal(values.customer, 'Asha Rao');
    // "Legal name" can be about either side.
    assert.deepEqual(checkInvoice('invoice', fields).map((c) => [c.code, c.field]), [['unsure', 'customer']]);
  });

  test('a label that can be about either side does not turn the sender into the customer', () => {
    for (const detail of ['Bank Details\nParty Name: Bright Mills Ltd', 'Pay to\nRecipient: Bright Mills Ltd', 'Legal Name: Bright Mills Limited']) {
      const { values } = valuesOf(`Bright Mills Ltd\nINVOICE\nInvoice No: 7\n${detail}`);
      assert.deepEqual([values.vendor, values.customer], ['Bright Mills Ltd', undefined], detail);
    }
    const { values } = valuesOf('INVOICE\nFrom   To\nBright Mills   Acme Traders\n1 Example Road   2 Example Road');
    assert.deepEqual([values.vendor, values.customer], ['Bright Mills', 'Acme Traders']);
    for (const label of ['To', 'To,', 'Client:', 'Bill To:   Payable To:']) {
      assert.equal(valuesOf(`INVOICE\n${label}\nAcme Traders   Bright Mills`).values.customer, 'Acme Traders', label);
    }
    assert.equal(valuesOf('Billed By   Billed To\nBright Mills   Acme Traders').values.vendor, 'Bright Mills');
  });

  test('"From" and "To" are not always names', () => {
    const namesOf = (text: string) => readInvoice(text).fields.filter(({ name }) => ['vendor', 'customer'].includes(name));
    const mills = { name: 'vendor', value: 'Bright Mills Ltd' };
    // A period, a journey, and a sentence.
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nPeriod\nFrom   To\n1 Dec 2026   31 Dec 2026'), [mills]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nReceipt\nFrom\nStation Road\nTo\nLake View'), [
      { name: 'customer', value: 'Lake View', label: 'To', confidence: 50 }, { ...mills, confidence: 50 },
    ]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nTo, the accounts department\nClient Relations Officer'), [mills]);
    // A payment service can take the money.
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nPayable to\nPayQuick Services Ltd'), [{ ...mills, confidence: 50 }]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nReceipt\nPaid to PayQuick Wallet\nBilled by: Ravi'), [{ ...mills, confidence: 50 }]);
    assert.deepEqual(namesOf('Bright Mills\nINVOICE\nPayable to: Example Bank Ltd'), [{ name: 'vendor', value: 'Bright Mills', confidence: 50 }]);
    assert.equal(valuesOf('Receipt\nDate paid: 23 Dec 2026').values.date, '23 Dec 2026');
    assert.deepEqual(namesOf('INVOICE\nPaid to\nExample Mills Ltd'), [{ name: 'vendor', value: 'Example Mills Ltd', label: 'Paid to', confidence: 50 }]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nPayable to the order of the bearer'), [mills]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nBank Details\nParty Name: Finance House Ltd'), [mills]);
    // With a company, "From" counts, and a clear label counts more.
    const from = { name: 'vendor', value: 'Example Mills Ltd', label: 'From' };
    assert.deepEqual(namesOf('INVOICE\nFrom\nExample Mills Ltd'), [from]);
    assert.deepEqual(namesOf('Bright Mills Ltd\nINVOICE\nFrom\nExample Mills Ltd'), [{ ...from, confidence: 50 }]);
    assert.deepEqual(namesOf('INVOICE\nFrom\nExample Mills Ltd\nSeller: Bright Mills Ltd'), [{ ...mills, label: 'Seller' }]);
  });

  test('headings are not names, and an empty label does not take the next one', () => {
    const { values, fields } = valuesOf(`EXAMPLE SERVICES PVT. LTD.
RETAIL INVOICE
Customer Type   Unregistered
Purchase Order Number
Purchase Order Date   05/09/2026
Bill To
Party Name   ASHA RAO
Address   1 Example Road
Invoice Number   07/INV/1
Invoice Date   15/09/2026
HSN Description   Qty   Rate   Taxable CGST CGST SGST SGST   IGST   Total
998422 Internet   1   118.00   100.00 9.00   9.00   118.00
TOTAL   118.00   100.00   %   9.00   9.00   118.00
Total Invoice value (in words)   Rupees One Hundred Eighteen Only`);
    assert.deepEqual(values, {
      vendor: 'EXAMPLE SERVICES PVT. LTD.', number: '07/INV/1', date: '15/09/2026', total: '118.00',
      customer: 'ASHA RAO', currency: 'INR',
    });
    assert.equal(fields.some((f) => f.name === 'tax'), false);
    assert.equal(valuesOf('BILL TO   ACCOUNT\nRao, Shah and Mehta   Customer C-1').values.customer, 'Rao, Shah and Mehta');
    assert.equal(valuesOf('ISSUED TO   PAID ON\nasha@example.com   29 May 2026\nDESCRIPTION').values.customer, undefined);
  });

  test('without a label, the sender is the name in the email address, or a company over two lines', () => {
    const vendor = (text: string) => readInvoice(text).fields.find((f) => f.name === 'vendor');
    assert.deepEqual(vendor('SAMPLE\nHR   INVOICE\nHayes, Rao and Mehta   Issue date   3 Dec 2026\nbilling@hayesrao.com'), {
      name: 'vendor', value: 'Hayes, Rao and Mehta', confidence: 50,
    });
    // The address can be the one of the customer, or of a payment service.
    assert.equal(vendor('INVOICE\nAcme Traders   Invoice No: A-1\nap@acmetraders.com')?.confidence, 50);
    assert.equal(vendor('PayQuick\nReceipt\nQuestions? help@payquick.com')?.confidence, 50);
    assert.equal(vendor('Example Mills Ltd\nINVOICE\nbilling@examplemills.com')?.confidence, undefined);
    // A company at the top can be the customer. The one above the signature is the sender.
    assert.deepEqual(vendor('Acme Traders Ltd   INVOICE\nTotal 5.00\nFor Example Mills Ltd\nAuthorised Signatory'), {
      name: 'vendor', value: 'Example Mills Ltd', confidence: 50,
    });
    assert.deepEqual(vendor('Example Mills Ltd   INVOICE\nFor Acme Traders Ltd\nTotal 5.00'), {
      name: 'vendor', value: 'Example Mills Ltd', confidence: 50,
    });
    assert.deepEqual(vendor('Examplo\nINVOICE\nFor questions call us\nFor Example Mills Ltd'), { name: 'vendor', value: 'Example Mills Ltd', confidence: 50 });
    assert.deepEqual(vendor('Invoicing and payments\npowered by\nExample Knowledge Services PRIVATE\nLIMITED'), {
      name: 'vendor', value: 'Example Knowledge Services PRIVATE LIMITED', confidence: 50,
    });
  });

  test('without an invoice number, the order number is a guess', () => {
    const number = (text: string) => readInvoice(text).fields.find((f) => f.name === 'number');
    assert.deepEqual(number('INVOICE\nOrder Number:   648000'), { name: 'number', value: '648000', label: 'Order Number', confidence: 50 });
    assert.equal(number('INVOICE\nOrder Number:   648000\nInvoice No: 7')?.value, '7');
  });

  test('the currency is the one of the total', () => {
    const currency = (text: string) => valuesOf(text).values.currency;
    assert.equal(currency('Total $20.00\nAbout ₹1,700.00 or ₹1,710.00'), 'USD');
    assert.equal(currency('All prices in AUD\nTotal $20.00'), 'AUD');
    assert.equal(currency('Total 20.00\nPaid Rs 20.00'), 'INR');
    assert.equal(currency('Total 20.00'), undefined);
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
