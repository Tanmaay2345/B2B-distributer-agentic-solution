import { describe, expect, it } from "vitest";
import { ExtractionRejectedError, toReviewState, type ExtractionOutput } from "./extraction";
import { normaliseUnit, parsePlainNumber } from "./fields";
import { applyReviewOp, checkQuantityEntry, MAX_QUANTITY } from "./review";
import { validateReview } from "./validation";

let n = 0;
const newId = () => `id${++n}`;
const f = (status: "present" | "unclear" | "missing" | "not_applicable", value: string | null = null, raw: string | null = value) => ({ status, value, raw });
const row = (name: string, qty = "5", unit = "cs") => ({
  product_name: f("present", name),
  quantity: f("present", qty),
  unit: f("present", unit),
  selling_rate: f("missing"),
  discount_or_scheme: f("missing"),
});
const doc = (over: Partial<ExtractionOutput> = {}): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: [],
  unassigned_rows: [],
  document_notes: [],
  ...over,
});
const codes = (out: ExtractionOutput) => validateReview(toReviewState(out, newId)).map((i) => `${i.severity}:${i.code}`);

describe("field parsing", () => {
  it("parses plain numbers and Devanagari digits but not ambiguous text", () => {
    expect(parsePlainNumber("12")).toBe(12);
    expect(parsePlainNumber("१२")).toBe(12);
    expect(parsePlainNumber("₹ 45.50")).toBe(45.5);
    expect(parsePlainNumber("1/2")).toBeNull();
    expect(parsePlainNumber("10-12")).toBeNull();
    expect(parsePlainNumber("ten")).toBeNull();
  });

  it("normalises known unit abbreviations only", () => {
    expect(normaliseUnit("CS")).toBe("case");
    expect(normaliseUnit("pkt.")).toBe("packet");
    expect(normaliseUnit("tray")).toBeNull();
  });
});

