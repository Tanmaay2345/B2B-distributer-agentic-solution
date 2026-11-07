import { z } from "zod";
import { emptyField, numberField, parsePlainNumber, snapshot, textField, unitField, withOriginal } from "./fields";
import { PRESENCE_STATES, type EditLogEntry, type Field, type FieldSnapshot, type GroupFieldKey, type Presence, type ProductRow, type ReviewState, type RowFieldKey } from "./types";

/** Hard limits for every change path (manual, voice, actions, restore) — P-016. */
export const MAX_QUANTITY = 100_000;
export const MAX_RATE = 10_000_000;

/**
 * A quantity typed by the employee, checked before it is sent (D-095). The server applies the same limits again when the
 * change is validated, so this only spares a request and says what is wrong; it allows nothing the server would refuse.
 */
export type QuantityEntry = { ok: true; value: string } | { ok: false; reason: "empty" | "invalid" | "zero" | "too_large" };
export function checkQuantityEntry(text: string): QuantityEntry {
  if (text.trim() === "") return { ok: false, reason: "empty" };
  const n = parsePlainNumber(text);
  if (n === null || !Number.isFinite(n)) return { ok: false, reason: "invalid" };
  if (n <= 0) return { ok: false, reason: "zero" };
  if (n > MAX_QUANTITY) return { ok: false, reason: "too_large" };
  return { ok: true, value: String(n) };
}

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
  z.object({
    op: z.literal("add_row"),
    groupId: z.string().nullable(),
    /** Optional initial values (used by "add line" actions); otherwise the row starts empty. */
    values: z.object({ productName: z.string().min(1), quantity: z.string().min(1), unit: z.string().min(1) }).strict().optional(),
  }),
  z.object({ op: z.literal("delete_row"), rowId: z.string() }),
  z.object({ op: z.literal("add_group") }),
  z.object({ op: z.literal("delete_group"), groupId: z.string() }),
]);

export type ReviewOp = z.infer<typeof ReviewOpSchema>;

/** Ops that remove or move order data: never applied directly, only through a confirmed proposal (OPEN-Q35, decided 2026-10-19). */
export const DESTRUCTIVE_OPS = new Set<ReviewOp["op"]>(["delete_row", "move_row", "delete_group"]);

/**
 * INTERNAL op used only by rollback: restores a field to an exact earlier snapshot
 * (status, value and raw reading). Deliberately not part of ReviewOpSchema, so the
 * public API cannot set arbitrary raw text or statuses (P-019).
 */
export type RestoreOp =
  | { op: "restore_field"; target: "row"; id: string; field: RowFieldKey; snapshot: FieldSnapshot }
  | { op: "restore_field"; target: "group"; id: string; field: GroupFieldKey; snapshot: FieldSnapshot }
  /** Undo of a deleted line (D-077): puts the exact line back (same id, fields and provenance) at its place. */
  | { op: "restore_row"; row: ProductRow; index: number };

/** INTERNAL (D-083): a person answered that the name as read is a store of its own. Not in ReviewOpSchema. */
export type ConfirmRetailerOp = { op: "confirm_retailer"; groupId: string };

export type AnyOp = ReviewOp | RestoreOp | ConfirmRetailerOp;

/** Non-field changes (add/move/remove) described for the audit trail (P-020). */
export interface StructuralChange {
  kind: "row" | "group";
  id: string;
  before: unknown;
  after: unknown;
}

export class ReviewOpError extends Error {}

/** Rejects quantities/rates outside the allowed range. */
function checkBounds(field: RowFieldKey, f: Field<string | number>) {
  if (field !== "quantity" && field !== "rate") return;
  if (f.status !== "present" || typeof f.value !== "number") return;
  const label = field === "quantity" ? "Quantity" : "Selling rate";
  if (f.value <= 0) throw new ReviewOpError(`${label} must be greater than zero.`);
  if (field === "quantity" && f.value > MAX_QUANTITY) throw new ReviewOpError(`Quantity ${f.value} is above the allowed maximum of ${MAX_QUANTITY}.`);
  if (field === "rate" && f.value > MAX_RATE) throw new ReviewOpError(`Selling rate ${f.value} is above the allowed maximum.`);
}

