import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import type { Field, ProductRow, RetailerGroup, ReviewState } from "@/domain/types";

/**
 * Field-level comparison of an extraction with a manually verified answer key, for
 * the controlled real-document test (DESIGN.md §I.2, §J.0.7). Unlike `score.ts`
 * (row matching by exact product name, synthetic harness), this report:
 *  - scores all seven fields, including product name, retailer and delivery;
 *  - matches lines by name inside the same store, then by name in another store (a
 *    wrong-store line), then by position inside the same store, so a misread product
 *    name is reported as a wrong product name, not a lost line;
 *  - separates outcomes by risk: a value shown as unclear/missing is visible to the
 *    reviewer ("flagged"), a confident wrong value is not ("wrong"), and a value where
 *    the page has none, or only an illegible mark, is "invented".
 * Uses the same normalisation as the app (numbers, Devanagari digits, unit synonyms).
 */

export const REPORT_FIELDS = ["retailerName", "deliveryOrInstructions", "productName", "quantity", "unit", "rate", "discountOrScheme"] as const;
export type ReportField = (typeof REPORT_FIELDS)[number];

export type Outcome = "correct" | "flagged" | "wrong" | "invented" | "other";

export interface Finding {
  outcome: Exclude<Outcome, "correct"> | "missing_line" | "extra_line" | "wrong_store" | "missing_retailer" | "extra_retailer";
  where: string;
  field?: ReportField;
  expected: string;
  got: string;
}

export interface FieldReport {
  fields: Record<ReportField, Record<Outcome, number> & { total: number }>;
  lines: { expected: number; found: number; matched: number; missing: number; extra: number; wrongStore: number };
  retailers: { expected: number; found: number; matched: number };
  /** Everything a human must correct during review, most harmful first. */
  findings: Finding[];
}

const norm = (s: string) => s.toLowerCase().normalize("NFC").replace(/[^a-z0-9ऀ-ॿ%+]+/g, " ").trim();
const show = (f: Field<string | number>) => (f.status === "present" ? `"${f.value}"` : f.status === "unclear" ? `unclear "${f.raw ?? "?"}"` : f.status.replace("_", " "));
const same = (a: Field<string | number>, b: Field<string | number>) =>
  a.status === b.status && (a.status !== "present" || (typeof a.value === "number" ? a.value === b.value : norm(String(a.value)) === norm(String(b.value))));

/** Classifies one extracted field against its verified value. */
export function classify(got: Field<string | number>, expected: Field<string | number>): Outcome {
  if (same(got, expected)) return "correct";
  if (expected.status === "present") return got.status === "present" ? "wrong" : "flagged";
  // Nothing (or nothing legible) on the page, but a confident value was returned.
  if (got.status === "present") return "invented";
  return "other"; // e.g. "not applicable" read as "missing": harmless for entry
}

const SEVERITY: Record<Finding["outcome"], number> = { wrong_store: 0, extra_line: 1, invented: 2, wrong: 3, extra_retailer: 4, missing_line: 5, missing_retailer: 6, flagged: 7, other: 8 };

let counter = 0;
const newId = () => `r${++counter}`;

