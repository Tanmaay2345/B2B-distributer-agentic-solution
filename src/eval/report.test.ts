import path from "node:path";
import { describe, expect, it } from "vitest";
import { ExtractionOutputSchema, type ExtractionOutput } from "@/domain/extraction";
import { classify, fieldLevelReport, renderReport } from "./report";
import { expectedOutput, loadCases } from "./synthetic";
import { readFileSync } from "node:fs";

const present = (v: string) => ({ status: "present" as const, value: v, raw: v });
const missing = { status: "missing" as const, value: null, raw: null };
const unclear = (raw: string) => ({ status: "unclear" as const, value: null, raw });
const na = { status: "not_applicable" as const, value: null, raw: "-" };
type Row = ExtractionOutput["retailer_groups"][number]["rows"][number];
const row = (name: string, qty: Row["quantity"] | string, unit = "pkt", rate: Row["selling_rate"] = missing): Row => ({
  product_name: present(name),
  quantity: typeof qty === "string" ? present(qty) : qty,
  unit: present(unit),
  selling_rate: rate,
  discount_or_scheme: missing,
});
const doc = (groups: { name: string; delivery?: Row["quantity"]; rows: Row[] }[], unassigned: Row[] = []): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: groups.map((g) => ({ retailer_name: present(g.name), delivery_date_or_instructions: g.delivery ?? missing, rows: g.rows })),
  unassigned_rows: unassigned,
  document_notes: [],
});

const TRUTH = doc([
  { name: "Store A", delivery: present("before 10 am"), rows: [row("Parle-G 70g", "10", "cs", present("48")), row("Maggi 70g", "6", "box"), row("Maggi 70g", "2", "box")] },
  { name: "Store B", rows: [row("Tata Salt 1kg", "20")] },
]);

describe("field classification by risk", () => {
  it("separates visible, silent and invented errors", () => {
    expect(classify({ ...present("12"), source: "extracted" }, { ...present("12"), source: "extracted" })).toBe("correct");
    expect(classify({ ...unclear("1?"), source: "extracted" }, { ...present("12"), source: "extracted" })).toBe("flagged");
    expect(classify({ ...missing, source: "extracted" }, { ...present("12"), source: "extracted" })).toBe("flagged");
    expect(classify({ ...present("13"), source: "extracted" }, { ...present("12"), source: "extracted" })).toBe("wrong");
    expect(classify({ ...present("12"), source: "extracted" }, { ...missing, source: "extracted" })).toBe("invented");
    expect(classify({ ...present("12"), source: "extracted" }, { ...unclear("1?"), source: "extracted" })).toBe("invented");
    expect(classify({ ...missing, source: "extracted" }, { ...na, source: "extracted" })).toBe("other");
  });
});

