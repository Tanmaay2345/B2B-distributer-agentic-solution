import { z } from "zod";
import { emptyField, numberField, snapshot, textField, unitField, withOriginal } from "./fields";
import { PRESENCE_STATES, type EditLogEntry, type Field, type Presence, type ProductRow, type ReviewState } from "./types";

/**
 * Corrections the accountant (and, later, a voice/chat agent) can make during
 * review. Every change goes through this whitelist (D-006).
 */
export const ReviewOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set_group_field"),
    groupId: z.string(),
    field: z.enum(["retailerName", "deliveryOrInstructions"]),
    status: z.enum(PRESENCE_STATES),
    value: z.string().nullable(),
  }),
  z.object({
    op: z.literal("set_row_field"),
    rowId: z.string(),
    field: z.enum(["productName", "quantity", "unit", "rate", "discountOrScheme"]),
    status: z.enum(PRESENCE_STATES),
    value: z.string().nullable(),
  }),
  z.object({ op: z.literal("move_row"), rowId: z.string(), toGroupId: z.string().nullable() }),
  z.object({ op: z.literal("add_row"), groupId: z.string().nullable() }),
  z.object({ op: z.literal("delete_row"), rowId: z.string() }),
  z.object({ op: z.literal("add_group") }),
  z.object({ op: z.literal("delete_group"), groupId: z.string() }),
]);

export type ReviewOp = z.infer<typeof ReviewOpSchema>;

export class ReviewOpError extends Error {}

const FIELD_LABELS: Record<string, string> = {
  retailerName: "retailer name",
  deliveryOrInstructions: "delivery / instructions",
  productName: "product name",
  quantity: "quantity",
  unit: "unit",
  rate: "selling rate",
  discountOrScheme: "discount / scheme",
};

function describeValue(status: Presence, value: string | null): string {
  if (status === "present") return `"${value ?? ""}"`;
  return status.replace("_", " ");
}

/** Applies one correction. Pure: returns a new state plus a summary and structured change for the audit log. */
export function applyReviewOp(
  state: ReviewState,
  op: ReviewOp,
  newId: () => string,
): { state: ReviewState; summary: string; change?: EditLogEntry["change"] } {
  switch (op.op) {
    case "set_group_field": {
      const group = state.groups.find((g) => g.id === op.groupId);
      if (!group) throw new ReviewOpError("Retailer not found.");
      if (op.status === "present" && !op.value?.trim()) {
        throw new ReviewOpError("Enter a value, or mark the field as missing / not applicable.");
      }
      const previous = group[op.field];
      const next = withOriginal(previous, textField(op.status, op.value, op.status === "present" ? op.value : previous.raw, "manual"));
      return {
        state: { ...state, groups: state.groups.map((g) => (g.id === group.id ? { ...g, [op.field]: next } : g)) },
        summary: `Set ${FIELD_LABELS[op.field]} to ${describeValue(op.status, next.value)}`,
        change: { targetId: group.id, field: op.field, before: snapshot(previous), after: snapshot(next) },
      };
    }
    case "set_row_field": {
      const row = state.rows.find((r) => r.id === op.rowId);
      if (!row) throw new ReviewOpError("Product row not found.");
      if (op.status === "present" && !op.value?.trim()) {
        throw new ReviewOpError("Enter a value, or mark the field as missing / not applicable.");
      }
      const previous = row[op.field] as Field<string | number>;
      const keepRaw = op.status === "present" ? op.value : previous.raw;
      let next;
      if (op.field === "quantity" || op.field === "rate") {
        next = numberField(op.status, op.value, keepRaw, "manual");
        if (op.status === "present" && next.status !== "present") {
          throw new ReviewOpError(`Enter ${FIELD_LABELS[op.field]} as a plain number, e.g. 12 or 45.50.`);
        }
      } else if (op.field === "unit") {
        next = unitField(op.status, op.value, keepRaw, "manual");
      } else {
        next = textField(op.status, op.value, keepRaw, "manual");
      }
      const traced = withOriginal<string | number>(previous, next);
      return {
        state: { ...state, rows: state.rows.map((r) => (r.id === row.id ? { ...r, [op.field]: traced } : r)) },
        summary: `Set ${FIELD_LABELS[op.field]} to ${describeValue(op.status, next.value === null ? null : String(next.value))}`,
        change: { targetId: row.id, field: op.field, before: snapshot(previous), after: snapshot(traced) },
      };
    }
    case "move_row": {
      const row = state.rows.find((r) => r.id === op.rowId);
      if (!row) throw new ReviewOpError("Product row not found.");
      if (op.toGroupId !== null && !state.groups.some((g) => g.id === op.toGroupId)) {
        throw new ReviewOpError("Target retailer not found.");
      }
      const target = state.groups.find((g) => g.id === op.toGroupId);
      return {
        state: { ...state, rows: state.rows.map((r) => (r.id === row.id ? { ...r, groupId: op.toGroupId } : r)) },
        summary: `Moved ${row.productName.value ? `"${row.productName.value}"` : "row"} to ${target?.retailerName.value ? `"${target.retailerName.value}"` : op.toGroupId === null ? "unassigned" : "another retailer"}`,
      };
    }
    case "add_row": {
      if (op.groupId !== null && !state.groups.some((g) => g.id === op.groupId)) {
        throw new ReviewOpError("Retailer not found.");
      }
      const row: ProductRow = {
        id: newId(),
        groupId: op.groupId,
        productName: emptyField(),
        quantity: emptyField(),
        unit: emptyField(),
        rate: emptyField(),
        discountOrScheme: emptyField(),
      };
      return { state: { ...state, rows: [...state.rows, row] }, summary: "Added an empty product row" };
    }
    case "delete_row": {
      const row = state.rows.find((r) => r.id === op.rowId);
      if (!row) throw new ReviewOpError("Product row not found.");
      return {
        state: { ...state, rows: state.rows.filter((r) => r.id !== row.id) },
        summary: `Deleted ${row.productName.value ? `"${row.productName.value}"` : "a row"}`,
      };
    }
    case "add_group": {
      const group = { id: newId(), retailerName: emptyField<string>(), deliveryOrInstructions: emptyField<string>("not_applicable") };
      return { state: { ...state, groups: [...state.groups, group] }, summary: "Added a retailer" };
    }
    case "delete_group": {
      const group = state.groups.find((g) => g.id === op.groupId);
      if (!group) throw new ReviewOpError("Retailer not found.");
      // Never silently drop products: they become unassigned and must be re-assigned or deleted.
      return {
        state: {
          ...state,
          groups: state.groups.filter((g) => g.id !== group.id),
          rows: state.rows.map((r) => (r.groupId === group.id ? { ...r, groupId: null } : r)),
        },
        summary: `Removed retailer ${group.retailerName.value ? `"${group.retailerName.value}"` : ""}; its rows are now unassigned`.trim(),
      };
    }
  }
}
