// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyReviewOp, ReviewOpError } from "@/domain/review";
import type { Field, Presence, ReviewState } from "@/domain/types";
import { FieldCell, ReviewEditor, type RowFeedback } from "./review";

afterEach(cleanup);

const qty = (over: Partial<Field<number>>): Field<number> => ({ status: "present", value: 10, raw: "10", source: "extracted", ...over });

/**
 * Renders a quantity cell wired to the real review rules, so each test checks
 * what would actually be stored (P-009 regression).
 */
function setup(field: Field<number>) {
  const state: ReviewState = {
    groups: [{ id: "g1", retailerName: { status: "present", value: "A", raw: "A", source: "extracted" }, deliveryOrInstructions: { status: "missing", value: null, raw: null, source: "extracted" } }],
    rows: [{
      id: "r1", groupId: "g1",
      productName: { status: "present", value: "Parle-G", raw: "Parle-G", source: "extracted" },
      quantity: field,
      unit: { status: "present", value: "case", raw: "cs", source: "extracted" },
      rate: { status: "missing", value: null, raw: null, source: "extracted" },
      discountOrScheme: { status: "missing", value: null, raw: null, source: "extracted" },
    }],
    documentNotes: [],
  };
  const saved: Field<number>[] = [];
  const onSave = vi.fn(async (status: Presence, value: string | null) => {
    try {
      const next = applyReviewOp(state, { op: "set_row_field", rowId: "r1", field: "quantity", status, value }, () => "x");
      saved.push(next.state.rows[0].quantity);
    } catch (e) {
      // The page shows domain validation errors inline; surface them the same way.
      if (e instanceof ReviewOpError) throw new Error(e.message);
      throw e;
    }
  });
  render(<FieldCell id="q" label="Qty" field={field} required issues={[]} disabled={false} onSave={onSave} />);
  return { onSave, saved, user: userEvent.setup() };
}

describe("quantity editing (P-009 regression)", () => {
  it("replaces 10 with 5 — the existing value is selected, typing does not append", async () => {
    const { user, onSave, saved } = setup(qty({}));
    await user.click(screen.getByRole("button", { name: /Edit Qty: 10/ }));
    const input = screen.getByRole("textbox", { name: "Qty" }) as HTMLInputElement;
    expect(input).toHaveProperty("value", "10");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]); // whole value selected
    await user.keyboard("5{Enter}");
    expect(onSave).toHaveBeenCalledWith("present", "5");
    expect(saved[0]).toMatchObject({ status: "present", value: 5, source: "manual", original: { value: "10" } });
  });

  it("types a multi-digit value over an unclear reading without concatenating (the old 110 bug)", async () => {
    const { user, onSave, saved } = setup(qty({ status: "unclear", value: null, raw: "1?" }));
    await user.click(screen.getByRole("button", { name: /Edit Qty, currently unclear/ }));
    const input = screen.getByRole("textbox", { name: "Qty" });
    expect(input).toHaveProperty("value", ""); // partial reading not pre-filled
    expect(input.getAttribute("placeholder")).toBe("AI read: 1?");
    await user.keyboard("10{Enter}");
    expect(onSave).toHaveBeenCalledWith("present", "10");
    expect(saved[0].value).toBe(10);
  });

  it("edits a quantity several times; each edit replaces the previous value", async () => {
    let field = qty({});
    for (const typed of ["12", "7", "120"]) {
      const { user, saved } = setup(field);
      await user.click(screen.getByRole("button", { name: /Edit Qty:/ }));
      await user.keyboard(`${typed}{Enter}`);
      expect(saved[0].value).toBe(Number(typed));
      field = saved[0];
      cleanup();
    }
    expect(field.original).toMatchObject({ value: "10" }); // first AI reading kept through all edits
  });

  it("clearing the box does not save an empty or zero quantity; marking it missing is explicit", async () => {
    const { user, onSave, saved } = setup(qty({}));
    await user.click(screen.getByRole("button", { name: /Edit Qty: 10/ }));
    await user.keyboard("{Backspace}{Enter}");
    expect(onSave).toHaveBeenLastCalledWith("present", "");
    expect(saved).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toMatch(/Enter a value, or mark the field as missing/);
    expect(screen.getByRole("textbox", { name: "Qty" })).toBeTruthy(); // editor stays open, nothing lost

    await user.selectOptions(screen.getByRole("combobox", { name: "Qty status" }), "missing");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenLastCalledWith("missing", null);
    expect(saved[0]).toMatchObject({ status: "missing", value: null });
  });

  it("rejects digits separated by a space instead of joining them", async () => {
    const { user, saved } = setup(qty({}));
    await user.click(screen.getByRole("button", { name: /Edit Qty: 10/ }));
    await user.keyboard("1 0{Enter}");
    expect(saved).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toMatch(/plain number/);
  });

  it("opens a missing quantity ready for typing, and Escape cancels without saving", async () => {
    const { user, onSave, saved } = setup(qty({ status: "missing", value: null, raw: null }));
    await user.click(screen.getByRole("button", { name: /Edit Qty, currently missing/ }));
    await user.keyboard("8{Escape}");
    expect(onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Edit Qty, currently missing/ }));
    await user.keyboard("8{Enter}");
    expect(saved[0].value).toBe(8);
  });
});

