/**
 * List prices of the models a reading can be answered by (D-119), for estimating what one reading cost. Estimates only:
 * the provider's invoice is the truth (free tier, discounts and price changes are not known here). A model not listed
 * has no estimate; it is never guessed.
 *
 * Gemini bills thinking as output, and its usage reports thinking separately from the answer, so the billed output is
 * the total minus the input when the total is known.
 */

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  /** The listed price holds until this date (inclusive), as the source says. */
  validUntil: string;
  source: string;
}

const GEMINI_PAGE = "ai.google.dev/gemini-api/docs/pricing (read 2026-11-12)";

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "gemini-3.6-flash": { inputPerMillionUsd: 0.75, outputPerMillionUsd: 3.75, validUntil: "2026-12-31", source: GEMINI_PAGE },
  "gemini-3.8-flash": { inputPerMillionUsd: 0.75, outputPerMillionUsd: 3.75, validUntil: "2026-12-31", source: GEMINI_PAGE },
};

/**
 * Retired model names that the provider answers with another model (Google's deprecations page, read 2026-11-12): priced
 * as the model that answers. Used only when the answering model was not reported.
 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-3.5-flash": "gemini-3.6-flash",
};

export interface TokenCounts {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface CostEstimate {
  usd: number;
  /** The model whose price was used (the one that answered when known). */
  pricedAs: string;
  inputTokens: number;
  billedOutputTokens: number;
  source: string;
}

/** The estimated price of the given requests' tokens at `model`'s list price, or null when the price is not listed. */
export function estimateCost(model: string | null, usages: readonly (TokenCounts | null)[], at: Date = new Date()): CostEstimate | null {
  if (!model) return null;
  model = MODEL_ALIASES[model] ?? model;
  const price = MODEL_PRICES[model];
  if (!price || at.toISOString().slice(0, 10) > price.validUntil) return null;
  let input = 0;
  let output = 0;
  for (const u of usages) {
    if (!u) continue;
    const i = u.inputTokens ?? 0;
    input += i;
    output += u.totalTokens !== null && u.inputTokens !== null ? Math.max(0, u.totalTokens - u.inputTokens) : (u.outputTokens ?? 0);
  }
  const usd = (input * price.inputPerMillionUsd + output * price.outputPerMillionUsd) / 1_000_000;
  return { usd: Math.round(usd * 1_000_000) / 1_000_000, pricedAs: model, inputTokens: input, billedOutputTokens: output, source: price.source };
}

/**
 * D-137: readers billed per unit rather than per token. Cloud Vision: one unit per image, one per PDF page, per feature
 * (we use one, DOCUMENT_TEXT_DETECTION). Google lists the first 1,000 units a month free and $1.50 per 1,000 after that
 * (up to 5 million); the monthly free allowance is NOT applied here (it depends on the whole month's use), so these are
 * upper estimates at list price.
 */
export interface UnitPrice {
  perThousandUsd: number;
  freeUnitsPerMonth: number;
  validUntil: string;
  source: string;
}

export const UNIT_PRICES: Readonly<Record<string, UnitPrice>> = {
  "google-cloud-vision": { perThousandUsd: 1.5, freeUnitsPerMonth: 1000, validUntil: "2026-12-31", source: "cloud.google.com/vision/pricing (read 2026-11-14)" },
};

/** The list price of `units` from a per-unit reader, or null when it is not listed (never guessed). */
export function estimateUnitCost(provider: string, units: number, at: Date = new Date()): number | null {
  const price = UNIT_PRICES[provider];
  if (!price || at.toISOString().slice(0, 10) > price.validUntil) return null;
  return Math.round(((units * price.perThousandUsd) / 1000) * 1_000_000) / 1_000_000;
}
