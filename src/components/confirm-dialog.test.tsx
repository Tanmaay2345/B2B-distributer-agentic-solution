// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyReviewOp, describeConfirmation } from "@/domain/review";
import type { ReviewState } from "@/domain/types";
import { ConfirmDialog } from "./confirm-dialog";

afterEach(cleanup);

function setup(busy = false) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <>
      <button>Delete</button>
      <ConfirmDialog question='Delete the line "Parle-G 70g" for Gupta Kirana?' details={["This change removes or moves order data."]} confirmLabel="Delete line" busy={busy} onConfirm={onConfirm} onCancel={onCancel} />
    </>,
  );
  return { onConfirm, onCancel, user: userEvent.setup() };
}

describe("in-page confirmation dialog", () => {
  it("is an accessible alert dialog that names the exact change", () => {
    setup();
    const dialog = screen.getByRole("alertdialog", { name: "Confirm change" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain('Delete the line "Parle-G 70g" for Gupta Kirana?');
    expect(screen.getByRole("button", { name: "Delete line" })).toBeTruthy();
  });

  it("starts on the safe choice: Enter right away cancels, it does not delete", async () => {
    const { user, onConfirm, onCancel } = setup();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Enter}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("cancels with Escape", async () => {
    const { user, onConfirm, onCancel } = setup();
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms only through the explicit action button", async () => {
    const { user, onConfirm, onCancel } = setup();
    await user.click(screen.getByRole("button", { name: "Delete line" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus inside the dialog", async () => {
    const { user } = setup();
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete line" }));
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });

  it("blocks double submission while the decision is being saved", async () => {
    const { user, onConfirm, onCancel } = setup(true);
    expect(screen.getByRole("button", { name: "Working…" }).hasAttribute("disabled")).toBe(true);
    await user.keyboard("{Escape}");
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("confirmation wording", () => {
  const field = (value: string | number | null, status: "present" | "unclear" = "present", raw: string | null = value === null ? null : String(value)) =>
    ({ status, value, raw, source: "extracted" as const });
  const state: ReviewState = {
    groups: [
      { id: "g1", retailerName: field("Gupta Kirana") as never, deliveryOrInstructions: field(null, "present") as never },
      { id: "g2", retailerName: field("Raju Store") as never, deliveryOrInstructions: field(null, "present") as never },
    ],
    rows: [
      { id: "r1", groupId: "g1", productName: field("Parle-G 70g") as never, quantity: field(2) as never, unit: field("case") as never, rate: field(null) as never, discountOrScheme: field(null) as never },
      { id: "r2", groupId: "g2", productName: field("Lux Soap") as never, quantity: field(4) as never, unit: field("box") as never, rate: field(null) as never, discountOrScheme: field(null) as never },
    ],
    documentNotes: [],
  };

  it.each([
    [{ op: "delete_row", rowId: "r1" }, 'Delete the line "Parle-G 70g" for Gupta Kirana? It will be removed from this order.', "Delete line"],
    [{ op: "move_row", rowId: "r2", toGroupId: "g1" }, 'Move the line "Lux Soap" from Raju Store to Gupta Kirana?', "Move line"],
    [{ op: "move_row", rowId: "r2", toGroupId: null }, 'Move the line "Lux Soap" from Raju Store to Unassigned?', "Move line"],
    [{ op: "delete_group", groupId: "g2" }, "Remove the retailer Raju Store? Its 1 line will become unassigned and must be assigned to a retailer before approval.", "Remove retailer"],
    [{ op: "set_row_field", rowId: "r1", field: "quantity", status: "present", value: "5" }, 'Change the quantity of "Parle-G 70g" for Gupta Kirana from "2" to "5"?', "Apply change"],
  ] as const)("describes %j as a question, not as done", (op, question, label) => {
    const c = describeConfirmation(state, op as never);
    expect(c).toEqual({ question, confirmLabel: label });
    expect(c.question).not.toMatch(/^(Deleted|Moved|Removed|Set|Added|Restored)\b/);
    expect(applyReviewOp(state, op as never, () => "n").state).not.toBe(state); // the op itself is valid
  });

  it("describes a revert of an unclear value with its original reading", () => {
    const c = describeConfirmation(state, { op: "restore_field", target: "row", id: "r1", field: "quantity", snapshot: { status: "unclear", value: null, raw: "1?" } });
    expect(c.question).toBe('Undo the change to the quantity of "Parle-G 70g": restore unclear (read as "1?") (currently "2")?');
    expect(c.confirmLabel).toBe("Restore value");
  });
});

describe("the backdrop covers the whole window (2026-11-28)", () => {
  it("is rendered at the top of <body>, not inside the page's content container (which caps its width)", () => {
    render(
      <main className="main">
        <section>
          <ConfirmDialog question="Cancel this upload?" confirmLabel="Cancel upload" cancelLabel="Keep upload" busy={false} onConfirm={() => {}} onCancel={() => {}} />
        </section>
      </main>,
    );
    const backdrop = document.querySelector(".dialog-backdrop")!;
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.closest(".main")).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep upload" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel upload" })).toBeTruthy();
  });

  it("closing it removes it from <body>; its buttons still work", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const { unmount } = render(<ConfirmDialog question="Cancel this upload?" confirmLabel="Cancel upload" cancelLabel="Keep upload" busy={false} onConfirm={onConfirm} onCancel={onCancel} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Keep upload" }));
    await user.click(screen.getByRole("button", { name: "Cancel upload" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    unmount();
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
  });
});
