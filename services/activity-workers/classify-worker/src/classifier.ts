import { INVOICE_TYPES } from '@hermes/domain';

/**
 * Sorts a document into a category by the terms it contains.
 *
 * Each category has terms with a weight: 3 for one that hardly appears anywhere
 * else, 2 for a typical one, 1 for a hint. A term counts once, however often it
 * appears, so a long document does not win by repetition. The terms are English.
 */
export const CLASSIFIER = 'keyword-rules-v1';

/** A document needs at least this score. One strong term is enough. */
const MIN_SCORE = 3;
/** In a text with more words than this, a single term is only a mention. */
const LONG_TEXT = 400;
/** For a term that is the title: a line of its own among the first lines, such as "Tax invoice". */
const TITLE_SCORE = 3;
const TITLE_LINES = 8;
/** Keeps the confidence of a document with little evidence low. */
const SMOOTHING = 2;

const TERMS: Record<string, Record<string, number>> = {
  invoice: {
    invoice: 3, 'invoice number': 2, 'invoice date': 2, 'bill to': 2, 'due date': 1,
    'purchase order': 1, 'amount due': 2, 'payment terms': 2, subtotal: 1, gstin: 1, 'tax invoice': 2,
  },
  receipt: {
    receipt: 3, 'thank you for your purchase': 3, 'thank you for shopping': 3, cashier: 2, change: 1,
    'amount paid': 2, 'paid by': 1, 'card ending': 2, subtotal: 1, 'transaction id': 1,
  },
  bank_statement: {
    'account statement': 3, 'bank statement': 3, 'statement period': 3, 'opening balance': 3,
    'closing balance': 3, 'account number': 1, withdrawal: 1, deposit: 1, ifsc: 2,
    'statement for': 2, 'total money paid': 2, 'total money received': 2,
  },
  insurance: {
    'certificate of insurance': 3, 'insurance policy': 3, 'policy schedule': 3, 'sum insured': 3, policyholder: 3,
    'period of insurance': 3, insured: 2, insurer: 2, nominee: 2, 'policy number': 2, 'policy no': 2, premium: 1,
  },
  contract: {
    'this agreement': 3, 'hereinafter': 3, 'governing law': 3, 'in witness whereof': 3, whereas: 2,
    'the parties': 2, termination: 1, confidentiality: 1, indemnify: 2, 'effective date': 1, agreement: 1,
  },
  resume: {
    'curriculum vitae': 3, 'work experience': 3, 'professional experience': 3, resume: 2, education: 1,
    skills: 1, references: 1, certifications: 1, linkedin: 1, 'career objective': 3,
  },
  identity_document: {
    passport: 3, 'driving licence': 3, 'driver license': 3, "driver's license": 3, aadhaar: 3,
    'date of birth': 2, nationality: 2, 'place of birth': 2, 'permanent account number': 3, 'date of expiry': 2,
  },
  medical_report: {
    diagnosis: 3, prescription: 3, patient: 2, physician: 2, dosage: 2, 'blood pressure': 2,
    laboratory: 1, hospital: 1, symptoms: 2, 'reference range': 3,
  },
  ticket: {
    pnr: 3, 'reservation slip': 3, 'boarding pass': 3, 'passenger details': 3, 'e ticket': 2, 'booking status': 2,
    'train no': 2, 'flight no': 2, departure: 1, arrival: 1,
  },
  letter: {
    'yours sincerely': 3, 'yours faithfully': 3, 'kind regards': 2, 'best regards': 2, 'dear sir': 3,
    dear: 1, sincerely: 2, 'to whom it may concern': 3,
  },
};

export interface Classification {
  classification: string;
  /** 0 to 1: how far the best category is ahead of the evidence for the next one. */
  confidence: number;
  matchedTerms: string[];
}

/** At most three words, so "This is not a receipt" is not a title. */
const TITLE = /^ (?:\S+ ){1,3}$/;
const wordsOf = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}']+/gu, ' ').trim()} `;

const TOTAL = /\btax invoice\b|\b(?:total|amount|fare)\b[^\n]*\n?[^\n]*\d[.,]\d{2}\b/i;

export function classifyText(text: string): Classification {
  // One space between words, so a term also matches across a line break.
  const words = wordsOf(text);
  const titles = text.split('\n').filter((line) => line.trim()).slice(0, TITLE_LINES).flatMap((line) => line.split(/\s{2,}/)).map(wordsOf);
  const isLong = words.split(' ').length > LONG_TEXT;

  const ranked = Object.entries(TERMS)
    .map(([category, terms]) => {
      const matched = Object.keys(terms).filter((term) => words.includes(` ${term} `));
      const isTitle = matched.some((term) => terms[term] >= MIN_SCORE && titles.some((title) => TITLE.test(title) && title.endsWith(` ${term} `)));
      const score = matched.reduce((sum, term) => sum + terms[term], isTitle ? TITLE_SCORE : 0);
      return { category, matched, isTitle, score: isLong && matched.length === 1 && !isTitle ? 0 : score };
    })
    .sort((a, b) => b.score - a.score);

  // A receipt can have an invoice number, and the invoice of an airline has a flight and passengers. The title decides,
  // but "Invoice" can also be one line of a report, which has no total.
  const titled = ranked.findIndex(({ category, isTitle }) => isTitle && INVOICE_TYPES.includes(category));
  if (titled > 0 && (INVOICE_TYPES.includes(ranked[0].category) || TOTAL.test(text))) ranked.unshift(...ranked.splice(titled, 1));
  const [best, next] = ranked;
  // Invoices and receipts are read by the same rules, so either is better than neither.
  const isTie = best.score === next.score && !(INVOICE_TYPES.includes(best.category) && INVOICE_TYPES.includes(next.category));
  if (best.score < MIN_SCORE || isTie) {
    return { classification: 'general', confidence: 0, matchedTerms: [] };
  }
  const confidence = best.score / (best.score + next.score + SMOOTHING);
  return {
    classification: best.category,
    confidence: Math.round(confidence * 100) / 100,
    matchedTerms: best.matched,
  };
}