export function fieldLevelReport(actual: ExtractionOutput, expected: ExtractionOutput): FieldReport {
  const want = toReviewState(expected, newId);
  const got = toReviewState(actual, newId);
  const fields = Object.fromEntries(REPORT_FIELDS.map((k) => [k, { correct: 0, flagged: 0, wrong: 0, invented: 0, other: 0, total: 0 }])) as FieldReport["fields"];
  const findings: Finding[] = [];
  const record = (field: ReportField, where: string, g: Field<string | number>, e: Field<string | number>) => {
    const o = classify(g, e);
    fields[field][o]++;
    fields[field].total++;
    if (o !== "correct") findings.push({ outcome: o, where, field, expected: show(e), got: show(g) });
  };
  const storeLabel = (s: ReviewState, id: string | null) => {
    if (id === null) return "unassigned";
    const i = s.groups.findIndex((g) => g.id === id);
    const g = s.groups[i];
    return `store ${i + 1} (${g.retailerName.value ?? g.retailerName.raw ?? "no name"})`;
  };

  // Stores: by name, then remaining ones in page order (a misread name is a wrong retailer name, not a lost store).
  const groupMap = new Map<string, string>();
  const used = new Set<string>();
  const pair = (e: RetailerGroup, a: RetailerGroup) => {
    groupMap.set(e.id, a.id);
    used.add(a.id);
  };
  for (const e of want.groups) {
    const a = got.groups.find((x) => !used.has(x.id) && e.retailerName.value !== null && x.retailerName.value !== null && norm(String(x.retailerName.value)) === norm(String(e.retailerName.value)));
    if (a) pair(e, a);
  }
  for (const e of want.groups) {
    if (groupMap.has(e.id)) continue;
    const a = got.groups.find((x) => !used.has(x.id));
    if (a) pair(e, a);
  }
  for (const e of want.groups) {
    const where = storeLabel(want, e.id);
    const a = got.groups.find((x) => x.id === groupMap.get(e.id));
    if (!a) {
      findings.push({ outcome: "missing_retailer", where, expected: show(e.retailerName), got: "—" });
      continue;
    }
    record("retailerName", where, a.retailerName, e.retailerName);
    record("deliveryOrInstructions", where, a.deliveryOrInstructions, e.deliveryOrInstructions);
  }
  for (const a of got.groups) {
    if (!used.has(a.id)) findings.push({ outcome: "extra_retailer", where: storeLabel(got, a.id), expected: "—", got: show(a.retailerName) });
  }

  // Lines: within the matched store (or unassigned), by name first, then by position.
  const usedRows = new Set<string>();
  let matched = 0;
  let wrongStore = 0;
  const target = (e: ProductRow) => (e.groupId === null ? null : (groupMap.get(e.groupId) ?? "none"));
  const byName = (e: ProductRow, pool: ProductRow[]) =>
    pool.find((a) => !usedRows.has(a.id) && e.productName.value !== null && a.productName.value !== null && norm(String(a.productName.value)) === norm(String(e.productName.value)));
  const pairs = new Map<string, ProductRow>();
  for (const e of want.rows) {
    const a = byName(e, got.rows.filter((r) => r.groupId === target(e)));
    if (a) {
      pairs.set(e.id, a);
      usedRows.add(a.id);
    }
  }
  // Same product under a different store: the most harmful error (wrong customer).
  for (const e of want.rows) {
    if (pairs.has(e.id)) continue;
    const a = byName(e, got.rows);
    if (a) {
      pairs.set(e.id, a);
      usedRows.add(a.id);
      wrongStore++;
      findings.push({ outcome: "wrong_store", where: `${storeLabel(want, e.groupId)}, "${e.productName.value ?? e.productName.raw}"`, expected: storeLabel(want, e.groupId), got: storeLabel(got, a.groupId) });
    }
  }
  // Finally, by position inside the same store (a misread name stays on its line) — but only
  // when quantity or unit agrees; otherwise it is counted, conservatively, as a missing line
  // plus an extra (invented) line.
  for (const e of want.rows) {
    if (pairs.has(e.id)) continue;
    const a = got.rows.find((r) => !usedRows.has(r.id) && r.groupId === target(e) && (same(r.quantity, e.quantity) || same(r.unit, e.unit)));
    if (a) {
      pairs.set(e.id, a);
      usedRows.add(a.id);
    }
  }
  for (const e of want.rows) {
    const where = `${storeLabel(want, e.groupId)}, line ${want.rows.filter((r) => r.groupId === e.groupId).indexOf(e) + 1}`;
    const a = pairs.get(e.id);
    if (!a) {
      findings.push({ outcome: "missing_line", where, expected: `${show(e.productName)} × ${show(e.quantity)} ${show(e.unit)}`, got: "—" });
      continue;
    }
    matched++;
    for (const k of ["productName", "quantity", "unit", "rate", "discountOrScheme"] as const) record(k, where, a[k], e[k]);
  }
  for (const a of got.rows) {
    if (!usedRows.has(a.id)) findings.push({ outcome: "extra_line", where: storeLabel(got, a.groupId), expected: "—", got: `${show(a.productName)} × ${show(a.quantity)} ${show(a.unit)}` });
  }

  findings.sort((x, y) => SEVERITY[x.outcome] - SEVERITY[y.outcome]);
  return {
    fields,
    lines: { expected: want.rows.length, found: got.rows.length, matched, missing: want.rows.length - matched, extra: got.rows.length - usedRows.size, wrongStore },
    retailers: { expected: want.groups.length, found: got.groups.length, matched: groupMap.size },
    findings,
  };
}

