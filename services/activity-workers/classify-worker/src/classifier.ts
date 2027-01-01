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

export function classifyText(text: string): Classification {
  // One space between words, so a term also matches across a line break.
  const words = ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}']+/gu, ' ')} `;

  const ranked = Object.entries(TERMS)
    .map(([category, terms]) => {
      const matched = Object.keys(terms).filter((term) => words.includes(` ${term} `));
      return { category, matched, score: matched.reduce((sum, term) => sum + terms[term], 0) };
    })
    .sort((a, b) => b.score - a.score);

  const [best, next] = ranked;
  if (best.score < MIN_SCORE || best.score === next.score) {
    return { classification: 'general', confidence: 0, matchedTerms: [] };
  }
  const confidence = best.score / (best.score + next.score + SMOOTHING);
  return {
    classification: best.category,
    confidence: Math.round(confidence * 100) / 100,
    matchedTerms: best.matched,
  };
}
