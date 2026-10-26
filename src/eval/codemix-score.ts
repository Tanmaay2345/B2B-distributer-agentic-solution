/**
 * Scoring for the code-mixed voice measurement (Hindi / English / Punjabi; DESIGN.md OPEN-Q52/Q53).
 * MEASUREMENT ONLY: the native-script forms below describe what the speech service returned; the
 * application never uses them to match or change data. For each transcript: which scripts it uses,
 * whether the retailer, product, quantity, unit and delivery word came back in Latin script (what the
 * app can match today), in native script, or not at all, and the word error rate when comparable.
 */
import { wordErrorRate, words } from "./voice-score";

export interface CodemixCase {
  id: string;
  mix: string;
  say: string;
  reference: string;
  expect: { retailer: string; retailerOnSlip: boolean; product: string | null; quantity: string; unit: "box" | "carton" | null; delivery: boolean };
}

export type Found = "latin" | "native" | "missing";

export interface CodemixScore {
  scripts: { latin: number; devanagari: number; gurmukhi: number };
  /** WER against the Latin-letter reference; null when the transcript is mostly not in Latin script. */
  wer: number | null;
  retailer: Found;
  product: Found | null;
  /** How the expected quantity appeared: digits (any script), English number words, native number words, or not at all. */
  quantity: "digits" | "english-words" | "native-words" | "missing";
  unit: Found | null;
  delivery: Found | null;
  /** Retailer and product in Latin and the quantity as digits or English words: what the app's matching can use today. */
  appUsable: boolean;
}

const RETAILER: Record<string, { latin: RegExp; native: RegExp }> = {
  "Raju General Store": { latin: /\braju\b.*\bgeneral\b.*\bstore\b/, native: /राजू|ਰਾਜੂ/ },
  "Sharma Store": { latin: /\bsharma\b/, native: /शर्मा|ਸ਼ਰਮਾ|ਸ਼ਰਮਾ/ },
};
const PRODUCT: Record<string, { latin: RegExp; native: RegExp }> = {
  Colgate: { latin: /\bcolgate\b/, native: /कोलगेट|ਕੋਲਗੇਟ/ },
};
const QUANTITY: Record<string, { digits: RegExp; english: RegExp; native: RegExp }> = {
  "30": { digits: /(^|[^\d०-९੦-੯])(30|३०|੩੦)([^\d०-९੦-੯]|$)/, english: /\bthirty\b/, native: /तीस|ਤੀਹ|\btees\b|\btis\b|\bteeh\b/ },
  "5": { digits: /(^|[^\d०-९੦-੯])(5|५|੫)([^\d०-९੦-੯]|$)/, english: /\bfive\b/, native: /पांच|पाँच|ਪੰਜ|\bpaanch\b|\bpanch\b|\bpanj\b/ },
};
const UNIT: Record<string, { latin: RegExp; native: RegExp }> = {
  box: { latin: /\bbox(es)?\b/, native: /बॉक्स|बाक्स|ਬਾਕਸ|ਬੌਕਸ/ },
  carton: { latin: /\bcartons?\b/, native: /कार्टन|ਕਾਰਟਨ/ },
};
const DELIVERY = { latin: /\bkal\b/, native: /कल|ਕੱਲ੍ਹ|ਕੱਲ|ਕਲ/ };

function scriptShares(text: string) {
  const letters = [...text.normalize("NFC")].filter((c) => /\p{L}|\p{M}/u.test(c));
  const n = letters.length || 1;
  const share = (re: RegExp) => Math.round((letters.filter((c) => re.test(c)).length / n) * 100) / 100;
  return { latin: share(/\p{Script=Latin}/u), devanagari: share(/\p{Script=Devanagari}/u), gurmukhi: share(/\p{Script=Gurmukhi}/u) };
}

const found = (text: string, f: { latin: RegExp; native: RegExp }): Found => (f.latin.test(text) ? "latin" : f.native.test(text) ? "native" : "missing");

export function scoreCodemix(c: CodemixCase, transcript: string): CodemixScore {
  const t = transcript.normalize("NFC").toLowerCase();
  const scripts = scriptShares(transcript);
  const q = QUANTITY[c.expect.quantity];
  const quantity = !q ? "missing" : q.digits.test(t) ? "digits" : q.english.test(t) ? "english-words" : q.native.test(t) ? "native-words" : "missing";
  const retailer = RETAILER[c.expect.retailer] ? found(t, RETAILER[c.expect.retailer]) : "missing";
  const product = c.expect.product ? (PRODUCT[c.expect.product] ? found(t, PRODUCT[c.expect.product]) : "missing") : null;
  const unit = c.expect.unit ? found(t, UNIT[c.expect.unit]) : null;
  const delivery = c.expect.delivery ? found(t, DELIVERY) : null;
  return {
    scripts,
    wer: scripts.latin >= 0.5 && words(transcript).length > 0 ? Math.round(wordErrorRate(c.reference, transcript) * 1000) / 1000 : null,
    retailer,
    product,
    quantity,
    unit,
    delivery,
    appUsable: retailer === "latin" && (product === null || product === "latin") && (quantity === "digits" || quantity === "english-words"),
  };
}
