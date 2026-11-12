import { stripListMarker } from "./retailers";
/**
 * Spelling-tolerant name comparison, shared by the voice commands (a heard name against a stored one) and by document
 * integration (a name read from a document against the retailers and products on record, D-083).
 */
/** Lower-case words with digits in ASCII; "&" → "and"; punctuation (Gnani's commas) removed. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[À-ɏ]/g, (c) => c.normalize("NFD").replace(/[\u0300-\u036f]/g, "")) // "battī" is "batti"
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[੦-੯]/g, (d) => String(d.charCodeAt(0) - 0x0a66))
    .replace(/&/g, " and ")
    .replace(/(\d),(\d)/g, "$1$2")
    .replace(/[^\p{L}\p{N}.]+/gu, " ")
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Spelling-tolerant form of a word: Gnani writes the same name as "annapurna", "anapana", "annapoorna" … */
function phonetic(w: string): string {
  return w
    .replace(/aa/g, "a")
    .replace(/ee|ii/g, "i")
    .replace(/oo|uu/g, "u")
    .replace(/w/g, "v")
    .replace(/ph/g, "f")
    .replace(/sh/g, "s")
    .replace(/([a-z])\1+/g, "$1")
    .replace(/h(?=[^aeiou]|$)/g, "");
}
function levenshtein(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}
/** 0–1: how alike a heard word and a stored name word are. Short words must match exactly (after spelling folding). */
export function wordSimilarity(heard: string, stored: string): number {
  if (heard === stored) return 1;
  const a = phonetic(heard);
  const b = phonetic(stored);
  if (a === b) return 0.95;
  if (Math.min(a.length, b.length) < 4) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

/** Words that say what kind of business a name is, not which one: "Raju Store" and "Raju General Store" share only "raju". */
const GENERIC_RETAILER_WORDS = new Set(["store", "stores", "general", "kirana", "mart", "shop", "shoppe", "traders", "trader", "agency", "agencies", "enterprises", "and", "sons", "co", "bros"]);

const levelled = (a: string, b: string) => 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1);

/** The words alike: same or close spelling (0.7 errs towards asking), or one an abbreviation of the other ("Gen" / "General"). */
function wordsAlike(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return true;
  return wordSimilarity(a, b) >= 0.7;
}

/** Every word of the shorter list has a like word in the longer one. */
function allAlike(a: string[], b: string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length > 0 && short.every((w) => long.some((x) => wordsAlike(w, x)));
}

/**
 * Could these two different spellings be the same store? Errs towards yes: the answer only decides whether the
 * employee is asked, and a store is never merged on it (D-083).
 */
export function retailerNamesAlike(a: string, b: string): boolean {
  const [x, y] = [words(stripListMarker(a)), words(stripListMarker(b))]; // list numbering is not part of a name (D-111)
  const own = (w: string[]) => w.filter((t) => !GENERIC_RETAILER_WORDS.has(t));
  if (allAlike(own(x), own(y))) return true;
  return levelled(x.join(" "), y.join(" ")) >= 0.8;
}

/** Could these be the same product? Pack sizes must agree exactly: "Colgate 100g" and "Colgate 200g" are different products. */
export function productNamesAlike(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  const numbers = (w: string[]) => w.filter((t) => /\d/.test(t)).sort().join(" ");
  if (numbers(x) !== numbers(y)) return false;
  return allAlike(x.filter((t) => !/\d/.test(t)), y.filter((t) => !/\d/.test(t)));
}