const rowSummary = (r: ProductRow) => ({
  product: r.productName.value ?? r.productName.raw,
  quantity: r.quantity.value,
  unit: r.unit.value,
  groupId: r.groupId,
});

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

const withPlacementAnswered = (state: ReviewState, groupId: string): ReviewState =>
  state.understanding
    ? { ...state, understanding: { ...state.understanding, placements: state.understanding.placements.map((p) => (p.groupId === groupId ? { ...p, answered: true } : p)) } }
    : state;

/**
 * Keeps what was understood true after a change (D-083): naming a retailer answers its question, undoing that opens
 * the question again, and a line a person changed or moved no longer carries its comparison with earlier records.
 */
export function settleUnderstanding(state: ReviewState, op: AnyOp): ReviewState {
  const u = state.understanding;
  if (!u) return state;
  const forget = (rowIds: string[]): ReviewState => ({
    ...state,
    understanding: { ...u, comparisons: Object.fromEntries(Object.entries(u.comparisons).filter(([id]) => !rowIds.includes(id))) },
  });
  switch (op.op) {
    case "set_group_field": {
      if (op.field !== "retailerName" || op.status !== "present") return state;
      const settled = forget(state.rows.filter((r) => r.groupId === op.groupId).map((r) => r.id));
      return withPlacementAnswered(settled, op.groupId);
    }
    case "restore_field":
      if (op.target !== "group" || op.field !== "retailerName") return state;
      return { ...state, understanding: { ...u, placements: u.placements.map((p) => (p.groupId === op.id && p.decision === "needs_choice" ? { ...p, answered: false } : p)) } };
    case "set_row_field":
      return op.field === "discountOrScheme" ? state : forget([op.rowId]);
    case "move_row":
    case "delete_row":
      return forget([op.rowId]);
    default:
      return state;
  }
}

