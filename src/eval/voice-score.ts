import { planAction, resolveRetailer, type DataAction, type Ref } from "@/domain/actions";
import type { ReviewState } from "@/domain/types";
import { readNumber, RuleBasedInterpreter } from "@/server/voice/offline";
import { FOCUSED_LINE, type InterpretContext, type Interpretation } from "@/server/voice/ports";

/**
 * Scores one voice command in four separate layers (DESIGN.md §J.0.6):
 *   1. transcription — did the speech service hear the words, the number, the names?
 *   2. parsing       — did the command parser get the intent and the slots?
 *   3. resolution    — do the parsed names resolve to the intended line/retailer on the document?
 *   4. end to end    — would the app propose exactly the intended change?
 * Pure: works on an in-memory review state; never touches the order database or applies anything.
 */

export interface VoiceCase {
  id: string;
  voice: string;
  language: string;
  text: string;
  expect: {
    kind: "action" | "query" | "undo" | "approve" | "transcript_only";
    query?: string;
    action?: DataAction["action"];
    quantity?: string;
    product?: string;
    retailer?: string;
    to_retailer?: string;
    selectedLine?: boolean;
  };
  /** Words that must appear in the transcript for the names to count as heard correctly. */
  heard?: { product?: string[]; retailer?: string[]; to_retailer?: string[] };
}

export interface ClipScore {
  transcription: {
    wer: number;
    exact: boolean;
    numbersHeard: string[];
    /** null = not applicable to this command. */
    quantity: boolean | null;
    product: boolean | null;
    retailer: boolean | null;
  };
  parsing: { intent: boolean; slots: boolean | null; interpretation: Interpretation };
  resolution: { outcome: string; product: boolean | null; retailer: boolean | null; quantity: boolean | null; proposed?: { product: string; retailer: string; value?: string | null } };
  /** The app would propose exactly the intended change (or answer the intended question). */
  endToEnd: boolean | null;
  /** End to end AND every number and name was heard exactly (not rescued by fuzzy matching). */
  strict: boolean | null;
}

export const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFC")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

/** Word error rate (Levenshtein over words). */
export function wordErrorRate(ref: string, hyp: string): number {
  const r = words(ref);
  const h = words(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++)
    for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return r.length ? d[r.length][h.length] / r.length : 0;
}

const canonicalNumber = (v: string) => String(Number(v.replace(/,/g, "")));

/** Every number in the transcript, digits or words ("thirty four" → 34). */
export function numbersIn(transcript: string): string[] {
  const w = words(transcript);
  const out: string[] = [];
  for (let i = 0; i < w.length; ) {
    const n = /^[a-z]+$/.test(w[i]) || /^-?\d/.test(w[i]) ? readNumber(w.slice(i)) : null;
    if (n && !(n.used === 1 && (w[i] === "a" || w[i] === "an"))) {
      out.push(canonicalNumber(n.value));
      i += n.used;
    } else i++;
  }
  return out;
}

const heardAll = (transcript: string, expected?: string[]) => {
  if (!expected) return null;
  const said = new Set(words(transcript));
  return expected.every((w) => said.has(w));
};

export function contextOf(state: ReviewState): InterpretContext {
  return {
    retailers: state.groups.map((g) => g.retailerName.value ?? "").filter(Boolean),
    products: state.rows.map((r) => ({ name: r.productName.value ?? "", retailer: state.groups.find((g) => g.id === r.groupId)?.retailerName.value ?? null })),
  };
}