describe("line actions in the item table (one control per row, Figma 35px rows)", () => {
  const f = (v: string) => ({ status: "present" as const, value: v, raw: v, source: "extracted" as const });
  const state: ReviewState = {
    groups: [
      { id: "g1", retailerName: f("Sharma Store"), deliveryOrInstructions: { status: "missing", value: null, raw: null, source: "extracted" } },
      { id: "g2", retailerName: f("Gupta Kirana"), deliveryOrInstructions: { status: "missing", value: null, raw: null, source: "extracted" } },
    ],
    rows: [{ id: "r1", groupId: "g1", productName: f("Maggi"), quantity: { ...f("6"), value: 6 } as never, unit: f("box"), rate: { status: "missing", value: null, raw: null, source: "extracted" }, discountOrScheme: { status: "missing", value: null, raw: null, source: "extracted" } }],
    documentNotes: [],
  };

  it("offers moving to the other retailers or Unassigned and deleting, and runs the same edits as before", async () => {
    const run = vi.fn(async () => {});
    render(<ReviewEditor review={state} issues={[]} disabled={false} run={run} />);
    const select = screen.getByRole("combobox", { name: "Retailer 1, row 1, line actions" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Line…", "Gupta Kirana", "Unassigned", "Delete line"]);
    const user = userEvent.setup();
    await user.selectOptions(select, "Gupta Kirana");
    expect(run).toHaveBeenLastCalledWith({ op: "move_row", rowId: "r1", toGroupId: "g2" });
    await user.selectOptions(select, "Unassigned");
    expect(run).toHaveBeenLastCalledWith({ op: "move_row", rowId: "r1", toGroupId: null });
    await user.selectOptions(select, "Delete line");
    expect(run).toHaveBeenLastCalledWith({ op: "delete_row", rowId: "r1" });
    expect(select.value).toBe(""); // the control returns to "Line…"; nothing is applied without the server's confirmation flow
  });

  it("marks only the targeted cells: outline while a proposal waits, sweep once saved [Figma 592:32, D-055]", () => {
    const two: ReviewState = { ...state, rows: [...state.rows, { ...state.rows[0], id: "r2" }] };
    const cellsOf = (n: number) => [...screen.getByRole("combobox", { name: `Retailer 1, row ${n}, line actions` }).closest("tr")!.querySelectorAll("td")].map((td) => td.className.replace("divided", "").replace("left", "").trim());
    const cells = (entries: [string, string[]][]) => new Map(entries.map(([id, keys]) => [id, new Set(keys)])) as RowFeedback["pending"];
    const { rerender } = render(
      <ReviewEditor review={two} issues={[]} disabled={false} run={vi.fn()} feedback={{ pending: cells([["r2", ["productName", "quantity"]]]), applied: new Map(), appliedKey: 0 }} />,
    );
    expect(cellsOf(1).filter((c) => c.startsWith("fb"))).toEqual([]);
    // item, quantity, units, rate, discount, delivery, actions
    expect(cellsOf(2)).toEqual(["fb-pending", "fb-pending", "", "", "", "", "row-actions"]);
    rerender(<ReviewEditor review={two} issues={[]} disabled={false} run={vi.fn()} feedback={{ pending: new Map(), applied: cells([["r2", ["productName", "quantity"]]]), appliedKey: 3 }} />);
    expect(cellsOf(2)).toEqual(["fb-applied", "fb-applied", "", "", "", "", "row-actions"]);
    expect(cellsOf(1).filter((c) => c.startsWith("fb"))).toEqual([]);
    // A new waiting proposal on the same line shows its outline, not the earlier sweep.
    rerender(<ReviewEditor review={two} issues={[]} disabled={false} run={vi.fn()} feedback={{ pending: cells([["r2", ["productName", "rate"]]]), applied: cells([["r2", ["productName", "quantity"]]]), appliedKey: 3 }} />);
    expect(cellsOf(2)).toEqual(["fb-pending", "fb-applied", "", "fb-pending", "", "", "row-actions"]);
    rerender(<ReviewEditor review={two} issues={[]} disabled={false} run={vi.fn()} />);
    expect(cellsOf(2).filter((c) => c.startsWith("fb"))).toEqual([]);
  });

  it("a refused line or retailer action does not escape as an unhandled rejection (the page shows the error)", async () => {
    // Each call returns a "promise" that records whether anyone handles its failure.
    let handled = 0;
    const run = vi.fn(() => ({ then: (_ok: unknown, fail?: unknown) => ((fail && handled++), Promise.resolve()), catch: () => (handled++, Promise.resolve()) }) as unknown as Promise<void>);
    render(<ReviewEditor review={state} issues={[]} disabled={false} run={run} />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole("combobox", { name: "Retailer 1, row 1, line actions" }), "Delete line");
    await user.click(screen.getAllByRole("button", { name: "Remove retailer" })[0]);
    await user.click(screen.getAllByRole("button", { name: "+ Add product row" })[0]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(handled).toBe(3);
  });

  it("is disabled while the page is busy", () => {
    render(<ReviewEditor review={state} issues={[]} disabled run={vi.fn()} />);
    expect((screen.getByRole("combobox", { name: "Retailer 1, row 1, line actions" }) as HTMLSelectElement).disabled).toBe(true);
  });
});
