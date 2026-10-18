import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import type { Field, ProductRow, RowFieldKey } from "@/domain/types";

/**
 * Compares an extractor's output with a slip's answer key, using the same
 * normalisation the app applies (numbers, Devanagari digits, unit synonyms).
 * Feeds the first use case's accuracy criteria (DESIGN.md §J.0).
 */

const SCORED_FIELDS: RowFieldKey[] = ["quantity", "unit", "rate", "discountOrScheme"];

export interface Mismatch {
  kind: "missing_retailer" | "extra_retailer" | "missing_row" | "extra_row" | "wrong_group" | "field";
  detail: string;
}

export interface CaseScore {
  retailers: { expected: number; found: number; matched: number };
  rows: { expected: number; found: number; matched: number; correctlyGrouped: number; wrongStore: number };
  fields: Record<string, { correct: number; total: number }>;
  mismatches: Mismatch[];
}

const norm = (s: string) => s.toLowerCase().normalize("NFC").replace(/[^a-z0-9ऀ-ॿ%+]+/g, " ").trim();

function fieldKey(f: Field<string | number>): string {
  if (f.status !== "present") return f.status;
  return typeof f.value === "number" ? `#${f.value}` : `=${norm(String(f.value))}`;
}

let counter = 0;
const newId = () => `e${++counter}`;

export function scoreExtraction(actual: ExtractionOutput, expected: ExtractionOutput): CaseScore {
  const want = toReviewState(expected, newId);
  const got = toReviewState(actual, newId);
  const mismatches: Mismatch[] = [];

  // Match retailer groups by normalised name.
  const groupMap = new Map<string, string>(); // expected group id → actual group id
  const usedGroups = new Set<string>();
  for (const g of want.groups) {
    const name = g.retailerName.value ? norm(g.retailerName.value) : null;
    const match = got.groups.find((a) => !usedGroups.has(a.id) && name !== null && a.retailerName.value !== null && norm(a.retailerName.value) === name);
    if (match) {
      groupMap.set(g.id, match.id);
      usedGroups.add(match.id);
    } else {
      mismatches.push({ kind: "missing_retailer", detail: `Retailer "${g.retailerName.value ?? g.retailerName.raw}" not found` });
    }
  }
  for (const a of got.groups) {
    if (!usedGroups.has(a.id)) mismatches.push({ kind: "extra_retailer", detail: `Unexpected retailer "${a.retailerName.value ?? a.retailerName.raw}"` });
  }

  // Match rows by normalised product name; then check grouping and fields.
  const fields: CaseScore["fields"] = Object.fromEntries(SCORED_FIELDS.map((k) => [k, { correct: 0, total: 0 }]));
  const usedRows = new Set<string>();
  let matched = 0;
  let correctlyGrouped = 0;
  let wrongStore = 0;
  for (const r of want.rows) {
    const name = r.productName.value ? norm(r.productName.value) : null;
    const match: ProductRow | undefined = got.rows.find((a) => !usedRows.has(a.id) && name !== null && a.productName.value !== null && norm(a.productName.value) === name);
    if (!match) {
      mismatches.push({ kind: "missing_row", detail: `Product "${r.productName.value}" not found` });
      continue;
    }
    usedRows.add(match.id);
    matched++;
    const expectedGroup = r.groupId === null ? null : groupMap.get(r.groupId) ?? "unmatched";
    if (match.groupId === expectedGroup) {
      correctlyGrouped++;
    } else {
      // Placing a product under another existing store is the most harmful error (wrong customer).
      if (match.groupId !== null) wrongStore++;
      mismatches.push({ kind: "wrong_group", detail: `"${r.productName.value}" expected under ${expectedGroup === null ? "unassigned" : "its own store"}, found ${match.groupId === null ? "unassigned" : "under a different store"}` });
    }
    for (const key of SCORED_FIELDS) {
      fields[key].total++;
      const a = fieldKey(match[key] as Field<string | number>);
      const e = fieldKey(r[key] as Field<string | number>);
      if (a === e) fields[key].correct++;
      else mismatches.push({ kind: "field", detail: `"${r.productName.value}" ${key}: expected ${e}, got ${a}` });
    }
  }
  for (const a of got.rows) {
    if (!usedRows.has(a.id)) mismatches.push({ kind: "extra_row", detail: `Unexpected product "${a.productName.value ?? a.productName.raw}"` });
  }

  return {
    retailers: { expected: want.groups.length, found: got.groups.length, matched: groupMap.size },
    rows: { expected: want.rows.length, found: got.rows.length, matched, correctlyGrouped, wrongStore },
    fields,
    mismatches,
  };
}

