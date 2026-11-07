/**
 * Numbers speech recognition is known to confuse (D-068). A spoken quantity or rate with a sound-alike is shown with
 * its alternatives, and the employee types the exact number before anything is applied; nothing here picks one.
 *
 *   English teens and tens: "thirteen" / "thirty", "fourteen" / "forty", … "nineteen" / "ninety" (digits or words).
 *   "thirty for Raju" heard as "34 Raju": added by the rule interpreter, which sees the missing "for".
 *   Hindi / Punjabi words: "saat" (7) / "saath" (60), "satt" (7) / "sattar" (70) — added where the word is read.
 */
import { asciiDigits, findNumbers } from "./numbers";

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

/**
 * Matches a spoken answer against the numbers offered (D-096). Read by the same deterministic number reader as a command,
 * so no model is called, and nothing is chosen unless the answer settles it: exactly one number was said, it is one of
 * those offered, and it could not itself be the other one. "30" for 30 or 13 is the doubt it was asked to resolve, so it
 * is refused; "tees" is clear. Anything else returns null, and the question stays open.
 */
export function matchOffered(text: string, offered: string[]): string | null {
  const tokens = asciiDigits(text).toLowerCase().replace(/[^\p{L}\p{N}.\s]/gu, " ").split(/\s+/).map((w) => w.replace(/\.$/, "")).filter(Boolean);
  const heard = findNumbers(tokens).filter((n) => !n.size);
  const values = new Set(heard.map((n) => n.value));
  if (values.size !== 1) return null;
  const match = offered.find((o) => Number(o) === heard[0].value);
  if (match === undefined) return null;
  const others = offered.filter((o) => o !== match).map(Number);
  return heard.some((n) => n.alternatives.some((alt) => others.includes(Number(alt)))) ? null : match;
}
