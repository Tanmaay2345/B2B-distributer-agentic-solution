/**
 * Spellings the speech service has ACTUALLY produced for a product word, mapped to the word that was
 * spoken (DESIGN.md D-051). Only observed variants are listed, each with its source. They are used
 * solely to OFFER a line for the person to choose when a spoken product is not found; they never
 * change data or pick a product by themselves, and a confirmation is still required afterwards.
 */
export const SPOKEN_VARIANTS: Readonly<Record<string, string>> = {
  colagate: "colgate", // Gnani en-IN, Stage A/B (2026-10-19/20, macOS en-IN voices)
  kalgat: "colgate", // Gnani en-IN, code-mix run (2026-10-24, macOS hi-IN voice)
  "कालगट": "colgate", // Gnani hi-IN, code-mix run (2026-10-24)
  "कोलगेट": "colgate", // Gnani hi-IN, Stage B v10 (2026-10-20)
  "ਕਾਲਗਟ": "colgate", // Gnani pa-IN, code-mix run (2026-10-24)
  "ਕਾਲਗਤ": "colgate", // Gnani pa-IN, code-mix run (2026-10-24)
  detole: "dettol", // Gnani en-IN, Stage B v09 baseline (2026-10-20)
  ashirvad: "aashirvaad", // Gnani en-IN, Stage B v08 (2026-10-20)
};

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFC")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);

/**
 * Lines whose product name contains the word a known variant stands for (e.g. "kalgat" → lines with
 * "Colgate"). Empty when no word of `spoken` is a known variant. Never ranks or chooses.
 */
export function suggestByVariant<T extends { id: string; name: string }>(spoken: string, lines: T[]): T[] {
  const meant = new Set(words(spoken).map((w) => SPOKEN_VARIANTS[w]).filter((w): w is string => Boolean(w)));
  if (meant.size === 0) return [];
  return lines.filter((l) => words(l.name).some((w) => meant.has(w)));
}
