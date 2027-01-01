/**
 * What Hermes knows about invoices and receipts: how to read their amounts and
 * dates, what to check before a person approves one, and when two are the same.
 *
 * Fields keep the text that is printed on the document. The parsed values are
 * only in InvoiceRecord, which is what other systems get after the approval.
 */
export const INVOICE_TYPES = ['invoice', 'receipt'];

export const INVOICE_FIELDS = [
  'number', 'date', 'dueDate', 'purchaseOrder', 'vendor', 'customer',
  'currency', 'subtotal', 'tax', 'total', 'amountDue',
] as const;
export type InvoiceFieldName = (typeof INVOICE_FIELDS)[number];

export interface InvoiceField {
  name: InvoiceFieldName;
  value: string;
  /** 0 to 100, from readers that measure it. The rules only set it for a guess. */
  confidence?: number;
  /** What the document itself calls it, such as "CGST 9%". */
  label?: string;
}

export type LineItem = Partial<Record<'description' | 'quantity' | 'unitPrice' | 'amount', string>>;

export interface InvoiceRecord {
  vendor: string;
  number?: string;
  /** ISO dates, such as 2026-12-14. */
  date: string;
  dueDate?: string;
  purchaseOrder?: string;
  customer?: string;
  currency?: string;
  subtotal?: number;
  tax?: number;
  total: number;
}

export interface InvoiceCheck {
  code: string;
  message: string;
  field?: InvoiceFieldName;
  /** The invoice cannot be approved until this is corrected. */
  blocking?: boolean;
  /** For a duplicate: the execution that had the same invoice. */
  executionId?: string;
}

/** Rounding to a whole rupee or dollar is common, so smaller differences are fine. */
const TOLERANCE = 100;
const SURE = 80;

/** Letters that can stand directly at a number: a currency, "Cr", or a count such as "3pcs". */
const UNIT = '(?:rs|inr|usd?|eur|gbp|aed|aud|cad|sgd|nzd|hkd|jpy|chf|sar|cr|dr|pcs?|nos?|ea|units?)';
/** "64GB", "7F" and "AB1042" are a size and codes. */
const IS_CODE = new RegExp(`\\d(?!${UNIT}(?!\\p{L}))\\p{L}|(?<!\\p{L})(?!${UNIT}\\d)\\p{L}+\\d|\\d\\p{L}+\\d`, 'iu');

