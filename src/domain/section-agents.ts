import { checkExtractionResult, type ExtractionResult } from "./extraction-result";
import type { ExtractionOutput } from "./extraction";
import type { EarlierLine } from "./integration";
import { productNamesAlike, retailerNamesAlike } from "./names";
import { retailerKey, stripListMarker } from "./retailers";

/**
 * The fallback path's section agents (D-123, Phase 5 P5.4): after OCR and the structuring rules (D-122), each retailer
 * section is checked against the organisation's records by two independent agents, run side by side as job steps,
 * then one consolidation step combines what they found. Pure and deterministic: no model, no I/O.
 *
 *   * Retailer Identification (F3), per section: is the name read exactly a retailer on record (case, spacing and the
 *     slip's numbering aside), like one (a possible misreading), new, or not readable?
 *   * Product Recognition (F4), per section: the same for each line's product, against that retailer's own earlier
 *     lines first, then the organisation's; and the unit that retailer always used for it, if the line has none.
 *   * Consolidation (F5): an exact match takes the record's spelling (what was read stays in `raw`); everything else is
 *     said in a note for the person and changes nothing. Sections, lines, quantities, units and their order never
 *     change, so no line can move to another retailer, and nothing is merged, created, filled in or approved here.
 *     If an agent's finding is missing or does not fit the reading, the reading is used as it was.
 *
 * The save that follows places each section (known / new / needs a choice, D-083) exactly as for any reading.
 */

export type MatchStatus = "exact" | "look_alike" | "new" | "unclear" | "missing";

export interface RetailerFinding {
  section: number;
  status: MatchStatus;
  /** The name as read (null when none could be read). */
  read: string | null;
  /** The record's spelling, for an exact match. */
  known: string | null;
  /** Records it looks like (look_alike), at most 3. */
  candidates: string[];
}

export interface ProductFinding {
  row: number;
  status: MatchStatus;
  read: string | null;
  known: string | null;
  candidates: string[];
  /** The one unit this retailer has used for this product on every earlier line (at least 2), when the line has none. */
  usualUnit: string | null;
}

/** `section`: a retailer section's index, or "unassigned" for the lines read without a retailer. */
export interface ProductFindings {
  section: number | "unassigned";
  rows: ProductFinding[];
}

export interface AgentContext {
  knownRetailers: string[];
  /** Earlier lines on record, newest first (D-083). */
  earlier: EarlierLine[];
  /** Product records (D-120), when kept. */
  products?: string[];
}

const MAX_CANDIDATES = 3;
const nameKey = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const presentValue = (f: { status: string; value: string | null }) => (f.status === "present" && f.value ? f.value : null);

export function identifyRetailer(output: ExtractionOutput, section: number, ctx: Pick<AgentContext, "knownRetailers">): RetailerFinding {
  const group = output.retailer_groups[section];
  if (!group) throw new Error(`No retailer section ${section}.`);
  const field = group.retailer_name;
  const name = presentValue(field);
  if (!name) return { section, status: field.status === "unclear" ? "unclear" : "missing", read: field.raw, known: null, candidates: [] };
  const exact = ctx.knownRetailers.find((k) => retailerKey(k) === retailerKey(name));
  if (exact) return { section, status: "exact", read: name, known: exact, candidates: [] };
  const alike = ctx.knownRetailers.filter((k) => retailerNamesAlike(name, k)).slice(0, MAX_CANDIDATES);
  return { section, status: alike.length ? "look_alike" : "new", read: name, known: null, candidates: alike };
}

export function recogniseProducts(output: ExtractionOutput, section: number | "unassigned", ctx: AgentContext): ProductFindings {
  const rows = section === "unassigned" ? output.unassigned_rows : output.retailer_groups[section]?.rows;
  if (!rows) throw new Error(`No retailer section ${section}.`);
  const retailerName = section === "unassigned" ? null : presentValue(output.retailer_groups[section].retailer_name);
  const ownKey = retailerName ? retailerKey(retailerName) : null;
  // This retailer's own products first, then the organisation's, then product records; each name once.
  const own = ownKey ? ctx.earlier.filter((l) => l.retailerKey === ownKey) : [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const n of [...own.map((l) => l.product), ...ctx.earlier.map((l) => l.product), ...(ctx.products ?? [])]) {
    const k = nameKey(n);
    if (!seen.has(k)) {
      seen.add(k);
      names.push(n);
    }
  }
  return {
    section,
    rows: rows.map((row, i): ProductFinding => {
      const name = presentValue(row.product_name);
      if (!name) return { row: i, status: row.product_name.status === "unclear" ? "unclear" : "missing", read: row.product_name.raw, known: null, candidates: [], usualUnit: null };
      const exact = names.find((n) => nameKey(n) === nameKey(name)) ?? null;
      const candidates = exact ? [] : names.filter((n) => productNamesAlike(name, n)).slice(0, MAX_CANDIDATES);
      const product = exact ?? (candidates.length === 1 ? candidates[0] : null);
      let usualUnit: string | null = null;
      if (row.unit.status === "missing" && exact && product) {
        const units = own.filter((l) => nameKey(l.product) === nameKey(product)).map((l) => l.unit);
        if (units.length >= 2 && units.every((u) => u !== null && u === units[0])) usualUnit = units[0];
      }
      return { row: i, status: exact ? "exact" : candidates.length ? "look_alike" : "new", read: name, known: exact, candidates, usualUnit };
    }),
  };
}

