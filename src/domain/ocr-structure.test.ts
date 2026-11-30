import { describe, expect, it } from "vitest";
import { checkExtractionResult, toExtractionResult } from "./extraction-result";
import { toReviewState } from "./extraction";
import { linesOf, structureOcr, type OcrPage, type OcrWord } from "./ocr-structure";

/**
 * D-122 (Phase 5 P5.3, F2): OCR words → the same structure Gemini returns. Pages here are built from lines of text, one
 * word box per word; `~` after a word marks it as read with low confidence.
 */
function page(lines: string[], opts: { page?: number; shuffle?: boolean; tilt?: number } = {}): OcrPage {
  const words: OcrWord[] = [];
  lines.forEach((line, i) => {
    let x = 0.05;
    for (const token of line.split(" ").filter(Boolean)) {
      const low = token.endsWith("~");
      const text = low ? token.slice(0, -1) : token;
      const w = 0.012 * text.length + 0.01;
      const top = 0.05 + i * 0.04 + (opts.tilt ?? 0) * x;
      words.push({ text, box: [x, top, Math.min(0.99, x + w), top + 0.02], confidence: low ? 0.4 : 0.97 });
      x += w + 0.015;
    }
  });
  if (opts.shuffle) words.reverse();
  return { page: opts.page ?? 1, words };
}
const value = (f: { status: string; value: string | null }) => (f.status === "present" ? f.value : `<${f.status}>`);
const ok = (r: ReturnType<typeof structureOcr>) => {
  if (!r.ok) throw new Error(`not structured: ${r.reason}`);
  return r;
};
const rows = (r: ReturnType<typeof ok>, g: number) => r.output.retailer_groups[g].rows.map((x) => [value(x.product_name), value(x.quantity), value(x.unit)]);