describe("field-level report", () => {
  it("scores a perfect transcription as 100% on every field, including duplicate lines", () => {
    const r = fieldLevelReport(TRUTH, TRUTH);
    expect(r.findings).toEqual([]);
    expect(r.lines).toMatchObject({ expected: 4, matched: 4, missing: 0, extra: 0, wrongStore: 0 });
    for (const f of Object.values(r.fields)) expect(f.correct).toBe(f.total);
    expect(r.fields.productName.total).toBe(4);
    expect(r.fields.retailerName.total).toBe(2);
  });

  it("reports a misread product name as a wrong name on the same line, not as a lost line", () => {
    const got = doc([
      { name: "Store A", delivery: present("before 10 am"), rows: [row("Parle-C 70g", "10", "cs", present("48")), row("Maggi 70g", "6", "box"), row("Maggi 70g", "2", "box")] },
      { name: "Store B", rows: [row("Tata Salt 1kg", "20")] },
    ]);
    const r = fieldLevelReport(got, TRUTH);
    expect(r.lines.missing).toBe(0);
    expect(r.fields.productName.wrong).toBe(1);
    expect(r.fields.quantity.correct).toBe(4);
  });

  it("distinguishes flagged quantities, wrong rates, invented values, missing delivery and a wrong retailer name", () => {
    const got = doc([
      { name: "Store AA", delivery: missing, rows: [row("Parle-G 70g", unclear("1?"), "cs", present("84")), row("Maggi 70g", "6", "box", present("15")), row("Maggi 70g", "2", "box")] },
      { name: "Store B", rows: [row("Tata Salt 1kg", "20")] },
    ]);
    const r = fieldLevelReport(got, TRUTH);
    expect(r.fields.quantity).toMatchObject({ flagged: 1, correct: 3 });
    expect(r.fields.rate).toMatchObject({ wrong: 1, invented: 1, correct: 2 });
    expect(r.fields.deliveryOrInstructions).toMatchObject({ flagged: 1 });
    expect(r.fields.retailerName).toMatchObject({ wrong: 1 });
    // Silent and invented errors are listed before the flagged ones the reviewer can already see.
    expect(r.findings.map((f) => f.outcome)).toEqual(["invented", "wrong", "wrong", "flagged", "flagged"]);
  });

  it("reports missing lines, extra (invented) lines and a line under the wrong store", () => {
    const got = doc([
      { name: "Store A", delivery: present("before 10 am"), rows: [row("Parle-G 70g", "10", "cs", present("48")), row("Maggi 70g", "6", "box"), row("Tata Salt 1kg", "20"), row("Lux Soap", "3")] },
      { name: "Store B", rows: [] },
    ]);
    const r = fieldLevelReport(got, TRUTH);
    expect(r.lines).toMatchObject({ expected: 4, found: 4, missing: 1, extra: 1, wrongStore: 1 });
    expect(r.findings[0].outcome).toBe("wrong_store");
    expect(r.findings.some((f) => f.outcome === "extra_line" && f.got.includes("Lux Soap"))).toBe(true);
    expect(r.findings.some((f) => f.outcome === "missing_line" && f.expected.includes("Maggi"))).toBe(true);
  });

  it("matches the synthetic answer keys against themselves (harness check)", () => {
    for (const c of loadCases()) {
      const r = fieldLevelReport(expectedOutput(c), expectedOutput(c));
      expect(r.findings).toEqual([]);
    }
  });
});

describe("markdown report", () => {
  it("labels offline runs as not measuring extraction accuracy, and lists corrections", () => {
    const got = doc([{ name: "Store A", delivery: present("before 10 am"), rows: [row("Parle-G 70g", "11", "cs", present("48")), row("Maggi 70g", "6", "box"), row("Maggi 70g", "2", "box")] }, { name: "Store B", rows: [row("Tata Salt 1kg", "20")] }]);
    const md = renderReport({ title: "T", provider: "synthetic", model: null, real: false, documentSet: "x", cases: [{ id: "c1", report: fieldLevelReport(got, TRUTH) }, { id: "c2", error: "boom" }] });
    expect(md).toContain("OFFLINE — no model read the documents");
    expect(md).toContain("| Quantity | 4 | 3 | 75.0% | 0 | 1 | 0 | 0 |");
    expect(md).toContain('| wrong | store 1 (Store A), line 1 | Quantity | "10" | "11" |');
    expect(md).toContain("c2 (boom)");
  });
});

describe("ground-truth template for the real-document test", () => {
  it("is valid answer-key format and covers unclear, not-applicable, missing and duplicate lines", () => {
    const file = path.join(process.cwd(), "eval", "ground-truth.template.json");
    const cases = JSON.parse(readFileSync(file, "utf8")).cases;
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const out = ExtractionOutputSchema.parse(expectedOutput(c));
      expect(fieldLevelReport(out, out).findings).toEqual([]);
      const rows = out.retailer_groups.flatMap((g) => g.rows);
      const statuses = new Set(rows.flatMap((r) => Object.values(r).map((f) => f.status)));
      expect([...statuses].sort()).toEqual(["missing", "not_applicable", "present", "unclear"]);
    }
  });
});