export async function scoreClip(c: VoiceCase, transcript: string, state: ReviewState): Promise<ClipScore> {
  const e = c.expect;
  const numbersHeard = numbersIn(transcript);
  const transcription = {
    wer: wordErrorRate(c.text, transcript),
    exact: words(c.text).join(" ") === words(transcript).join(" "),
    numbersHeard,
    // Exactly the intended number and no other: "34" for "30", or "30 40", is a quantity error.
    quantity: e.quantity ? numbersHeard.length === 1 && numbersHeard[0] === canonicalNumber(e.quantity) : null,
    product: heardAll(transcript, c.heard?.product),
    retailer: heardAll(transcript, c.heard?.retailer ?? c.heard?.to_retailer),
  };

  const interpretation = await new RuleBasedInterpreter().interpret(transcript, contextOf(state));
  const intent =
    e.kind === "transcript_only"
      ? true
      : interpretation.kind === e.kind &&
        (e.kind !== "query" || (interpretation.kind === "query" && interpretation.query === e.query)) &&
        (e.kind !== "action" || (interpretation.kind === "action" && interpretation.action.action === e.action));
  let slots: boolean | null = null;
  if (intent && interpretation.kind === "action") {
    const a = interpretation.action as Record<string, unknown>;
    slots = e.selectedLine ? JSON.stringify(a.product) === JSON.stringify(FOCUSED_LINE) : e.quantity ? canonicalNumber(String(a.new_value ?? "NaN")) === canonicalNumber(e.quantity) : true;
  }

  let resolution: ClipScore["resolution"] = { outcome: "not applicable", product: null, retailer: null, quantity: null };
  const needsResolution = e.kind === "action" && !e.selectedLine && (e.product || e.retailer || e.to_retailer);
  if (needsResolution) {
    const expectedRetailer = e.retailer ?? e.to_retailer;
    if (interpretation.kind !== "action") resolution = { outcome: "not parsed", product: e.product ? false : null, retailer: expectedRetailer ? false : null, quantity: e.quantity ? false : null };
    else {
      // The retailer is scored on its own, so a product clarification does not hide a correctly resolved retailer.
      const a = interpretation.action as { retailer?: Ref; to_retailer?: Ref };
      const spokenRetailer = e.to_retailer ? a.to_retailer : a.retailer;
      const r = spokenRetailer === undefined ? null : resolveRetailer(state, spokenRetailer);
      const retailerOk = expectedRetailer ? r?.kind === "resolved" && r.label === expectedRetailer : null;
      let n = 0;
      const plan = planAction(state, interpretation.action, "voice", () => `eval-${n++}`);
      if (plan.kind === "clarification_required") resolution = { outcome: `clarification (${plan.slot}, ${plan.reason})`, product: e.product ? false : null, retailer: retailerOk, quantity: e.quantity ? false : null };
      else if (plan.kind === "invalid") resolution = { outcome: `invalid: ${plan.message}`, product: null, retailer: retailerOk, quantity: e.quantity ? false : null };
      else {
        const op = plan.ops[0] as { op: string; rowId?: string; toGroupId?: string | null; field?: string; value?: string | null };
        const row = state.rows.find((r) => r.id === op.rowId);
        const productName = row?.productName.value ?? "";
        const groupId = op.op === "move_row" ? (op.toGroupId ?? null) : (row?.groupId ?? null);
        const retailerName = state.groups.find((g) => g.id === groupId)?.retailerName.value ?? "unassigned";
        resolution = {
          outcome: "proposal",
          product: e.product ? productName === e.product : null,
          retailer: expectedRetailer ? retailerName === expectedRetailer : null,
          quantity: e.quantity ? op.field === "quantity" && op.value !== null && op.value !== undefined && canonicalNumber(op.value) === canonicalNumber(e.quantity) : null,
          proposed: { product: productName, retailer: retailerName, value: op.value },
        };
      }
    }
  }

  let endToEnd: boolean | null;
  if (e.kind === "transcript_only") endToEnd = null;
  else if (!needsResolution) endToEnd = intent && slots !== false;
  else endToEnd = intent && slots !== false && resolution.outcome === "proposal" && [resolution.product, resolution.retailer, resolution.quantity].every((x) => x !== false);
  const strict = endToEnd === null ? null : endToEnd && [transcription.quantity, transcription.product, transcription.retailer].every((x) => x !== false);
  return { transcription, parsing: { intent, slots, interpretation }, resolution, endToEnd, strict };
}

const ratio = (xs: (boolean | null)[]) => {
  const applicable = xs.filter((x): x is boolean => x !== null);
  return { correct: applicable.filter(Boolean).length, of: applicable.length };
};

/** Totals for one run mode (e.g. baseline or with word boosting). */
export function summarise(scores: ClipScore[]) {
  return {
    clips: scores.length,
    meanWer: scores.length ? +(scores.reduce((s, x) => s + x.transcription.wer, 0) / scores.length).toFixed(3) : 0,
    transcriptExact: ratio(scores.map((s) => s.transcription.exact)),
    quantityHeard: ratio(scores.map((s) => s.transcription.quantity)),
    productHeard: ratio(scores.map((s) => s.transcription.product)),
    retailerHeard: ratio(scores.map((s) => s.transcription.retailer)),
    intentParsed: ratio(scores.map((s) => (s.endToEnd === null ? null : s.parsing.intent))),
    productResolved: ratio(scores.map((s) => s.resolution.product)),
    retailerResolved: ratio(scores.map((s) => s.resolution.retailer)),
    quantityProposed: ratio(scores.map((s) => s.resolution.quantity)),
    endToEnd: ratio(scores.map((s) => s.endToEnd)),
    strict: ratio(scores.map((s) => s.strict)),
  };
}
