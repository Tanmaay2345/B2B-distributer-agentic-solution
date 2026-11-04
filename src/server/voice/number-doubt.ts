/**
 * Numbers speech recognition is known to confuse (D-068). A spoken quantity or rate with a sound-alike is shown with
 * its alternatives, and the employee types the exact number before anything is applied; nothing here picks one.
 *
 *   English teens and tens: "thirteen" / "thirty", "fourteen" / "forty", … "nineteen" / "ninety" (digits or words).
 *   "thirty for Raju" heard as "34 Raju": added by the rule interpreter, which sees the missing "for".
 *   Hindi / Punjabi words: "saat" (7) / "saath" (60), "satt" (7) / "sattar" (70) — added where the word is read.
 */

/** 13↔30 … 19↔90, for whole numbers only. */
export function soundAlikeNumbers(value: string): string[] {
  if (!/^\d+$/.test(value)) return [];
  const n = Number(value);
  if (n >= 13 && n <= 19) return [String((n - 10) * 10)];
  if (n >= 30 && n <= 90 && n % 10 === 0) return [String(n / 10 + 10)];
  return [];
}

/** Romanised Hindi/Punjabi number words that are one sound away from another number word. */
export const MIXED_SOUND_ALIKES: Record<string, string[]> = {
  tease: ["13"], // heard for "tees" (30); "terah" (13) is the near sound
  satar: ["7"], // "sattar" (70) vs "saat" (7), as for "sattar"
  saat: ["60"],
  saath: ["7"],
  sath: ["7"],
  satt: ["70"],
  sattar: ["7"],
};

/** The question shown with the confirmation, e.g. "Did you mean 34 or 30? …". Values in the order heard. */
export function doubtQuestion(field: "quantity" | "rate", value: string, alternatives: string[]): string {
  return `Did you mean ${[value, ...alternatives].join(" or ")}? Speech recognition can confuse these numbers. Type the exact ${field} to apply it.`;
}

/** Distinct alternatives, never the value itself. */
export function mergeAlternatives(value: string, ...lists: (string[] | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of lists.flat()) if (v !== undefined && Number(v) !== Number(value) && !out.includes(v)) out.push(v);
  return out;
}