/** Applies one correction. Pure: returns a new state plus a summary and structured change for the audit log. */
export function applyReviewOp(
  state: ReviewState,
  op: AnyOp,
  newId: () => string,
): { state: ReviewState; summary: string; change?: EditLogEntry["change"]; structural?: StructuralChange } {
  switch (op.op) {
    case "confirm_retailer": {
      const group = state.groups.find((g) => g.id === op.groupId);
      if (!group) throw new ReviewOpError("Retailer not found.");
      const after = { retailer: group.retailerName.value, confirmedAsNewStore: true };
      return {
        state: withPlacementAnswered(state, group.id),
        summary: `Confirmed "${group.retailerName.value ?? ""}" as a store of its own`,
        structural: { kind: "group", id: group.id, before: { retailer: group.retailerName.value }, after },
      };
    }
    case "restore_field": {
      const holder = op.target === "row" ? state.rows.find((r) => r.id === op.id) : state.groups.find((g) => g.id === op.id);
      if (!holder) throw new ReviewOpError(op.target === "row" ? "Product row not found." : "Retailer not found.");
      const previous = (holder as unknown as Record<string, Field<string | number>>)[op.field];
      const snap = op.snapshot;
      let value: string | number | null = null;
      if (snap.status === "present") {
        if (snap.value === null) throw new ReviewOpError("Cannot restore an empty value.");
        value = op.field === "quantity" || op.field === "rate" ? Number(snap.value) : snap.value;
        if (typeof value === "number" && !Number.isFinite(value)) throw new ReviewOpError("Cannot restore an invalid number.");
      }
      // Restoring the very first AI reading puts the field back to its extracted state.
      const isOriginal = Boolean(previous.original) && JSON.stringify(previous.original) === JSON.stringify(snap);
      const restored: Field<string | number> = isOriginal
        ? { status: snap.status, value, raw: snap.raw, source: "extracted" }
        : { status: snap.status, value, raw: snap.raw, source: "manual", original: previous.original ?? (previous.source === "extracted" ? snapshot(previous) : null) };
      if (op.target === "row") checkBounds(op.field, restored);
      const next =
        op.target === "row"
          ? { ...state, rows: state.rows.map((r) => (r.id === op.id ? { ...r, [op.field]: restored } : r)) }
          : { ...state, groups: state.groups.map((g) => (g.id === op.id ? { ...g, [op.field]: restored } : g)) };
      return {
        state: next,
        summary: `Restored ${FIELD_LABELS[op.field]} to ${describeValue(snap.status, snap.value)}${snap.status === "unclear" && snap.raw ? ` (read as "${snap.raw}")` : ""}`,
        change: { targetId: op.id, field: op.field, before: snapshot(previous), after: snapshot(restored) },
      };
    }
    case "restore_row": {
      if (state.rows.some((r) => r.id === op.row.id)) throw new ReviewOpError("This line is already on the document.");
      if (op.row.groupId !== null && !state.groups.some((g) => g.id === op.row.groupId)) throw new ReviewOpError("The retailer of this line is no longer on the document.");
      const rows = [...state.rows];
      rows.splice(Math.max(0, Math.min(op.index, rows.length)), 0, op.row);
      return {
        state: { ...state, rows },
        summary: `Restored the deleted line ${op.row.productName.value ? `"${op.row.productName.value}"` : "(unnamed)"}`,
        structural: { kind: "row", id: op.row.id, before: null, after: rowSummary(op.row) },
      };
    }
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
      checkBounds(op.field, next);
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
      const from = state.groups.find((g) => g.id === row.groupId);
      return {
        state: { ...state, rows: state.rows.map((r) => (r.id === row.id ? { ...r, groupId: op.toGroupId } : r)) },
        summary: `Moved ${row.productName.value ? `"${row.productName.value}"` : "row"} to ${target?.retailerName.value ? `"${target.retailerName.value}"` : op.toGroupId === null ? "unassigned" : "another retailer"}`,
        structural: {
          kind: "row",
          id: row.id,
          before: { groupId: row.groupId, retailer: from?.retailerName.value ?? null },
          after: { groupId: op.toGroupId, retailer: target?.retailerName.value ?? null },
        },
      };
    }
    case "add_row": {
      if (op.groupId !== null && !state.groups.some((g) => g.id === op.groupId)) {
        throw new ReviewOpError("Retailer not found.");
      }
      const v = op.values;
      const quantity = v ? numberField("present", v.quantity, v.quantity, "manual") : emptyField<number>();
      if (v && quantity.status !== "present") throw new ReviewOpError("Enter quantity as a plain number, e.g. 12.");
      checkBounds("quantity", quantity);
      const row: ProductRow = {
        id: newId(),
        groupId: op.groupId,
        productName: v ? textField("present", v.productName, v.productName, "manual") : emptyField(),
        quantity,
        unit: v ? unitField("present", v.unit, v.unit, "manual") : emptyField(),
        rate: emptyField(),
        discountOrScheme: emptyField(),
      };
      return {
        state: { ...state, rows: [...state.rows, row] },
        summary: v ? `Added "${row.productName.value}" × ${row.quantity.value} ${row.unit.value}` : "Added an empty product row",
        structural: { kind: "row", id: row.id, before: null, after: rowSummary(row) },
      };
    }
    case "delete_row": {
      const row = state.rows.find((r) => r.id === op.rowId);
      if (!row) throw new ReviewOpError("Product row not found.");
      return {
        state: { ...state, rows: state.rows.filter((r) => r.id !== row.id) },
        summary: `Deleted ${row.productName.value ? `"${row.productName.value}"` : "a row"}`,
        // The whole line is kept so an undo can put it back exactly (D-077).
        structural: { kind: "row", id: row.id, before: { ...rowSummary(row), row, index: state.rows.indexOf(row) }, after: null },
      };
    }
    case "add_group": {
      const group = { id: newId(), retailerName: emptyField<string>(), deliveryOrInstructions: emptyField<string>("not_applicable") };
      return { state: { ...state, groups: [...state.groups, group] }, summary: "Added a retailer", structural: { kind: "group", id: group.id, before: null, after: { retailer: null } } };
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
        structural: {
          kind: "group",
          id: group.id,
          before: { retailer: group.retailerName.value, rowIds: state.rows.filter((r) => r.groupId === group.id).map((r) => r.id) },
          after: null,
        },
      };
    }
  }
}