/** An amount in hundredths, or undefined if the text is not one amount. */
export function parseAmount(text = ''): number | undefined {
  // Ten digits without a separator are a phone or tax number.
  if (IS_CODE.test(text) || /\d{10}/.test(text)) return undefined;
  const bare = text
    .replace(/\/-\s*$/, '') // "500/-"
    .replace(/\p{L}+\.?|\p{Sc}/gu, '') // "Rs.", "INR", "₹"
    .trim();
  const negative = /^-|-$|^\(.*\)$/.test(bare);
  const digits = bare.replace(/^[-(]\s*|\s*[-)]$/g, '').trim();

  // One or two digits after the last separator are decimals, three are a group.
  const [, whole, decimals = ''] = digits.match(/^(.*?)(?:[.,](\d{1,2}))?$/) ?? [];
  // A space only separates groups of three, so "9 81.00" is a rate and an amount.
  if (!whole || !/^(\d+|\d{1,3}([.,']\d{2,3})+|\d{1,3}( \d{3})+)$/.test(whole)) return undefined;
  const hundredths = Number(whole.replace(/\D/g, '')) * 100 + Number(decimals.padEnd(2, '0'));
  return negative ? -hundredths : hundredths;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A date as ISO text. "05/03/2026" could be March or May. It is read with the day
 * first, and `ambiguous` says that a person should look at it.
 */
export function parseDate(text = ''): { iso: string; ambiguous: boolean } | undefined {
  const date = (year: string, month: number, day: string, ambiguous = false) => {
    const y = Number(year) + (year.length === 2 ? 2000 : 0);
    const parsed = new Date(Date.UTC(y, month - 1, Number(day)));
    const exists = parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === Number(day);
    return exists ? { iso: parsed.toISOString().slice(0, 10), ambiguous } : undefined;
  };
  const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

  let m = text.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) return date(m[1], Number(m[2]), m[3]);

  m = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/);
  if (m) {
    const [, a, b, year] = m;
    if (Number(b) > 12) return date(year, Number(a), b);
    return date(year, Number(b), a, Number(a) <= 12 && a.padStart(2, '0') !== b.padStart(2, '0'));
  }

  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?[-\s.]*([a-z]{3,9})[-\s.,]*(\d{4}|\d{2})\b/i);
  if (m && monthOf(m[2])) return date(m[3], monthOf(m[2]), m[1]);

  m = text.match(/\b([a-z]{3,9})[\s.]*(\d{1,2})(?:st|nd|rd|th)?[\s,]+(\d{4})\b/i);
  if (m && monthOf(m[1])) return date(m[3], monthOf(m[1]), m[2]);
  return undefined;
}

const valueOf = (fields: InvoiceField[], name: InvoiceFieldName) =>
  fields.find((field) => field.name === name)?.value;

/** All taxes together, or undefined if there are none or one cannot be read. */
function taxOf(fields: InvoiceField[]): number | undefined {
  const all = fields.filter((field) => field.name === 'tax').map((tax) => parseAmount(tax.value));
  if (all.length === 0 || all.includes(undefined)) return undefined;
  // "IGST 0.00" next to two other taxes does not make one of them their sum.
  const taxes = (all as number[]).filter((tax) => tax !== 0);
  const sum = taxes.reduce((total, tax) => total + tax, 0);
  // Some documents list each tax and then their sum as well.
  const largest = Math.max(...taxes);
  return taxes.length > 2 && Math.abs(largest * 2 - sum) <= taxes.length ? largest : sum;
}

/** What has to be right before an invoice may be approved. */
export function blockingChecks(type: string, fields: InvoiceField[]): InvoiceCheck[] {
  const blocking = (field: InvoiceFieldName, message: string): InvoiceCheck => ({
    code: 'missing', field, message, blocking: true,
  });
  const checks: InvoiceCheck[] = [];
  // A name of only symbols cannot be compared with other invoices.
  if (!squash(valueOf(fields, 'vendor'))) checks.push(blocking('vendor', 'The sender is missing.'));
  // Many receipts have no number.
  if (type === 'invoice' && !valueOf(fields, 'number')) {
    checks.push(blocking('number', 'The invoice number is missing.'));
  }
  for (const [name, title] of [['date', 'date'], ['dueDate', 'due date']] as const) {
    const value = valueOf(fields, name);
    if (value ? !parseDate(value) : name === 'date') {
      checks.push(blocking(name, value ? `The ${title} "${value}" is not a date.` : `The ${title} is missing.`));
    }
  }
  for (const { name, value } of fields) {
    if (['subtotal', 'tax', 'total', 'amountDue'].includes(name) && parseAmount(value) === undefined) {
      checks.push(blocking(name, `"${value}" is not an amount.`));
    }
  }
  if (!valueOf(fields, 'total')) checks.push(blocking('total', 'The total is missing.'));
  return checks;
}

/**
 * Everything a person should look at before approving. An empty list means that
 * the numbers agree with each other, not that they are right.
 */
export function checkInvoice(
  type: string,
  fields: InvoiceField[],
  lineItems: LineItem[] = [],
  options: { itemsLeftOut?: boolean; text?: string } = {},
): InvoiceCheck[] {
  const checks = blockingChecks(type, fields);
  const amount = (name: InvoiceFieldName) => parseAmount(valueOf(fields, name));
  const subtotal = amount('subtotal');
  const total = amount('total');
  const tax = taxOf(fields);

  if (subtotal !== undefined && total !== undefined) {
    const expected = subtotal + (tax ?? 0);
    if (differs(expected, total) && !isExplained(expected - total, options.text, valueOf(fields, 'subtotal')!, valueOf(fields, 'total')!)) {
      checks.push({
        code: 'total_mismatch', field: 'total',
        message: `Subtotal and tax add up to ${money(expected)}, but the total is ${money(total)}. A discount or a delivery charge can be the reason.`,
      });
    }
  }

  const amounts = lineItems.map((item) => parseAmount(item.amount));
  if (amounts.length > 0 && !options.itemsLeftOut && !amounts.includes(undefined)) {
    const sum = amounts.reduce<number>((all, one) => all + one!, 0);
    const beforeTax = total === undefined || tax === undefined ? undefined : total - tax;
    const targets = [subtotal, total, beforeTax].filter((target) => target !== undefined);
    // Some invoices list prices with tax, others without.
    if (targets.length > 0 && targets.every((target) => differs(sum, target))) {
      checks.push({
        code: 'items_mismatch', field: subtotal === undefined ? 'total' : 'subtotal',
        message: `The items add up to ${money(sum)}, but the ${subtotal === undefined ? 'total' : 'subtotal'} is ${money(targets[0])}.`,
      });
    }
  }

  // Without this, a misread value would look like one that was compared.
  const compared = subtotal !== undefined || (amounts.length > 0 && !options.itemsLeftOut && !amounts.includes(undefined));
  if (total !== undefined && !compared) {
    checks.push({
      code: 'not_compared', field: 'total',
      message: 'Nothing else on the page confirms this total. Please compare it with the document.',
    });
  }
  if (total !== undefined && tax !== undefined && tax > total / 2) {
    checks.push({
      code: 'tax_too_high', field: 'tax',
      message: `The tax of ${money(tax)} is more than half of the total.`,
    });
  }

  for (const name of ['date', 'dueDate'] as const) {
    const parsed = parseDate(valueOf(fields, name));
    if (parsed?.ambiguous) {
      checks.push({
        code: 'ambiguous_date', field: name,
        message: `"${valueOf(fields, name)}" was read with the day first, as ${parsed.iso}.`,
      });
    }
  }
  const date = parseDate(valueOf(fields, 'date'));
  const dueDate = parseDate(valueOf(fields, 'dueDate'));
  if (date && dueDate && dueDate.iso < date.iso) {
    checks.push({ code: 'due_before_date', field: 'dueDate', message: 'The due date is before the invoice date.' });
  }

  const [, page] = options.text?.match(/^\[Page (\d+) is a picture and was not read\.\]$/m) ?? [];
  if (page) {
    checks.push({ code: 'page_not_read', message: `Page ${page} is a picture and was not read. Please look at it in the document.` });
  }
  const text = options.text === undefined ? undefined : squash(options.text);
  for (const { name, value, label, confidence } of fields) {
    if (confidence !== undefined && confidence < SURE) {
      checks.push({ code: 'unsure', field: name, message: `"${value}" may be wrong. Please compare it with the document.` });
    }
    // A currency is often only a symbol on the page.
    // A long name can go on in the next line, with another column in between.
    const parts = name === 'vendor' || name === 'customer' ? value.split(' ') : [value];
    if (text !== undefined && name !== 'currency' && !parts.every((part) => text.includes(squash(part)))) {
      checks.push({
        code: 'not_in_text', field: name,
        message: `"${value}"${label ? ` (${label})` : ''} was not found in the text of the document.`,
      });
    }
  }
  return checks;
}

/** Between subtotal and total, the document says where the difference comes from, such as "Discount   -$20.00". */
function isExplained(difference: number, text = '', subtotal: string, total: string): boolean {
  const kind = difference > 0 ? /\b(?:discount|coupon|voucher|credit(?: note| applied|$)|credits)(?!\w)/i : /\b(?:shipping|delivery|freight|handling|packing|tip)\b/i;
  const lines = text.split('\n');
  const isSum = (line: string, value: string) => line.includes(value) && /total|amount|value|due/i.test(line);
  const start = lines.findIndex((line) => isSum(line, subtotal));
  const end = lines.findIndex((line, row) => row > start && isSum(line, total));
  return start !== -1 && lines.slice(start, Math.max(end, start)).some((line) => {
    const amount = parseAmount(line.trim().split(/\s{2,}/).at(-1)) ?? parseAmount(line.trim().split(' ').at(-1));
    // "Voucher no   20" and "Delivery note   20" are not amounts.
    const isNumber = /\b(?:no|number|note|ref|id)\b/i.test(line.replace(/credit note/i, '')) || !/[.,]\d{2}\b|[₹$€£]/.test(line);
    return kind.test(line) && !isNumber && amount !== undefined && Math.abs(Math.abs(amount) - Math.abs(difference)) <= 1;
  });
}

/** The parsed invoice. Only call this when blockingChecks() found nothing. */
export function toInvoiceRecord(fields: InvoiceField[]): InvoiceRecord {
  const major = (hundredths: number | undefined) =>
    hundredths === undefined ? undefined : hundredths / 100;
  const amount = (name: InvoiceFieldName) => major(parseAmount(valueOf(fields, name)));
  const optional = {
    number: valueOf(fields, 'number'),
    dueDate: parseDate(valueOf(fields, 'dueDate'))?.iso,
    purchaseOrder: valueOf(fields, 'purchaseOrder'),
    customer: valueOf(fields, 'customer'),
    currency: valueOf(fields, 'currency'),
    subtotal: amount('subtotal'),
    tax: major(taxOf(fields)),
  };
  return {
    vendor: valueOf(fields, 'vendor')!,
    date: parseDate(valueOf(fields, 'date'))!.iso,
    total: amount('total')!,
    ...(Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)) as typeof optional),
  };
}

/** The same for two copies of one invoice, or undefined if too little is known. */
export function invoiceKey(fields: InvoiceField[]): string | undefined {
  const vendor = squash(valueOf(fields, 'vendor'));
  const number = squash(valueOf(fields, 'number'));
  if (!vendor) return undefined;
  if (number) return `${vendor}|${number}`;
  const date = parseDate(valueOf(fields, 'date'))?.iso;
  const total = parseAmount(valueOf(fields, 'total'));
  return date && total !== undefined ? `${vendor}|${date}|${total}` : undefined;
}

/** What the text of a document has in place of a page that could not be read. */
export const pictureNote = (page: number) => `[Page ${page} is a picture and was not read.]`;

const differs = (a: number, b: number) => Math.abs(a - b) > TOLERANCE;
const money = (hundredths: number) => (hundredths / 100).toFixed(2);
/** Only letters and digits, so that spaces, line breaks and separators do not matter. */
const squash = (text = '') => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
