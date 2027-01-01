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
const DETAIL = "(?:'?s)? ?(?:care|service|support|id|no\\b|number|code|ref|gst|tax|vat|pan\\b|phone|mobile|e?mail|copy|signature)";

/** Tried in this order, so a longer label has to come before a shorter one. */
const LABELS: [InvoiceFieldName, RegExp][] = [
  ['dueDate', /^(?:payment |bill |invoice )?due (?:date|on|by)|^date due|^payment due/i],
  ['date', /^(?:tax )?(?:invoice|bill|receipt) (?:issue )?date|^date of (?:issue|invoice)|^issue date|^issued(?: on)?(?! by)|^dated?\b/i],
  ['number', /^(?:(?:tax )?invoice|inv|bill|receipt) ?(?:no\b|number|num\b|id\b|#)|^invoice(?=:)/i],
  ['purchaseOrder', /^(?:purchase order|p\.?o\.?(?= ?(?:no|num|#|:)))(?: ?(?:no\b|number|num\b|#))?/i],
  ['customer', new RegExp(`^(?:bill|billed|invoice|sold) to\\b|^billing (?:address|name)|^customer(?: name)?(?!${DETAIL})|^buyer(?:'s name)?(?: \\([^)]*\\))?(?!'?s? ?(?:order|ref))`, 'i')],
  ['vendor', new RegExp(`^(?:from|sold by)\\b|^(?:tax )?invoice (?:issued by|from)\\b|^issued by\\b|^${SELLER}(?: name)?(?!${DETAIL})`, 'i')],
  ['subtotal', /^sub ?-?total|^(?:total )?(?:taxable|tax base|base) (?:value|amount)|^total before tax|^net (?:amount|total)/i],
  ['amountDue', /^(?:amount|balance|total) (?:due|payable)/i],
  ['total', /^(?:grand |invoice )?total(?: amount)?(?: \([^)]*\))?(?! ?(?:tax|gst|vat|items|qty|quantity|discount|in words))/i],
  ['tax', /^(?:total )?(?:(?:c|s|i|ut)?gst(?:\/utgst)?|vat|sales tax|service tax|cess|tax)\b(?! ?(?:invoice|id|no\b|number|reg|discount|base|rate|\(?%))[^\d₹$€£]{0,3}(?:\(?\d{1,2}(?:\.\d+)? ?%\)?)?/i],
];
const AMOUNTS: InvoiceFieldName[] = ['subtotal', 'tax', 'total', 'amountDue'];
const DATES: InvoiceFieldName[] = ['date', 'dueDate'];
const NAMES: InvoiceFieldName[] = ['vendor', 'customer'];
/** Dates that only count if the invoice has no date of its own. */
const OTHER_DATE = /^(?:effective|transaction) date/i;

/** The heading of the column next to the customer. */
const OTHER_ADDRESS = /^(?:ship(?:ping|ped)?|deliver(?:y|ed)?)(?: to\b| address)|^consignee\b|:$/i;
/** Cells such as "Customer Tax ID" and "GSTIN: 29ABC", which are never a name. */
const OTHER_LABEL = new RegExp(`^(?:customer|buyer|${SELLER})${DETAIL}|^\\p{L}[\\p{L} /]*:`, 'iu');
const TITLE = /^(?:tax |commercial |proforma |retail )?(?:invoice|receipt|bill)$|^(?:page|original|duplicate|copy)\b|\b(?:details|summary|statement|information)$/i;
const PAGE_NUMBER = /^page \d+(?: ?(?:of|\/) ?\d+)?$/i;
/** How sure a sender without a label is, if its name does not look like a company. */
const GUESS = 50;
const CURRENCIES: [string, RegExp][] = [
  ['INR', /₹|\bINR\b|\bRs\b/], ['EUR', /€|\bEUR\b/], ['GBP', /£|\bGBP\b/], ['USD', /\bUSD\b|US\$|\$/],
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
    if (known && name === 'total') known.value = value;
    if (!known) fields.push({ name, value, label });
  };

  const table = findTable(rows);
  /** The last row of a table, such as "Total   3   ₹50.00   ₹1,050.00". */
  let tableTotal: InvoiceField | undefined;
  let otherDate: InvoiceField | undefined;
  rows.forEach((cells, row) => {
    if (table && row >= table.start - 1 && row < table.end) return;
    if (/^hsn/i.test(cells[0]) && cells.length > 2) return; // the header of a summary of the taxes
    cells.forEach((cell, column) => {
      if (OTHER_DATE.test(cell)) {
        const [label] = cell.match(OTHER_DATE)!;
        const value = valueFor({ name: 'date', label, rest: cell.slice(label.length) }, rows, row, column);
        if (value) otherDate ??= { name: 'date', value, label };
      }
      const found = labelOf(cell);
      const value = found && valueFor(found, rows, row, column);
      if (!found || !value) return;
      if (found.name === 'total' && amountsIn(cells) > 1) tableTotal ??= { name: 'total', label: found.label, value };
      else add(found.name, found.label, value);
    });
  });

  if (!has(fields, 'total')) {
    const due = fields.find((field) => field.name === 'amountDue');
    if (tableTotal) fields.push(tableTotal);
    else if (due) fields.push({ ...due, name: 'total' });
  }
  if (otherDate && !has(fields, 'date')) fields.push(otherDate);
  if (table && !has(fields, 'tax')) fields.push(...taxColumns(rows[table.start - 1], rows[table.end]));
  if (!has(fields, 'vendor')) {
    const vendor = letterhead(rows, fields.map((field) => field.value));
    if (vendor) fields.push({ name: 'vendor', value: vendor, ...(!COMPANY_END.test(vendor) && { confidence: GUESS }) });
  }
  const currency = CURRENCIES.find(([, sign]) => sign.test(text))?.[0];
  if (currency) fields.push({ name: 'currency', value: currency });

  return { fields, lineItems: table ? readItems(rows.slice(table.start, table.end)) : [] };
}

const has = (fields: InvoiceField[], name: InvoiceFieldName) => fields.some((field) => field.name === name);
const amountsIn = (cells: string[]) => cells.filter((cell) => parseAmount(cell) !== undefined).length;

/** The taxes in the last row of the item table, for invoices that print them nowhere else. */
function taxColumns(header: string[], last: string[]): InvoiceField[] {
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
      return { name, label: match[0].replace(/[\s:-]+$/, ''), rest: cell.slice(match[0].length).replace(/^[\s:.#]*(?:-\s+)?/, '') };
    }
  }
  return undefined;
}

/** The value next to the label, in the next column, or below it. */
function valueFor({ name, rest }: Label, rows: string[][], row: number, column: number): string | undefined {
  const cells = rows[row];
  const next = cells[column + 1];
  // Next to an address there can be labels of the other column. They are not its name, and neither is a note.
  const below = rows.slice(row + 1, row + 4).find((r) => !NAMES.includes(name) || !(labelOf(r[0]) || isSentence(r[0]))) ?? [];
  const candidates = [
    rest,
    // The amount is the last column, after a rate for example.
    ...(AMOUNTS.includes(name) ? cells.slice(column + 1).reverse() : [next && !labelOf(next) ? next : '']),
    // Below a row of labels there is a row with as many values.
    below.length === cells.length ? below[column] : cells.length === 1 || NAMES.includes(name) ? below[Math.min(column, below.length - 1)] : '',
  ];
  for (const candidate of candidates) {
    const value = candidate && valueIn(name, candidate);
    if (value) return value;
  }
  return undefined;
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
    if (parseAmount(text) !== undefined) return text;
    const last = text.split(' ').at(-1)!;
    // "(18% on $20.00)" says what the tax was calculated from.
    return parseAmount(last) === undefined || /%|^[^(]*\)$/.test(last) ? undefined : last;
  }
  if (labelOf(text)) return undefined;
  if (NAMES.includes(name)) {
    return /\p{L}{2}/u.test(text) && !OTHER_ADDRESS.test(text) && !OTHER_LABEL.test(text) && !isSentence(text) ? withoutAddress(text) : undefined;
  }
  // Numbers of invoices and orders have a digit.
  const word = text.split(' ').find((part) => /\d/.test(part));
  return word?.replace(/[,;.]$/, '');
}

const COMPANY = '(?:inc|llc|llp|ltd|limited|pvt|private|co|corp|plc|gmbh)\\b';
const COMPANY_START = new RegExp(`^${COMPANY}`, 'i');
const COMPANY_END = new RegExp(`\\b${COMPANY}\\.?$`, 'i');

/** "Add your details in the settings." is a note on the page, not a name. */
const isSentence = (text: string) => /\.$/.test(text) && !COMPANY_END.test(text) && (text.match(/(?<= )\p{Ll}+\b/gu) ?? []).length > 2;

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

/** Without a label, the sender is the first name at the top of the page. */
function letterhead(rows: string[][], taken: string[]): string | undefined {
  const name = rows
    .slice(0, 6)
    .flat()
    .find((cell) => /\p{L}{2}/u.test(cell) && !TITLE.test(cell) && !labelOf(cell) && !/[:@]|^\d/.test(cell) && !taken.includes(cell) && !parseDate(cell));
  return name && withoutAddress(name);
}

// --------------------------------------------------------------------- items

const DESCRIPTION = /\b(?:description|item|items|particulars|product|service|services)\b/i;
/** "SAC: 998314" below an item is a code, not an amount. So are the numbers at the end of a page. */
const CODE = /^(?:hsn|sac)\b[^:]* \d+$|^(?:hsn|sac|sku|upc|ean|asin|imei|gstin|pan|cin|phone|tel|mobile)\b[^:]*:/i;
/** "From March 18, 2026 to April 18, 2026" */
const PERIOD = /\d{4} ?(?:to|until|-|–) ?.*\d{4}$/i;
const NUMBERS = /\b(?:amount|total|price|rate|qty|quantity|hours)\b/i;

function findTable(rows: string[][]): { start: number; end: number } | undefined {
  const header = rows.findIndex((cells) => {
    const line = cells.join(' ');
    return DESCRIPTION.test(line) && NUMBERS.test(line) && !/\d{2}/.test(line);
  });
  if (header === -1) return undefined;
  const length = rows.slice(header + 1).findIndex((cells) => {
    const found = labelOf(cells[0]);
    return found !== undefined && AMOUNTS.includes(found.name);
  });
  return length === -1 ? undefined : { start: header + 1, end: header + 1 + length };
}

function readItems(rows: string[][]): LineItem[] {
  /** Rows with only text. The description can be above its numbers. */
  let above: string[] = [];
  return rows.flatMap((cells): LineItem[] => {
    if (cells.length === 1 && CODE.test(cells[0])) return [];
    // Text without columns: the numbers at the end of the line.
    const parts = cells.length > 1 ? [...cells] : splitNumbers(cells[0]);
    if (/^\d{1,3}\.?$/.test(parts[0]) && parts.length > 2) parts.shift(); // the row number
    const own = parts[0].replace(/^\d{1,3}\.\s+/, '');
    const numbers = parts.slice(1).filter((part) => parseAmount(part) !== undefined);
    const amount = numbers.at(-1);
    if (!amount) {
      above = cells.length === 1 && /\p{L}/u.test(own) ? [...above, own] : [];
      return [];
    }
    const named = /\p{L}/u.test(own) && !(PERIOD.test(own) && parseDate(own) && above.length > 0);
    const description = named ? own : above.join(' ');
    above = [];
    if (!description) return [];
    // "Nov 3 - Dec 3, 2026" below an item is not another item.
    if (numbers.length === 1 && /^(?:19|20)\d\d$/.test(amount)) return [];

    // Which columns are quantity and price is only sure if they give the amount.
    for (let i = 0; i < numbers.length - 2; i++) {
      // Some tables have the price first.
      const priceFirst = isPrice(numbers[i]) && !isPrice(numbers[i + 1]);
      const [quantity, unitPrice] = priceFirst ? [numbers[i + 1], numbers[i]] : [numbers[i], numbers[i + 1]];
      const product = (parseAmount(quantity)! / 100) * parseAmount(unitPrice)!;
      const match = numbers.slice(i + 2).find((n) => Math.abs(product - parseAmount(n)!) <= 1);
      if (match) return [{ description, quantity, unitPrice, amount: match }];
    }
    return [{ description, amount }];
  });
}

const isPrice = (text: string) => /\p{Sc}|[.,]\d\d$/u.test(text);

function splitNumbers(line: string): string[] {
  const words = line.split(' ');
  let end = words.length;
  while (end > 1 && parseAmount(words[end - 1]) !== undefined && /\d/.test(words[end - 1])) end--;
  return [words.slice(0, end).join(' '), ...words.slice(end)];
}
