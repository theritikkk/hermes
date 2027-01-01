import { pictureNote } from '@hermes/domain';
import type { getDocumentProxy } from 'unpdf';

// unpdf is an ES module, and Lambda does not let require() load one. A dynamic import
// works there, and a problem with this library cannot stop the other file types.
const unpdf = () => import('unpdf');

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof getDocumentProxy>>['getPage']>>;

interface Piece {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
}

const MIN_CHARACTERS = 20;
/** Gaps between two pieces of a line, in font sizes: a new word, and a new column. */
const WORD_GAP = 0.15;
const COLUMN_GAP = 1.2;

/**
 * The text that is stored inside a PDF, one entry per page, or undefined if the
 * PDF has to be looked at instead: a scan, or a font that does not say which
 * letters it draws. Costs nothing, unlike every reader that looks at the page.
 * If only a few pages are pictures, such as an advertisement at the end, a note
 * takes their place.
 *
 * Columns are kept apart by three spaces, because a table is unreadable without.
 */
export async function pdfText(bytes: Uint8Array): Promise<string[] | undefined> {
  const { getDocumentProxy } = await unpdf();
  const pdf = await getDocumentProxy(bytes);
  try {
    const pages: string[] = [];
    let pictures = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const text = toLines(await piecesOf(page));
      if (isGarbled(text)) return undefined;
      // A page with hardly any text is fine if it is empty, but not if it is a picture.
      const isPicture = text.length < MIN_CHARACTERS && (await hasImage(page));
      if (isPicture) pictures++;
      pages.push(isPicture ? pictureNote(number) : text);
    }
    if (pictures > 0 && pictures * 2 >= pages.length) return undefined;
    return pages.join('').trim().length < MIN_CHARACTERS ? undefined : pages;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

async function piecesOf(page: Page): Promise<Piece[]> {
  const { items } = await page.getTextContent();
  return items.flatMap((item) => {
    if (!('str' in item) || !item.str.trim()) return [];
    const [, , c, d, x, y] = item.transform as number[];
    // Some fonts have no letter for "fi" and the like. The mark shows that something is missing.
    return [{ text: withoutLetterSpacing(item.str.replace(/\0/g, '\uFFFD')), x, y, width: item.width, size: Math.hypot(c, d) || 10 }];
  });
}

const HEADINGS = [
  'TAX INVOICE', 'INVOICE', 'RECEIPT', 'BILL TO', 'BILLED TO', 'SHIP TO', 'SOLD TO', 'INVOICE TO', 'FROM', 'ACCOUNT', 'CUSTOMER',
  'INVOICE NO', 'INVOICE NUMBER', 'INVOICE DATE', 'ISSUE DATE', 'DUE DATE', 'DATE', 'PAYMENT DETAILS', 'PAYMENT', 'TERMS', 'NOTES',
  'DESCRIPTION', 'ITEM', 'ITEMS', 'QTY', 'QUANTITY', 'RATE', 'PRICE', 'UNIT PRICE', 'AMOUNT', 'SUBTOTAL', 'TAX', 'TOTAL',
  'GRAND TOTAL', 'AMOUNT DUE', 'BALANCE DUE', 'TOTAL DUE', 'AMOUNT PAID',
];

/** Headings are often printed as "B I L L TO". Other text keeps its spaces, such as the name "A B C Traders". */
function withoutLetterSpacing(text: string): string {
  if (!/(?<!\S)\S \S \S(?!\S)/.test(text)) return text;
  const [, letters, end] = text.toUpperCase().replace(/ /g, '').match(/^(.*?)(:?)$/)!;
  const heading = HEADINGS.find((known) => known.replace(/ /g, '') === letters);
  return heading ? heading + end : text;
}

/** Puts pieces at the same height into one line, from left to right. */
function toLines(pieces: Piece[]): string {
  const lines: Piece[][] = [];
  for (const piece of [...pieces].sort((a, b) => b.y - a.y)) {
    const line = lines.at(-1);
    if (line && Math.abs(line[0].y - piece.y) < Math.min(line[0].size, piece.size) / 2) line.push(piece);
    else lines.push([piece]);
  }
  return lines
    .map((line) => {
      let end: number | undefined;
      return line
        .sort((a, b) => a.x - b.x)
        .map(({ text, x, width, size }) => {
          const gap = end === undefined ? 0 : (x - end) / size;
          end = x + width;
          return (gap > COLUMN_GAP ? '   ' : gap > WORD_GAP ? ' ' : '') + text;
        })
        .join('')
        .trim();
    })
    .join('\n');
}

/** Fonts without a letter table give symbols from the private area instead of text. */
function isGarbled(text: string): boolean {
  const strange = text.match(/[\uFFFD\uE000-\uF8FF\u0000-\u0008]/g)?.length ?? 0;
  return strange > text.length * 0.1;
}

async function hasImage(page: Page): Promise<boolean> {
  const { getResolvedPDFJS } = await unpdf();
  const { OPS } = await getResolvedPDFJS();
  const images = [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject];
  const { fnArray } = await page.getOperatorList();
  return fnArray.some((operation) => images.includes(operation));
}