describe("OCR structuring rules (D-122)", () => {
  it("\"Parle-G\" split by the OCR into Parle / - / G with touching boxes is read back as Parle-G; a spaced dash stays spaced", () => {
    const h = 0.02;
    const w = (text: string, x0: number, x1: number, y = 0.2) => ({ text, box: [x0, y, x1, y + h] as [number, number, number, number], confidence: 0.98 });
    const r = ok(structureOcr([{ page: 1, words: [
      w("Sharma", 0.1, 0.2, 0.1), w("General", 0.21, 0.33, 0.1), w("Store", 0.34, 0.42, 0.1),
      w("Parle", 0.1, 0.18), w("-", 0.18, 0.19), w("G", 0.19, 0.21), w("Biscuits", 0.225, 0.35), w("10", 0.4, 0.43), w("packet", 0.44, 0.55),
      w("Good", 0.1, 0.17, 0.3), w("-", 0.2, 0.21, 0.3), w("Day", 0.24, 0.3, 0.3), w("4", 0.35, 0.37, 0.3), w("box", 0.38, 0.44, 0.3),
    ] }], { minConfidence: 0.85 }));
    expect(rows(r, 0)).toEqual([["Parle-G Biscuits", "10", "packet"], ["Good - Day", "4", "box"]]);
  });

  it("an order form's label is not part of the store's name: \"Retailer: Sharma General Store\" (Production test 2026-11-15)", () => {
    const r = ok(structureOcr([page(["ORDER FORM", "Retailer: Sharma General Store", "Parle-G Biscuits 10 packet", "Tata Salt 5 packet", "Maggi Noodles 12 packet"])], { minConfidence: 0.85 }));
    expect(r.output.retailer_groups).toHaveLength(1);
    expect(r.output.retailer_groups[0].retailer_name).toMatchObject({ status: "present", value: "Sharma General Store", raw: "Retailer: Sharma General Store" });
    expect(rows(r, 0)).toEqual([["Parle-G Biscuits", "10", "packet"], ["Tata Salt", "5", "packet"], ["Maggi Noodles", "12", "packet"]]);
    for (const named of ["Shop name - Gupta Kirana", "Dukaan: Gupta Kirana", "Party Name: Gupta Kirana"]) {
      expect(ok(structureOcr([page([named, "Maggi 4 pcs"])], { minConfidence: 0.85 })).output.retailer_groups[0].retailer_name.value).toBe("Gupta Kirana");
    }
    // A store whose real name starts with such a word, without a colon or dash, is kept as written.
    expect(ok(structureOcr([page(["Store Kirana Bhandar", "Maggi 4 pcs"])], { minConfidence: 0.85 })).output.retailer_groups[0].retailer_name.value).toBe("Store Kirana Bhandar");
  });

  it("a slip with three stores: one section per store, their lines under them, numbering removed from products", () => {
    const r = ok(
      structureOcr([
        page([
          "1) Raju General Store",
          "1. Maggi Masala 70g - 40 pcs",
          "2. Parle-G 100g x 24",
          "2) Patel Kirana",
          "Tata Salt 1kg 10 pcs",
          "3) Sharma Provision Store",
          "Surf Excel 500g 6 box",
        ]),
      ]),
    );
    expect(r.output.retailer_groups.map((g) => value(g.retailer_name))).toEqual(["1) Raju General Store", "2) Patel Kirana", "3) Sharma Provision Store"]);
    expect(rows(r, 0)).toEqual([
      ["Maggi Masala 70g", "40", "piece"],
      ["Parle-G 100g", "24", "<missing>"],
    ]);
    expect(rows(r, 1)).toEqual([["Tata Salt 1kg", "10", "piece"]]);
    expect(rows(r, 2)).toEqual([["Surf Excel 500g", "6", "box"]]);
    expect(r.output.unassigned_rows).toEqual([]);
    expect(r.stats).toMatchObject({ productLines: 4, sections: 3, unclearFields: 0 });
    // The review takes it as it takes Gemini's answer (the store numbering is removed there, D-111).
    const review = toReviewState(r.output, (() => { let n = 0; return () => `id-${++n}`; })());
    expect(review.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store", "Patel Kirana", "Sharma Provision Store"]);
  });

  it("every value has evidence that points at it, and the result passes the same check as any reading", () => {
    const r = ok(structureOcr([page(["Raju General Store", "Maggi 40 pcs @ 12"])]));
    const result = toExtractionResult(r.output, { kind: "ocr", provider: "test-ocr", model: null, servedModel: null }, [], { fields: r.evidence });
    expect(checkExtractionResult(result).ok).toBe(true);
    expect(r.evidence.map((e) => e.path)).toEqual(["/retailer_groups/0/retailer_name", "/retailer_groups/0/rows/0/product_name", "/retailer_groups/0/rows/0/quantity", "/retailer_groups/0/rows/0/unit", "/retailer_groups/0/rows/0/selling_rate"]);
    expect(r.evidence[2]).toMatchObject({ page: 1, text: "40", confidence: 0.97 });
    expect(value(r.output.retailer_groups[0].rows[0].selling_rate)).toBe("12");
  });

  it("a weight or volume at the end may be the pack size: the quantity is left for a person, never guessed", () => {
    const r = ok(structureOcr([page(["Raju General Store", "Sugar 5 kg", "Tata Salt 1kg", "Oil 2 litre", "Maggi 70g 40 pcs"])]));
    expect(rows(r, 0)).toEqual([
      ["Sugar", "<unclear>", "kg"],
      ["Tata Salt", "<unclear>", "<missing>"],
      ["Oil", "<unclear>", "litre"],
      ["Maggi 70g", "40", "piece"],
    ]);
    expect(r.output.retailer_groups[0].rows[1].quantity.raw).toBe("1kg"); // what was read is kept
  });

  it("rates and schemes are taken off first, so their numbers are never the quantity", () => {
    const r = ok(structureOcr([page(["Raju General Store", "Maggi 40 pcs 2 free", "Parle-G 24 Rs 10", "Lux soap 12 pcs 5% off"])]));
    expect(rows(r, 0)).toEqual([
      ["Maggi", "40", "piece"],
      ["Parle-G", "24", "<missing>"],
      ["Lux soap", "12", "piece"],
    ]);
    const [a, b, c] = r.output.retailer_groups[0].rows;
    expect([value(a.discount_or_scheme), value(b.selling_rate), value(c.discount_or_scheme)]).toEqual(["2 free", "10", "5% off"]);
  });

  it("a low-confidence word makes its value unclear (blocking), with what was read kept", () => {
    const r = ok(structureOcr([page(["Raju General~ Store", "Maggi 4O~ pcs", "Parle-G~ 24 pcs"])]));
    const g = r.output.retailer_groups[0];
    expect(g.retailer_name).toEqual({ status: "unclear", value: null, raw: "Raju General Store" });
    // "4O" is not a number: not a product line by itself, so the line is read as text and kept as a note.
    expect(rows(r, 0)).toEqual([["<unclear>", "24", "piece"]]);
    expect(r.output.document_notes.some((n) => n.includes("Maggi 4O pcs"))).toBe(true);
    expect(r.stats.unclearFields).toBe(2);
  });

  it("phone and delivery note before a store's first line; other stray text kept as a note, never placed", () => {
    const r = ok(structureOcr([page(["Raju General Store", "98765 43210", "Deliver by Friday", "near bus stand", "Maggi 40 pcs"])]));
    const g = r.output.retailer_groups[0];
    expect(value(g.retailer_phone!)).toBe("98765 43210");
    expect(value(g.delivery_date_or_instructions)).toBe("Deliver by Friday");
    expect(r.output.document_notes).toContain("Text not placed: near bus stand");
    expect(rows(r, 0)).toEqual([["Maggi", "40", "piece"]]);
  });

  it("lines before any store are unassigned; a heading with nothing under it is not a store", () => {
    const r = ok(structureOcr([page(["Order list", "Maggi 40 pcs", "Raju General Store", "Parle-G 24 pcs", "Patel Kirana"])]));
    expect(r.output.unassigned_rows.map((x) => value(x.product_name))).toEqual(["Maggi"]);
    expect(r.output.retailer_groups.map((g) => value(g.retailer_name))).toEqual(["Raju General Store"]);
    expect(r.output.document_notes).toEqual(expect.arrayContaining(["Text not placed: Order list", "Heading without products: Patel Kirana"]));
    expect(checkExtractionResult(toExtractionResult(r.output, { kind: "ocr", provider: "t", model: null, servedModel: null }, [], { fields: r.evidence })).ok).toBe(true);
  });

  it("words come back in any order and slightly tilted: lines are rebuilt by position", () => {
    const lines = ["Raju General Store", "Maggi Masala 40 pcs", "Parle-G 24 pcs"];
    const straight = ok(structureOcr([page(lines)]));
    const messy = ok(structureOcr([page(lines, { shuffle: true, tilt: 0.02 })]));
    expect(rows(messy, 0)).toEqual(rows(straight, 0));
    expect(linesOf(page(lines, { shuffle: true })).map((l) => l.words.map((w) => w.text).join(" "))).toEqual(lines);
  });

  it("Devanagari digits and Hindi names are read as written", () => {
    const r = ok(structureOcr([page(["राजू किराना स्टोर:", "मैगी १२ pcs"])]));
    expect(value(r.output.retailer_groups[0].retailer_name)).toBe("राजू किराना स्टोर:");
    expect(rows(r, 0)).toEqual([["मैगी", "12", "piece"]]);
  });

  it("two pages: sections continue across pages, evidence names the page", () => {
    const r = ok(structureOcr([page(["Raju General Store", "Maggi 40 pcs"]), page(["Parle-G 24 pcs", "Patel Kirana", "Tata Salt 10 pcs"], { page: 2 })]));
    expect(rows(r, 0)).toEqual([["Maggi", "40", "piece"], ["Parle-G", "24", "piece"]]);
    expect(r.evidence.find((e) => e.path === "/retailer_groups/0/rows/1/quantity")!.page).toBe(2);
  });

  it("nothing usable: no text, or text without one product line, is reported, not turned into an empty order", () => {
    expect(structureOcr([{ page: 1, words: [] }])).toEqual({ ok: false, reason: "no_text" });
    expect(structureOcr([page(["Happy Diwali", "From all of us"])])).toEqual({ ok: false, reason: "no_product_lines" });
  });
});

/**
 * D-163 (QA audit 2026-11-30): a printed invoice's table. Before, its rate was read as the quantity ("Parle-G 70g 10 cs 50"
 * → quantity 50, marked present) and "Bill to: …" was set aside as a title, so the store was a banner line.
 */
describe("printed invoice tables (D-163)", () => {
  // Words at fixed column positions, as a printed table puts them: item at 0.08, qty 0.50, unit 0.60, rate 0.72.
  const at = (cells: [string, number][], y: number): OcrWord[] =>
    cells.flatMap(([text, x0]) => {
      let x = x0;
      return text.split(" ").map((t) => {
        const w = { text: t, box: [x, y, x + 0.012 * t.length + 0.01, y + 0.02] as [number, number, number, number], confidence: 1 };
        x += 0.012 * t.length + 0.025;
        return w;
      });
    });
  const invoice = (extra: OcrWord[] = []): OcrPage => ({
    page: 1,
    words: [
      ...at([["SYNTHETIC TEST DOCUMENT - not a real invoice", 0.08]], 0.03),
      ...at([["TAX INVOICE", 0.08]], 0.08),
      ...at([["Bill to: Sharma General Store", 0.08]], 0.13),
      ...at([["Invoice No: SYN-1201", 0.08], ["Invoice Date: 30/11/2026", 0.55]], 0.17),
      ...at([["Item", 0.08], ["Qty", 0.5], ["Unit", 0.6], ["Rate", 0.72]], 0.23),
      ...at([["Parle-G 70g", 0.08], ["10", 0.5], ["cs", 0.6], ["50", 0.72]], 0.27),
      ...at([["Tata Salt 1kg", 0.08], ["20", 0.5], ["pkt", 0.6], ["25", 0.72]], 0.31),
      ...at([["Maggi Masala 70g", 0.08], ["6", 0.5], ["box", 0.6], ["120", 0.72]], 0.35),
      ...extra,
    ],
  });
  const full = (f: { status: string; value: string | null }) => (f.status === "present" ? f.value : `<${f.status}>`);

  it("reads each row by its columns: the rate is never the quantity, and the units are the invoice's", () => {
    const r = ok(structureOcr([invoice()]));
    expect(r.output.retailer_groups).toHaveLength(1);
    expect(r.output.retailer_groups[0].rows.map((x) => [full(x.product_name), full(x.quantity), full(x.unit), full(x.selling_rate)])).toEqual([
      ["Parle-G 70g", "10", "case", "50"],
      ["Tata Salt 1kg", "20", "packet", "25"],
      ["Maggi Masala 70g", "6", "box", "120"],
    ]);
  });

  it("'Bill to:' names the store; the banner, title and invoice number are kept as notes, never as a store", () => {
    const r = ok(structureOcr([invoice()]));
    expect(full(r.output.retailer_groups[0].retailer_name)).toBe("Sharma General Store");
    expect(r.output.retailer_groups[0].retailer_name.raw).toBe("Bill to: Sharma General Store");
    expect(r.output.document_notes.join(" | ")).toMatch(/SYNTHETIC TEST DOCUMENT/);
  });

  it("the invoice's own labelled date is read as written; an unlabelled number is never taken for it", () => {
    const r = ok(structureOcr([invoice()]));
    expect(r.output.document_date).toMatchObject({ status: "present", value: "30/11/2026" });
    expect(r.evidence.some((e) => e.path === "/document_date")).toBe(true);
    const slip: OcrPage = { page: 1, words: [...at([["Sharma Store", 0.08]], 0.1), ...at([["Tata Salt 1kg 12/11/26 20 pkt", 0.08]], 0.2)] };
    expect(ok(structureOcr([slip])).output.document_date).toBeUndefined();
  });

  it("totals and tax lines after the table are never products", () => {
    const r = ok(structureOcr([invoice([...at([["Total", 0.08], ["1440", 0.72]], 0.4), ...at([["GST 5%", 0.08], ["72", 0.72]], 0.44)])]));
    expect(r.output.retailer_groups[0].rows).toHaveLength(3);
    expect(r.output.unassigned_rows).toHaveLength(0);
  });

  it("a row with no number in the quantity column ends the table instead of guessing", () => {
    const r = ok(structureOcr([invoice(at([["Thank you for your business", 0.08]], 0.4))]));
    expect(r.output.retailer_groups[0].rows).toHaveLength(3);
  });
});
