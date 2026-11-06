import type { Proposal } from "@/domain/actions";
import type { ReviewState, RowFieldKey } from "@/domain/types";

/** A cell of the review table that row-change feedback can mark [Figma 592:32, D-055]. */
export type FeedbackCell = RowFieldKey | "delivery";
/** Marked cells by row id. */
export type FeedbackCells = Map<string, Set<FeedbackCell>>;

const ROW_FIELDS = new Set<string>(["productName", "quantity", "unit", "rate", "discountOrScheme"]);

/**
 * The cells a proposal changes, from its own preview (the server's resolved targets, never
 * re-derived from the command text): the line's item cell, plus the changed value's cell.
 * A retailer's delivery instructions are shown on that retailer's first line, so they mark
 * that line's item cell and its delivery cell. Retailer-name changes mark no line. On the Voice
 * Assistant `itemCell: false` leaves the item cell alone, so only the value itself is marked (D-093).
 */
export function feedbackCells(proposals: (Proposal | null | undefined)[], review: ReviewState | null, { itemCell = true }: { itemCell?: boolean } = {}): FeedbackCells {
  const cells: FeedbackCells = new Map();
  const mark = (rowId: string, ...keys: FeedbackCell[]) => {
    const set = cells.get(rowId) ?? new Set<FeedbackCell>();
    for (const k of keys) if (itemCell || keys.length === 1 || k !== "productName") set.add(k);
    cells.set(rowId, set);
  };
  for (const p of proposals) {
    if (!p) continue;
    for (const c of p.preview.changes) {
      if (c.target.kind === "row" && c.target.id) {
        const field = c.target.field;
        if (field && ROW_FIELDS.has(field)) mark(c.target.id, "productName", field as RowFieldKey);
        else mark(c.target.id, "productName"); // a moved, removed or added line
      } else if (c.target.kind === "group" && c.target.field === "deliveryOrInstructions" && review) {
        const first = review.rows.find((r) => r.groupId === c.target.id);
        if (first) mark(first.id, "productName", "delivery");
      }
    }
  }
  return cells;
}