export interface ConsolidationSummary {
  /** Values that took the record's spelling. */
  adopted: number;
  /** Notes added for the person. */
  notes: number;
  /** Findings not used because they were missing or did not fit the reading. */
  ignored: number;
}

/**
 * The reading with the agents' findings combined (F5). Only `value`s of fields read as present change, and only to the
 * spelling of an exact match; everything else becomes a note. The result is checked again like any reading; if the
 * combination would not pass, the reading is returned unchanged.
 */
export function consolidate(result: ExtractionResult, retailers: readonly (RetailerFinding | null)[], products: readonly (ProductFindings | null)[]): { result: ExtractionResult; summary: ConsolidationSummary } {
  const output: ExtractionOutput = structuredClone(result.output);
  const notes: string[] = [];
  const summary: ConsolidationSummary = { adopted: 0, notes: 0, ignored: 0 };
  const sectionName = (s: number | "unassigned") => (s === "unassigned" ? "lines without a retailer" : `"${stripListMarker(output.retailer_groups[s]?.retailer_name.raw ?? `section ${s + 1}`)}"`);

  for (const f of retailers) {
    const group = f ? output.retailer_groups[f.section] : undefined;
    if (!f || !group || (presentValue(group.retailer_name) ?? group.retailer_name.raw) !== f.read) {
      summary.ignored++;
      continue;
    }
    if (f.status === "exact" && f.known && group.retailer_name.status === "present") {
      if (group.retailer_name.value !== f.known) summary.adopted++;
      group.retailer_name = { ...group.retailer_name, value: f.known };
    } else if (f.status === "look_alike") {
      notes.push(`Retailer "${f.read}" looks like ${f.candidates.map((c) => `"${c}"`).join(" or ")} on record: possibly misread. Check before approving.`);
    }
  }

  for (const p of products) {
    const rows = !p ? undefined : p.section === "unassigned" ? output.unassigned_rows : output.retailer_groups[p.section]?.rows;
    if (!p || !rows || rows.length !== p.rows.length) {
      summary.ignored++;
      continue;
    }
    for (const f of p.rows) {
      const row = rows[f.row];
      const read = row ? (presentValue(row.product_name) ?? row.product_name.raw) : undefined;
      if (!row || read !== f.read) {
        summary.ignored++;
        continue;
      }
      if (f.status === "exact" && f.known && row.product_name.status === "present") {
        if (row.product_name.value !== f.known) summary.adopted++;
        row.product_name = { ...row.product_name, value: f.known };
        if (f.usualUnit) notes.push(`${sectionName(p.section)}: "${f.known}" has no unit; this retailer has always ordered it in "${f.usualUnit}".`);
      } else if (f.status === "look_alike") {
        notes.push(`${sectionName(p.section)}: product "${f.read}" looks like ${f.candidates.map((c) => `"${c}"`).join(" or ")} on record: possibly misread.`);
      }
    }
  }

  summary.notes = notes.length;
  output.document_notes = [...output.document_notes, ...notes].slice(0, 80);
  const combined: ExtractionResult = { ...result, output };
  const checked = checkExtractionResult(combined);
  if (!checked.ok || !sameShape(result.output, output)) return { result, summary: { adopted: 0, notes: 0, ignored: summary.ignored + summary.adopted + summary.notes } };
  return { result: checked.result, summary };
}

/** Same sections, same lines in the same places, same quantities and units: only names and notes may differ. */
function sameShape(a: ExtractionOutput, b: ExtractionOutput): boolean {
  const rowsKey = (rows: ExtractionOutput["unassigned_rows"]) => JSON.stringify(rows.map((r) => [r.quantity, r.unit, r.selling_rate, r.discount_or_scheme, r.product_name.status, r.product_name.raw]));
  if (a.retailer_groups.length !== b.retailer_groups.length || rowsKey(a.unassigned_rows) !== rowsKey(b.unassigned_rows)) return false;
  return a.retailer_groups.every((g, i) => {
    const h = b.retailer_groups[i];
    return rowsKey(g.rows) === rowsKey(h.rows) && g.retailer_name.raw === h.retailer_name.raw && g.retailer_name.status === h.retailer_name.status && JSON.stringify(g.delivery_date_or_instructions) === JSON.stringify(h.delivery_date_or_instructions);
  });
}
