/**
 * Reads the fields of an invoice from its text, with rules instead of a paid
 * service. The text comes from the ocr step: columns are three spaces apart.
 *
 * The rules know English labels and common layouts. What they miss is a missing
 * field, which a person fills in before the approval, never an invented value.
 */
import { InvoiceField, InvoiceFieldName, LineItem, parseAmount, parseDate } from '@hermes/domain';

export const RULES = 'invoice-rules-v1';

/** The other side of an invoice, and what makes a label with it not about a name, such as "Customer ID". */
const SELLER = '(?:seller|vendor|supplier|(?:service )?provider|merchant|biller)';
const DETAIL = "(?:'?s)? ?(?:care|service|support|id|no\\b|number|code|ref|gst|tax|vat|pan\\b|phone|mobile|e?mail|copy|signature|type|category)";

/** Tried in this order, so a longer label has to come before a shorter one. */
const LABELS: [InvoiceFieldName, RegExp][] = [
  ['dueDate', /^(?:payment |bill |invoice )?due (?:date|on|by)|^date due|^payment due/i],
  ['date', /^(?:tax )?(?:invoice|bill|receipt) (?:issue )?date|^date of (?:issue|invoice)|^issue date|^issued(?: on)?(?! by)|^dated?\b(?: paid)?/i],
  ['number', /^(?:(?:tax )?invoice|inv|bill|receipt) ?(?:no\b|number|num\b|id\b|#)|^invoice(?=:)|^(?:tax )?invoice(?= \S*\d\S*$)/i],
  ['purchaseOrder', /^(?:purchase order(?! date)|p\.?o\.?(?= ?(?:no|num|#|:)))(?: ?(?:no\b|number|num\b|#))?/i],
  ['customer', new RegExp(`^(?:bill|billed|invoice|sold) ?to\\b|^to(?=:|,?$)|^recipient address|^billing (?:address|name)|^customer(?: name)?(?!${DETAIL})|^client(?: name)?(?=:|$)|^buyer(?:'s name)?(?: \\([^)]*\\))?(?!'?s? ?(?:order|ref))`, 'i')],
  ['vendor', new RegExp(`^(?:from|bill from(?=:|$)|billed by|payable to|sold (?:by|through))\\b|^(?:tax )?invoice (?:issued by|from)\\b|^(?:issued by|paid to)\\b|^${SELLER}(?: name)?(?!${DETAIL})`, 'i')],
  ['subtotal', /^sub ?-?total|^(?:total )?(?:taxable|tax base|base) (?:value|amount)|^total(?: amount)? \(?(?:before|without|net of|excl(?:uding|usive of|\.)?) ?(?:tax(?:es)?|gst|vat)?\)?|^(?:total net|net (?:amount|total))/i],
  ['amountDue', /^(?:total )?(?:amount|balance|total) (?:due|payable)(?: (?:on|by) [^₹$€£]*)?/i],
  ['total', /^(?:invoice|bill) (?:value|amount)|^(?:grand |invoice )?total(?: amount)?(?: \([^)]*\))?(?! ?(?:tax|gst|vat|items|qty|quantity|discount|in words))/i],
  ['tax', /^(?:total )?(?:(?:c|s|i|ut)?gst(?:\/utgst)?|vat|(?:sales|service|central|state|integrated) tax|cess|tax(?:es)?)(?![a-z])(?![ \/]?(?:invoice|tin\b|#|id|no\b|number|reg|discount|base|rate|\(?%))[^\d₹$€£]{0,3}(?:\(?\d{1,2}(?:\.\d+)? ?%\)?)?/i],
];
const AMOUNTS: InvoiceFieldName[] = ['subtotal', 'tax', 'total', 'amountDue'];
const DATES: InvoiceFieldName[] = ['date', 'dueDate'];
const NAMES: InvoiceFieldName[] = ['vendor', 'customer'];
/** Dates that only count if the invoice has no date of its own. */
const OTHER_DATE = /^(?:effective|transaction|payment|order) date|^paid on\b/i;
/** Labels that can be about either side. They only count if the document has no customer otherwise. */
const OTHER_CUSTOMER = /^(?:legal name|party name|guest name|recipient(?: name)?|issued to)\b/i;

/** "From" and "To" can also be a journey or a period, "Billed by" a person at the counter, and "Paid to" a payment service. */
const WEAK = /^(?:(?:bill )?from|to|billed by|(?:payable|paid) to)$/i;
const PAYEE = /^(?:payable|paid) to$/i;

/** What to use if the document has no invoice number. */
const OTHER_NUMBER = /^(?:order|booking|reference|transaction) ?(?:no\b\.?|number|id\b|#)/i;

/** The heading of the column next to the customer. */
const OTHER_ADDRESS = /@|^(?:ship(?:ping|ped)?|deliver(?:y|ed)?)(?: to\b| address)|^consignee\b|:$/i;
/** Cells such as "Customer Tax ID" and "GSTIN: 29ABC", which are never a name. */
const OTHER_LABEL = new RegExp(`^(?:customer|buyer|${SELLER})${DETAIL}|^\\p{L}[\\p{L} /]*:`, 'iu');
const TITLE = /^(?:[\p{L}/]+ )?(?:invoice|receipt|bill|voucher|memo)$|^(?:page|original|duplicate|copy|payment|transaction)\b|\b(?:details|summary|statement|information|id|mode|status)$/iu;
/** Words that stand next to a label for a name, but are the heading of something else. */
const HEADING = /^(?:accounts?|contact|address|(?:pin|postal|zip) code|payment|terms|notes?|status|project|reference|currency|details|(?:un)?registered|customer|buyer|description|items?|products?|qty|quantity)(?: \w+)?$|^original for|^pay to$/i;
/** The end of a line that a long company name continues after. */
const OPEN_END = /(?:\b(?:private|pvt|and|of)\.?|&)$/i;
const PAGE_NUMBER = /^page \d+(?: ?(?:of|\/) ?\d+)?$/i;
/** How sure a value is that a person should compare with the page. */
const GUESS = 50;
/** The column with the tax itself, in a table such as "Tax rate   Taxable value   Tax amount". */
const TAX_AMOUNT = /^(?:total )?(?:tax|gst|vat) (?:amount|amt)|^amount of tax/i;
/** What a font without a letter for "fi" and the like leaves in the text. */
const NO_LETTER = '\uFFFD';
const CURRENCIES: [string, RegExp][] = [
  ['INR', /₹|\bINR\b|\bRs\b|\brupees\b/gi], ['EUR', /€|\bEUR\b/g], ['GBP', /£|\bGBP\b/g], ['USD', /\bUSD\b|US\$/g],
  ['AUD', /\bAUD\b|\bA\$/g], ['CAD', /\bCAD\b|\bCA?\$/g], ['SGD', /\bSGD\b|\bS\$/g], ['AED', /\bAED\b/g],
  // Other countries have dollars too, but then the page usually says so.
  ['USD', /\$/g],
];

interface Label {
  name: InvoiceFieldName;
  label: string;
  rest: string;
}

export function readInvoice(text: string): { fields: InvoiceField[]; lineItems: LineItem[] } {
  const rows = text
    .split('\n')
    // Some documents have the colon after a label in the next column.
    .map((line) => line.trim().split(/\s{2,}|\t+/).map((cell) => cell.replace(/^:\s*/, '')))
    .map((cells) => cells.filter((cell) => cell && !PAGE_NUMBER.test(cell)))
    .filter((cells) => cells.length > 0);

  const fields: InvoiceField[] = [];
  const add = (name: InvoiceFieldName, label: string, value?: string) => {
    if (!value) return;
    const known = fields.find((field) => field.name === name && (name !== 'tax' || field.label === label));
    // The first one counts, except for the total: a page can have running totals.
    if (known && name === 'total') Object.assign(known, { value, label });
    if (!known) fields.push({ name, value, label });
  };

  const table = findTable(rows);
  /** The last row of a table, such as "Total   3   ₹50.00   ₹1,050.00". */
  let tableTotal: InvoiceField | undefined;
  let otherDate: InvoiceField | undefined;
  let otherCustomer: InvoiceField | undefined;
  let otherNumber: InvoiceField | undefined;
  const weak: InvoiceField[] = [];
  rows.forEach((cells, row) => {
    if (table && row >= table.start - 1 && row < table.end) return;
    if (/^hsn/i.test(cells[0]) && cells.length > 2 && amountsIn(cells) === 0) return; // the header of a summary of the taxes
    cells.forEach((cell, column) => {
      if (OTHER_DATE.test(cell)) {
        const [label] = cell.match(OTHER_DATE)!;
        const value = valueFor({ name: 'date', label, rest: cell.slice(label.length) }, rows, row, column);
        if (value) otherDate ??= { name: 'date', value, label };
      }
      if (OTHER_CUSTOMER.test(cell) && !rows.slice(Math.max(0, row - 3), row).some((above) => /\bbank\b/i.test(above[0]))) {
        const [label] = cell.match(OTHER_CUSTOMER)!;
        const value = valueFor({ name: 'customer', label, rest: cell.slice(label.length).replace(/^[\s:]*/, '') }, rows, row, column);
        if (value) otherCustomer ??= { name: 'customer', value, label, confidence: GUESS };
      }
      if (OTHER_NUMBER.test(cell)) {
        const [label] = cell.match(OTHER_NUMBER)!;
        const value = valueFor({ name: 'number', label, rest: cell.slice(label.length).replace(/^[\s:]*/, '') }, rows, row, column);
        if (value) otherNumber ??= { name: 'number', value, label, confidence: GUESS };
      }
      const found = labelOf(cell);
      // "Invoice to:   Customer" is one label.
      if (found?.name === 'customer' && column > 0 && labelOf(cells[column - 1])?.name === 'customer') return;
      if (found?.name === 'tax' && isTaxHeading(cells) && labelOf(rows[row + 1]?.[0] ?? '')?.name === 'tax') return;
      const value = found && valueFor(found, rows, row, column);
      if (!found || !value) return;
      if (WEAK.test(found.label) && /^\p{Ll}/u.test(value)) return; // "Payable to the order of ..."
      if (WEAK.test(found.label)) weak.push({ name: found.name, value, label: found.label, ...((!isCompany(value) || PAYEE.test(found.label)) && { confidence: GUESS }) });
      else if (found.name === 'total' && amountsIn(cells) > 1) tableTotal ??= { name: 'total', label: found.label, value };
      else add(found.name, found.label, value);
    });
  });

  if (!has(fields, 'total')) {
    const due = fields.find((field) => field.name === 'amountDue');
    if (tableTotal) fields.push(tableTotal);
    else if (due) fields.push({ ...due, name: 'total' });
  }
  if (otherDate && !has(fields, 'date')) fields.push(otherDate);
  if (!has(fields, 'number')) {
    // "INVOICE", and below it "# 1042"
    const title = rows.findIndex((cells) => cells.some((cell) => TITLE.test(cell) && /invoice/i.test(cell)));
    const value = rows[title + 1]?.map((cell) => cell.match(/^# ?(\S*\d\S*)$/)?.[1]).find(Boolean);
    if (title !== -1 && value) fields.push({ name: 'number', value, label: '#' });
    else if (otherNumber) fields.push(otherNumber);
  }
  if (table && !has(fields, 'tax')) fields.push(...taxColumns(rows[table.start - 1], rows[table.end]));
  dropRepeatedTax(fields);
  const [weakCustomer, weakVendor] = ['customer', 'vendor'].map((name) => weak.find((field) => field.name === name));
  if (weakCustomer && !has(fields, 'customer')) fields.push(weakCustomer);
  if (!has(fields, 'vendor')) {
    const found = letterhead(rows, fields.map((field) => field.value));
    const vendor: InvoiceField | undefined = found && { name: 'vendor', value: found.name, ...(!found.isSure && { confidence: GUESS }) };
    if (weakVendor && found?.isSure && !letters(found.name).startsWith(letters(weakVendor.value))) {
      // Two names: the one with the label counts if it is a company, but a person has to look.
      fields.push({ ...(weakVendor.confidence ? vendor! : weakVendor), confidence: GUESS });
    } else if (vendor && /^payable/i.test(weakVendor?.label ?? '')) fields.push(vendor); // the payee is often a bank
    else if (weakVendor ?? vendor) fields.push((weakVendor ?? vendor)!);
  }
  if (otherCustomer && !has(fields, 'customer')) {
    // "Party name" can also be the sender, for example in its bank details.
    const [customer, vendor] = [otherCustomer.value, fields.find((field) => field.name === 'vendor')?.value ?? '']
      .map((name) => letters(name.replace(new RegExp(`\\b${COMPANY}`, 'gi'), '')));
    if (!vendor || !(customer.startsWith(vendor) || vendor.startsWith(customer))) fields.push(otherCustomer);
  }
  const currency = currencyOf(text, fields);
  if (currency) fields.push({ name: 'currency', value: currency });

  for (const field of fields) {
    if (field.value.includes(NO_LETTER)) field.confidence = GUESS;
  }
  return { fields, lineItems: table ? itemsOf(rows.slice(table.start, table.end), fields) : [] };
}

/** The sum of the taxes is not one more tax. */
function dropRepeatedTax(fields: InvoiceField[]): void {
  const taxes = fields.filter((field) => field.name === 'tax');
  const sum = taxes.find((tax) => /^total/i.test(tax.label ?? ''));
  const others = taxes.filter((tax) => tax !== sum);
  if (!sum || others.length === 0) return;
  const isSame = Math.abs(others.reduce((all, tax) => all + parseAmount(tax.value)!, 0) - parseAmount(sum.value)!) <= others.length;
  // If they do not agree, one of the taxes was not found or misread.
  for (const extra of isSame ? [sum] : others) fields.splice(fields.indexOf(extra), 1);
}

/** The currency of the total. Without a sign there, the one that the page has most often. */
function currencyOf(text: string, fields: InvoiceField[]): string | undefined {
  const mostIn = (part: string) => {
    const counts = CURRENCIES.map(([code, sign]) => ({ code, count: part.match(sign)?.length ?? 0 }));
    // "$20.00" on a page that says "AUD" is not in US dollars.
    const dollar = part === text ? undefined : CURRENCIES.find(([code, sign]) => /^(?:AU|CA|SG)D$/.test(code) && text.match(sign))?.[0];
    const [best] = counts.sort((a, b) => b.count - a.count);
    if (best.count === 0) return undefined;
    return best.code === 'USD' && !/US/.test(part) && dollar ? dollar : best.code;
  };
  for (const name of ['total', 'amountDue', 'subtotal'] as const) {
    const code = mostIn(fields.find((field) => field.name === name)?.value ?? '');
    if (code) return code;
  }
  return mostIn(text);
}

const isTaxHeading = (cells: string[]) => cells.length > 2 && amountsIn(cells) === 0 && cells.some((cell) => TAX_AMOUNT.test(cell));
const has = (fields: InvoiceField[], name: InvoiceFieldName) => fields.some((field) => field.name === name);
const amountsIn = (cells: string[]) => cells.filter((cell) => parseAmount(cell) !== undefined).length;

/** The taxes in the last row of the item table, for invoices that print them nowhere else. */
function taxColumns(header: string[], last: string[]): InvoiceField[] {
  // "CGST CGST SGST" is a heading over several lines, so its columns are not known.
  if (header.some((cell) => /gst.*gst/i.test(cell))) return [];
  // The columns are counted from the right, because the first ones of the last row are often empty.
  return last.flatMap((value, column): InvoiceField[] => {
    const label = header[header.length - last.length + column] ?? '';
    if (column === 0 || labelOf(label)?.name !== 'tax' || parseAmount(value) === undefined) return [];
    return [{ name: 'tax', value, label }];
  });
}

function labelOf(cell: string): Label | undefined {
  for (const [name, pattern] of LABELS) {
    const match = cell.match(pattern);
    if (match) {
      return { name, label: match[0].replace(/[\s:-]+$/, '').replace(/\([^)]*$/, '$&)'), rest: cell.slice(match[0].length).replace(/^[\s:.,#]*(?:-\s+)?/, '') };
    }
  }
  return undefined;
}

/** The value next to the label, in the next column, or below it. */
function valueFor({ name, rest }: Label, rows: string[][], row: number, column: number): string | undefined {
  const cells = rows[row];
  const next = cells[column + 1];
  // Next to an address there can be labels of the other column. They are not its name, and neither is a note.
  const isName = NAMES.includes(name);
  // "Invoice to:   Customer" has the name somewhere else.
  if (isName && !rest && /^(?:customer|buyer)$/i.test(next ?? '')) return undefined;
  // "Bill to", and in the next line "Party name   Asha Rao"
  const [detail, person] = rows[row + 1] ?? [];
  if (isName && !rest && !next && person && OTHER_CUSTOMER.test(detail)) return valueIn(name, person);
  const nextRows = rows.slice(row + 1, row + 4).filter((r) => !isName || !(labelOf(r[0]) || isSentence(r[0])));
  const below = nextRows[0] ?? [];
  // "($20.00)" below a label is the same amount in another currency. The first one is then above.
  const above = AMOUNTS.includes(name) && cells.length === 1 && /^\(.*\)$/.test(below[0] ?? '') && rows[row - 1]?.length === 1 ? rows[row - 1][0] : '';
  // In a summary of the taxes, the heading says which of the amounts is the tax.
  const heading = name === 'tax' && column === 0 ? rows.slice(Math.max(0, row - 4), row).reverse().find((r) => isTaxHeading(r) && r.length === cells.length) : undefined;
  const candidates = [
    rest,
    heading ? cells[heading.findIndex((cell) => TAX_AMOUNT.test(cell))] : '',
    above,
    // The amount is the last column, after a rate for example.
    ...(AMOUNTS.includes(name) ? cells.slice(column + 1).reverse() : [next && !labelOf(next) ? next : '']),
    // Below a row of labels there is a row with as many values.
    ...(isName
      ? nextRows.map((r) => r[r.length === cells.length ? column : Math.min(column, r.length - 1)])
      : [below.length === cells.length ? below[column] : cells.length === 1 ? below[0] : '']),
  ];
  for (const candidate of candidates) {
    const value = candidate && valueIn(name, candidate);
    if (value) return isName ? withNextLine(value, rows.slice(row + (candidate === rest || candidate === next ? 1 : 2), row + 5)) : value;
  }
  return undefined;
}

/** "Example Technologies Private", and in the next line "Limited". */
function withNextLine(name: string, below: string[][]): string {
  if (!OPEN_END.test(name)) return name;
  const end = below[0]?.map((cell) => cell.match(COMPANY_LINE)?.[0]).find(Boolean);
  return end ? `${name} ${end}` : name;
}

/** The part of a text that can be the value of this field. */
function valueIn(name: InvoiceFieldName, text: string): string | undefined {
  if (DATES.includes(name)) {
    if (!parseDate(text)) return undefined;
    // Only the date, without what follows it.
    const words = text.split(' ');
    for (let count = 1; count <= words.length; count++) {
      const start = words.slice(0, count).join(' ');
      if (parseDate(start)) return start.replace(/[,;.]$/, '');
    }
    return undefined;
  }
  if (AMOUNTS.includes(name)) {
    if (/^(?:on|of)\b/i.test(text)) return undefined; // "Tax 15% on $20.00"
    const last = text.split(' ').at(-1)!;
    if (parseDate(text) && /^\d{4}$/.test(last)) return undefined;
    if (parseAmount(text) !== undefined) return text;
    // "(18% on $20.00)" says what the tax was calculated from.
    return parseAmount(last) === undefined || /%|^[^(]*\)$/.test(last) ? undefined : last;
  }
  if (labelOf(text)) return undefined;
  if (NAMES.includes(name)) {
    if (parseDate(text)) return undefined;
    const isOther = [OTHER_ADDRESS, OTHER_LABEL, OTHER_DATE, OTHER_CUSTOMER, TITLE, HEADING].some((pattern) => pattern.test(text)) || isSentence(text);
    return /\p{L}{2}/u.test(text) && !isOther ? withoutAddress(text) : undefined;
  }
  // Numbers of invoices and orders have a digit.
  const word = text.split(' ').find((part) => /\d/.test(part));
  return word?.replace(/[,;.]$/, '');
}

const COMPANY = '(?:inc|llc|llp|ltd|limited|pvt|private|co|corp|plc|gmbh)\\b';
const COMPANY_START = new RegExp(`^${COMPANY}`, 'i');
/** The words of a company at the start of a line, such as "Limited on behalf of:". */
const COMPANY_LINE = new RegExp(`^${COMPANY}(?: ${COMPANY})*`, 'i');
const COMPANY_END = new RegExp(`\\b${COMPANY}\\.?$`, 'i');

/** "Asha Retail Limited (trading as Asha)" is a company too. */
const isCompany = (name: string) => COMPANY_END.test(name.replace(/\s*\([^)]*\)$/, ''));

/** "Add your details in the settings." and "(not for payments)" are notes on the page, not names. */
const isSentence = (text: string) => /^\(.*\)$/.test(text) || /\.$/.test(text) && !COMPANY_END.test(text) && (text.match(/(?<= )\p{Ll}+\b/gu) ?? []).length > 2;

/** "Asha Traders Ltd, Plot 9, Pune" is a name with an address. "Rao, Shah and Partners" is only a name. */
function withoutAddress(name: string): string {
  // The older name of a company can go on in the next line, without the closing bracket.
  const text = name.replace(/\s*\((?:formerly\b.*|[^)]*$)/i, '') || name;
  const parts = text.split(/,\s*/);
  let end = 1;
  while (COMPANY_START.test(parts[end] ?? '')) end++; // "Cloudpeak, Inc."
  const first = parts.slice(0, end).join(', ');
  return COMPANY_END.test(first) || /\d/.test(parts.slice(end).join()) ? first : text;
}

/** The part of an email or web address that is often the name of the sender. */
const DOMAIN = /[@.]([a-z\d-]{4,})\.(?:com|in|co|net|org|io|biz|info|us|uk|eu)\b/gi;
const FOR = /^(?:[Ff]or|FOR)\s+(\p{Lu}.*)/u;
const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Without a label, the sender is a name at the top of the page: the one that is in an
 * email or web address, or else a company, or else the first one. If there is
 * none at the top, it is the first company on the page. All of these can be the
 * customer or a payment service, so only a company in the first place is sure.
 */
function letterhead(rows: string[][], taken: string[]): { name: string; isSure: boolean } | undefined {
  const isName = (cell: string) =>
    /\p{L}{2}/u.test(cell) && ![TITLE, HEADING, OTHER_CUSTOMER].some((pattern) => pattern.test(cell)) && !labelOf(cell) &&
    !/[:@]|^\d|^for\b/i.test(cell) && !taken.includes(cell) && !parseDate(cell) && !isSentence(cell);
  const names = rows.flatMap((cells, row) =>
    cells.filter((cell, column) => isName(cell) && !OTHER_CUSTOMER.test(cells[column - 1] ?? '')).map((cell) => {
      const name = withoutAddress(withNextLine(cell, rows.slice(row + 1, row + 2)));
      // A row with many columns is a table. "AB" is a logo.
      return { name, isCompany: isCompany(name), isTop: row < 6 && cells.length < 4, isShort: cell.length < 4 };
    }),
  );
  const domains = [...rows.flat().join(' ').matchAll(DOMAIN)].map(([, domain]) => letters(domain));
  const top = names.filter(({ isTop }) => isTop);
  const isOwn = ({ name }: { name: string }) =>
    letters(name).length > 3 && domains.some((domain) => letters(name).startsWith(domain) || domain.startsWith(letters(name)));

  // "For Asha Traders Ltd" is the sender if "Authorised Signatory" is below it. Otherwise it can be the customer.
  const forCompany = (cells: string[]) =>
    cells.map((cell) => cell.match(FOR)?.[1].replace(/\s*:$/, '')).find((name) => name && isCompany(name) && !taken.includes(name) && name.split(' ').length <= 6);
  const signature = rows.map((cells, row) => (rows.slice(row, row + 5).flat().some((cell) => /^(?!.*(?:customer|receiver|buyer)).*signat/i.test(cell)) ? forCompany(cells) : undefined)).find(Boolean);
  const isFirst = (name: string) => letters(top[0]?.name ?? '') === letters(name);
  if (signature) return { name: signature, isSure: isFirst(signature) };
  const other = rows.map(forCompany).find(Boolean);
  const found = top.find(isOwn) ?? top.find((name) => name.isCompany) ?? top.find((name) => !name.isShort) ?? names.find(({ name, isCompany }) => isCompany && name.split(' ').length <= 6);
  // A brand at the top often has the name of its company below.
  if (other && !found?.isCompany) return { name: other, isSure: false };
  return found && { name: found.name, isSure: found.isCompany && found === top[0] && !other };
}

// --------------------------------------------------------------------- items

const DESCRIPTION = /\b(?:description|item|items|particulars|product|service|services)\b/i;
/** "SAC: 998314" below an item is a code, not an amount. So are the numbers at the end of a page. */
const CODE = /^(?:hsn|sac)\b[^:]* \d+$|^(?:hsn|sac|sku|upc|ean|asin|imei|gstin|pan|cin|phone|tel|mobile)\b[^:]*:/i;
/** "From March 18, 2026 to April 18, 2026" */
const PERIOD = /\d{4} ?(?:to|until|-|–) ?.*\d{4}$/i;
/** "62114990" is a tax code, "560001" a postcode and "07" a state. */
const isCode = (text: string) => /^(?:\d{6,}|0\d+)$/.test(text);
/** "Nos" and "OTH" are units, not names. */
const UNIT = /^(?:nos|pcs|oth|unt|kgs|ltr|mtr|box|set|each|unit|units|piece|pieces)\.?$/i;
/** The heading of a list without columns. */
const ONLY_ITEMS = /^(?:items?|description|particulars|products?|services?):?$/i;
const NUMBERS = /\b(?:amount|total|price|rate|qty|quantity|hours)\b/i;

function findTable(rows: string[][]): { start: number; end: number } | undefined {
  const withColumns = rows.findIndex((cells) => {
    const line = cells.join(' ');
    return DESCRIPTION.test(line) && NUMBERS.test(line) && !/\d{2}/.test(line);
  });
  const header = withColumns === -1 ? rows.findIndex((cells) => cells.length === 1 && ONLY_ITEMS.test(cells[0])) : withColumns;
  if (header === -1) return undefined;
  const start = header + 1;
  let end = rows.findIndex((cells, row) => row >= start && isSum(cells));
  if (end === -1) return undefined;
  // Groups of items can have a subtotal each.
  const isSubtotal = (cells: string[]) => labelOf(cells[0])?.name === 'subtotal';
  for (let row = end; isSubtotal(rows[end]) && row < rows.length && labelOf(rows[row][0])?.name !== 'total'; row++) {
    if (isSubtotal(rows[row])) end = row;
  }
  return { start, end };
}

/** A row such as "Subtotal   100.00", which is not an item. */
function isSum(cells: string[]): boolean {
  return cells.some((cell, column) => {
    const found = labelOf(cell);
    if (!found || !AMOUNTS.includes(found.name)) return false;
    // "Tax: 5%" can be a note about one item.
    if (column === 0) return found.name !== 'tax' || amountsIn(cells) > 0 || !!valueIn('tax', found.rest);
    // "Payment   Prepaid   Invoice value:   118.00"
    return found.name !== 'tax' && !found.rest && parseAmount(cells[column + 1]) !== undefined;
  });
}

/** Some tables have the amounts before a discount, and in the last column those after it. */
function itemsOf(rows: string[][], fields: InvoiceField[]): LineItem[] {
  const items = readItems(rows);
  const sumOf = (amounts: (string | undefined)[]) => amounts.reduce((sum, amount) => sum + (parseAmount(amount) ?? 0), 0);
  const agrees = (sum: number) =>
    fields.some(({ name, value }) => ['subtotal', 'total'].includes(name) && Math.abs(parseAmount(value)! - sum) <= items.length);
  const useLast = !agrees(sumOf(items.map(({ item }) => item.amount))) && agrees(sumOf(items.map(({ last }) => last)));
  return items.map(({ item, last }) => (useLast ? { ...item, amount: last } : item));
}

function readItems(rows: string[][]): { item: LineItem; last: string }[] {
  /** Rows with only text. The description can be above its numbers. */
  let above: string[] = [];
  return rows.flatMap((cells): { item: LineItem; last: string }[] => {
    if ((cells.length === 1 && CODE.test(cells[0])) || isSum(cells)) return [];
    // Text without columns: the numbers at the end of the line.
    const parts = cells.length > 1 ? [...cells] : splitNumbers(cells[0]);
    if (/^\d{1,3}\.?$/.test(parts[0]) && parts.length > 2) parts.shift(); // the row number
    // "1. Desk" has a row number, "998422 Desk" and "Desk 998422" a tax code.
    const own = parts[0].replace(/^(?:\d{1,3}\.|\d{6,8}(?= \p{L}))\s+/u, '').replace(/ \d{6,}$/, '');
    // Without a name in this row, the first column is a quantity.
    const numbers = parts.slice(/\p{L}/u.test(own) || isCode(own) ? 1 : 0).filter((part) => parseAmount(part) !== undefined && !isCode(part));
    const amount = numbers.at(-1);
    if (!amount) {
      above = /\p{L}/u.test(own) && parts.slice(1).every(isCode) ? [...above, own] : [];
      return [];
    }
    const named = /\p{L}/u.test(own) && !(PERIOD.test(own) && parseDate(own) && above.length > 0);
    // The first column can be a code of only digits, before the name.
    const second = parts.length > 1 && /\p{L}{3}/u.test(parts[1]) && parseAmount(parts[1]) === undefined && !UNIT.test(parts[1]) ? parts[1] : '';
    const description = named ? own : second || above.join(' ');
    above = [];
    if (!description) return [];
    if (numbers.length === 1 && parseAmount(amount) === 0) return []; // "Shipping   0.00"
    // "Nov 3 - Dec 3, 2026" below an item is not another item.
    if (numbers.length === 1 && /^(?:19|20)\d\d$/.test(amount)) return [];

    // Which columns are quantity and price is only sure if they give the amount.
    for (let i = 0; i < numbers.length - 2; i++) {
      // Some tables have the price first.
      const priceFirst = isPrice(numbers[i]) && !isPrice(numbers[i + 1]);
      const [quantity, unitPrice] = priceFirst ? [numbers[i + 1], numbers[i]] : [numbers[i], numbers[i + 1]];
      const product = (parseAmount(quantity)! / 100) * parseAmount(unitPrice)!;
      const match = numbers.slice(i + 2).find((n) => Math.abs(product - parseAmount(n)!) <= 1);
      if (match) return [{ item: { description, quantity, unitPrice, amount: match }, last: amount }];
    }
    // There can be columns between them, such as a value without tax.
    const [quantity, ...others] = numbers;
    const unitPrice = others.slice(0, -1).find((price) => parseAmount(price) !== 0 && Math.abs((parseAmount(quantity)! / 100) * parseAmount(price)! - parseAmount(amount)!) <= 1);
    return [{ item: { description, ...(unitPrice && { quantity, unitPrice }), amount }, last: amount }];
  });
}

const isPrice = (text: string) => /\p{Sc}|[.,]\d\d$/u.test(text);

function splitNumbers(line: string): string[] {
  const words = line.split(' ');
  let end = words.length;
  while (end > 1 && parseAmount(words[end - 1]) !== undefined && /\d/.test(words[end - 1])) end--;
  // "Room 12" and "Act, 2000" have no amount.
  if (words.length - end === 1 && !isPrice(words[end])) return [line];
  return [words.slice(0, end).join(' '), ...words.slice(end)];
}