const LABEL: Record<ReportField, string> = {
  retailerName: "Retailer name",
  deliveryOrInstructions: "Delivery / instructions",
  productName: "Product name",
  quantity: "Quantity",
  unit: "Unit",
  rate: "Rate",
  discountOrScheme: "Scheme / discount",
};
const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);

/** Human-readable test report (Markdown). `real` must be true only when a real model read a real document. */
export function renderReport(input: {
  title: string;
  provider: string;
  model: string | null;
  real: boolean;
  documentSet: string;
  cases: { id: string; report?: FieldReport; error?: string }[];
}): string {
  const out: string[] = [];
  out.push(`# ${input.title}`, "");
  out.push(`- Provider: ${input.provider}${input.model ? ` (${input.model})` : ""}`);
  out.push(`- Document set: ${input.documentSet}`);
  out.push(`- Kind: **${input.real ? "REAL — a model read the documents" : "OFFLINE — no model read the documents; this checks the harness, not extraction accuracy"}**`);
  out.push(`- Generated: ${new Date().toISOString()}`, "");
  out.push("Outcome meanings: **correct**; **flagged** = shown to the reviewer as unclear/missing (must be entered by hand); **wrong** = a confident but incorrect value (silent error); **invented** = a confident value where the page has none or only an illegible mark; **other** = harmless status difference.", "");
  const reports = input.cases.filter((c) => c.report).map((c) => c.report!);
  const total = (k: ReportField, o: Outcome | "total") => reports.reduce((n, r) => n + r.fields[k][o], 0);
  out.push("## Field-level results (all documents)", "", "| Field | Total | Correct | Accuracy | Flagged | Wrong | Invented | Other |", "|---|---|---|---|---|---|---|---|");
  for (const k of REPORT_FIELDS) {
    out.push(`| ${LABEL[k]} | ${total(k, "total")} | ${total(k, "correct")} | ${pct(total(k, "correct"), total(k, "total"))} | ${total(k, "flagged")} | ${total(k, "wrong")} | ${total(k, "invented")} | ${total(k, "other")} |`);
  }
  const lines = (k: keyof FieldReport["lines"]) => reports.reduce((n, r) => n + r.lines[k], 0);
  out.push("", `Lines: expected ${lines("expected")}, found ${lines("found")}, matched ${lines("matched")}, **missing ${lines("missing")}**, **extra ${lines("extra")}**, **wrong store ${lines("wrongStore")}**.`);
  const errors = input.cases.filter((c) => c.error);
  if (errors.length) out.push("", `Documents that failed to extract: ${errors.map((c) => `${c.id} (${c.error})`).join("; ")}`);
  for (const c of input.cases) {
    out.push("", `## ${c.id}`);
    if (c.error) {
      out.push("", `Extraction failed: ${c.error}`);
      continue;
    }
    const r = c.report!;
    out.push("", `Retailers ${r.retailers.matched}/${r.retailers.expected} · lines ${r.lines.matched}/${r.lines.expected} (missing ${r.lines.missing}, extra ${r.lines.extra}, wrong store ${r.lines.wrongStore})`);
    if (r.findings.length === 0) {
      out.push("", "No corrections needed.");
      continue;
    }
    out.push("", "Corrections a human must make (most harmful first):", "", "| Outcome | Where | Field | Verified value | Extracted |", "|---|---|---|---|---|");
    for (const f of r.findings) out.push(`| ${f.outcome} | ${f.where} | ${f.field ? LABEL[f.field] : "—"} | ${f.expected} | ${f.got} |`);
  }
  return out.join("\n") + "\n";
}