/**
 * The question shown before a change is applied, worded as a request ("Delete …?"),
 * never as if it had already happened, plus the label for the confirming button.
 * Used by every confirmation (manual destructive edits, voice/text commands, reverts).
 */
export function describeConfirmation(state: ReviewState, op: AnyOp): { question: string; confirmLabel: string } {
  const rowName = (id: string) => {
    const r = state.rows.find((x) => x.id === id);
    return r ? `"${r.productName.value ?? r.productName.raw ?? "unnamed product"}"` : "this line";
  };
  const groupName = (id: string | null) => {
    if (id === null) return "Unassigned";
    const g = state.groups.find((x) => x.id === id);
    return g ? (g.retailerName.value ?? g.retailerName.raw ?? "an unnamed retailer") : "another retailer";
  };
  const rowGroup = (id: string) => state.rows.find((r) => r.id === id)?.groupId ?? null;
  const show = (status: Presence, value: string | null) => (status === "present" ? `"${value ?? ""}"` : status.replace("_", " "));
  const current = (f: Field<string | number> | undefined) => (f ? show(f.status, f.value === null ? (f.raw ? `${f.raw}` : null) : String(f.value)) : "empty");

  switch (op.op) {
    case "confirm_retailer":
      return { question: `Keep ${groupName(op.groupId)} as a store of its own?`, confirmLabel: "Confirm" };
    case "restore_row":
      return { question: `Put back the deleted line "${op.row.productName.value ?? "unnamed product"}" for ${groupName(op.row.groupId)}?`, confirmLabel: "Restore line" };
    case "delete_row":
      return { question: `Delete the line ${rowName(op.rowId)} for ${groupName(rowGroup(op.rowId))}? It will be removed from this order.`, confirmLabel: "Delete line" };
    case "move_row":
      return { question: `Move the line ${rowName(op.rowId)} from ${groupName(rowGroup(op.rowId))} to ${groupName(op.toGroupId)}?`, confirmLabel: "Move line" };
    case "delete_group": {
      const n = state.rows.filter((r) => r.groupId === op.groupId).length;
      return {
        question: `Remove the retailer ${groupName(op.groupId)}?${n ? ` Its ${n} line${n === 1 ? "" : "s"} will become unassigned and must be assigned to a retailer before approval.` : ""}`,
        confirmLabel: "Remove retailer",
      };
    }
    case "set_row_field": {
      const row = state.rows.find((r) => r.id === op.rowId);
      // Names the exact line, its retailer, the current value and the new value.
      return {
        question: `Change the ${FIELD_LABELS[op.field]} of ${rowName(op.rowId)} for ${groupName(rowGroup(op.rowId))} from ${current(row?.[op.field] as Field<string | number> | undefined)} to ${show(op.status, op.value)}?`,
        confirmLabel: "Apply change",
      };
    }
    case "set_group_field": {
      const g = state.groups.find((x) => x.id === op.groupId);
      return { question: `Change the ${FIELD_LABELS[op.field]} of ${groupName(op.groupId)} from ${current(g?.[op.field])} to ${show(op.status, op.value)}?`, confirmLabel: "Apply change" };
    }
    case "add_row":
      return {
        question: op.values ? `Add the line "${op.values.productName}" × ${op.values.quantity} ${op.values.unit} for ${groupName(op.groupId)}?` : `Add an empty line for ${groupName(op.groupId)}?`,
        confirmLabel: "Add line",
      };
    case "add_group":
      return { question: "Add a new retailer?", confirmLabel: "Add retailer" };
    case "restore_field": {
      const holder = op.target === "row" ? state.rows.find((r) => r.id === op.id) : state.groups.find((g) => g.id === op.id);
      const name = op.target === "row" ? rowName(op.id) : groupName(op.id);
      const f = (holder as unknown as Record<string, Field<string | number>> | undefined)?.[op.field];
      const to = op.snapshot.status === "unclear" && op.snapshot.raw ? `unclear (read as "${op.snapshot.raw}")` : show(op.snapshot.status, op.snapshot.value);
      return { question: `Undo the change to the ${FIELD_LABELS[op.field]} of ${name}: restore ${to} (currently ${current(f)})?`, confirmLabel: "Restore value" };
    }
  }
}