describe("extraction → review state", () => {
  it("keeps each retailer's products in its own group", () => {
    const state = toReviewState(
      doc({
        retailer_groups: [
          { retailer_name: f("present", "Sharma Store"), delivery_date_or_instructions: f("missing"), rows: [row("Parle-G"), row("Maggi")] },
          { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt")] },
        ],
      }),
      newId,
    );
    const [sharma, gupta] = state.groups;
    expect(state.rows.filter((r) => r.groupId === sharma.id).map((r) => r.productName.value)).toEqual(["Parle-G", "Maggi"]);
    expect(state.rows.filter((r) => r.groupId === gupta.id).map((r) => r.productName.value)).toEqual(["Tata Salt"]);
  });

  it("marks a 'present' quantity that is not a plain number as unclear instead of guessing", () => {
    const state = toReviewState(
      doc({ retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X", "1/2")] }] }),
      newId,
    );
    expect(state.rows[0].quantity).toMatchObject({ status: "unclear", value: null, raw: "1/2" });
  });

  it("downgrades a 'present' field with an empty value to missing", () => {
    const state = toReviewState(
      doc({ retailer_groups: [{ retailer_name: f("present", "  "), delivery_date_or_instructions: f("missing"), rows: [row("X")] }] }),
      newId,
    );
    expect(state.groups[0].retailerName.status).toBe("missing");
  });

  it("rejects files that are not sales documents", () => {
    expect(() => toReviewState(doc({ is_sales_document: false }), newId)).toThrow(ExtractionRejectedError);
  });
});

describe("validation: incomplete documents", () => {
  it("blocks on missing quantity, missing unit and unclear product name", () => {
    const result = codes(
      doc({
        retailer_groups: [
          {
            retailer_name: f("present", "A"),
            delivery_date_or_instructions: f("missing"),
            rows: [
              { ...row("X"), quantity: f("missing") },
              { ...row("Y"), unit: f("missing") },
              { ...row("Z"), product_name: f("unclear", null, "Br?tan") },
            ],
          },
        ],
      }),
    );
    expect(result).toEqual(
      expect.arrayContaining(["blocking:QUANTITY_MISSING", "blocking:UNIT_MISSING", "blocking:PRODUCT_NAME_UNCLEAR"]),
    );
  });

  it("allows missing optional rate/discount but blocks unclear ones", () => {
    const ok = codes(doc({ retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X")] }] }));
    expect(ok).toEqual([]);
    const unclear = codes(
      doc({ retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [{ ...row("X"), selling_rate: f("unclear", null, "4?") }] }] }),
    );
    expect(unclear).toEqual(["blocking:VALUE_UNCLEAR"]);
  });

  it("reports an empty document", () => {
    expect(codes(doc())).toEqual(["blocking:NO_CONTENT"]);
  });

  it("warns on unknown units and duplicate rows without blocking", () => {
    const result = codes(
      doc({ retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X", "2", "tray"), row("Y"), row("y")] }] }),
    );
    expect(result).toEqual(["warning:UNIT_UNRECOGNISED", "warning:DUPLICATE_PRODUCT_ROW"]);
  });
});

describe("validation: ambiguous retailer association", () => {
  it("blocks while any product row is not linked to a retailer", () => {
    const result = codes(
      doc({
        retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X")] }],
        unassigned_rows: [row("Orphan")],
      }),
    );
    expect(result).toEqual(["blocking:UNASSIGNED_ROWS"]);
  });

  it("blocks on unclear retailer name and warns on repeated retailer names", () => {
    const result = codes(
      doc({
        retailer_groups: [
          { retailer_name: f("unclear", null, "Sh?rma"), delivery_date_or_instructions: f("missing"), rows: [row("X")] },
          { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Y")] },
          { retailer_name: f("present", "gupta kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Z")] },
        ],
      }),
    );
    expect(result).toEqual(["blocking:RETAILER_NAME_UNCLEAR", "warning:POSSIBLE_DUPLICATE_RETAILER"]);
  });

  it("resolves once the accountant assigns the row to a retailer", () => {
    let state = toReviewState(
      doc({
        retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X")] }],
        unassigned_rows: [row("Orphan")],
      }),
      newId,
    );
    const orphan = state.rows.find((r) => r.groupId === null)!;
    state = applyReviewOp(state, { op: "move_row", rowId: orphan.id, toGroupId: state.groups[0].id }, newId).state;
    expect(validateReview(state)).toEqual([]);
  });
});

describe("review operations", () => {
  const base = () =>
    toReviewState(doc({ retailer_groups: [{ retailer_name: f("present", "A"), delivery_date_or_instructions: f("missing"), rows: [row("X")] }] }), newId);

  it("marks manual edits and rejects non-numeric quantities", () => {
    const state = base();
    const edited = applyReviewOp(state, { op: "set_row_field", rowId: state.rows[0].id, field: "quantity", status: "present", value: "7" }, newId).state;
    expect(edited.rows[0].quantity).toMatchObject({ status: "present", value: 7, source: "manual" });
    expect(() =>
      applyReviewOp(state, { op: "set_row_field", rowId: state.rows[0].id, field: "quantity", status: "present", value: "seven" }, newId),
    ).toThrow(/plain number/);
  });

  it("never silently drops products when a retailer is removed", () => {
    const state = base();
    const next = applyReviewOp(state, { op: "delete_group", groupId: state.groups[0].id }, newId).state;
    expect(next.rows).toHaveLength(1);
    expect(next.rows[0].groupId).toBeNull();
  });
});

describe("a typed quantity (D-095)", () => {
  it("takes what the server takes, as a plain number", () => {
    expect(checkQuantityEntry("32")).toEqual({ ok: true, value: "32" });
    expect(checkQuantityEntry(" 1,200 ")).toEqual({ ok: true, value: "1200" });
    expect(checkQuantityEntry("2.5")).toEqual({ ok: true, value: "2.5" });
    expect(checkQuantityEntry("१२")).toEqual({ ok: true, value: "12" });
    expect(checkQuantityEntry(String(MAX_QUANTITY))).toEqual({ ok: true, value: String(MAX_QUANTITY) });
  });

  it.each([["", "empty"], ["  ", "empty"], ["abc", "invalid"], ["-5", "invalid"], ["1e3", "invalid"], ["12 box", "invalid"], ["0", "zero"], ["0.00", "zero"], [String(MAX_QUANTITY + 1), "too_large"]])("refuses %j", (text, reason) => {
    expect(checkQuantityEntry(text)).toEqual({ ok: false, reason });
  });
});
