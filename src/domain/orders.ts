import type { DraftSource, FieldSnapshot, OrderDraft, OrderLine, ReviewState, RowFieldKey } from "./types";

export interface ProposedOrder {
  groupId: string;
  retailerName: string;
  rowCount: number;
}

/** What approving will do (D-016). Built from state, never from model prose. */
export interface ProposedAction {
  revision: number;
  canConfirm: boolean;
  orders: ProposedOrder[];
  blockingCount: number;
  warningCount: number;
  message: string;
}

export function buildProposedAction(
  state: ReviewState,
  revision: number,
  counts: { blocking: number; warning: number },
): ProposedAction {
  const orders: ProposedOrder[] = state.groups.map((g) => ({
    groupId: g.id,
    retailerName: g.retailerName.value ?? "(unnamed retailer)",
    rowCount: state.rows.filter((r) => r.groupId === g.id).length,
  }));
  const rowTotal = state.rows.length;
  const canConfirm = counts.blocking === 0;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  let message: string;
  if (canConfirm) {
    message =
      `I have extracted ${plural(orders.length, "retailer")} and ${plural(rowTotal, "product row")} from the uploaded document. ` +
      `I am ready to populate ${plural(orders.length, "order-entry form")}, one per retailer` +
      (counts.warning ? `. Please note ${plural(counts.warning, "warning")} shown in the review` : "") +
      ". Would you like me to proceed?";
  } else {
    message =
      `I have extracted ${plural(orders.length, "retailer")} and ${plural(rowTotal, "product row")}, but ` +
      `${plural(counts.blocking, "item")} need${counts.blocking === 1 ? "s" : ""} your input before I can populate the order-entry forms. ` +
      "Please resolve the highlighted fields.";
  }
  return { revision, canConfirm, orders, blockingCount: counts.blocking, warningCount: counts.warning, message };
}

/**
 * Builds one draft order per retailer group (multiple Kirana stores rule, §B.0.4).
 * Caller must have checked there are no blocking issues; this re-asserts the
 * invariants that protect data integrity.
 */
export function buildOrderDrafts(
  state: ReviewState,
  ctx: {
    batchId: string;
    revision: number;
    now: Date;
    newId: () => string;
    source: Omit<DraftSource, "batchId" | "batchRevision" | "approvedAt">;
  },
): OrderDraft[] {
  const source: DraftSource = { ...ctx.source, batchId: ctx.batchId, batchRevision: ctx.revision, approvedAt: ctx.now.toISOString() };
  if (state.rows.some((r) => r.groupId === null)) {
    throw new Error("Invariant violated: unassigned rows cannot be populated.");
  }
  const voucherDate = ctx.now.toISOString().slice(0, 10);

  return state.groups.map((group) => {
    const groupRows = state.rows.filter((r) => r.groupId === group.id);
    const lines: OrderLine[] = groupRows.map((row, i) => {
      if (row.productName.value === null || row.quantity.value === null || row.unit.value === null) {
        throw new Error("Invariant violated: required row values missing.");
      }
      return {
        sNo: i + 1,
        sourceRowId: row.id,
        iCode: null,
        itemName: row.productName.value,
        qnty: row.quantity.value,
        unit: row.unit.value,
        rate: row.rate.value,
        scPct: null,
        dscPct: null,
        slipDiscountText: row.discountOrScheme.value,
        provenance: {
          productName: row.productName.source,
          quantity: row.quantity.source,
          unit: row.unit.source,
          rate: row.rate.source,
          discountOrScheme: row.discountOrScheme.source,
        },
        corrections: originals(row),
      };
    });
    if (group.retailerName.value === null) throw new Error("Invariant violated: retailer name missing.");
    return {
      id: ctx.newId(),
      batchId: ctx.batchId,
      batchRevision: ctx.revision,
      retailerGroupId: group.id,
      createdAt: ctx.now.toISOString(),
      source,
      status: "draft",
      legacyStatus: "not_entered",
      header: {
        idCode: null,
        partyName: group.retailerName.value,
        voucherDate,
        billNo: null,
        narration: group.deliveryOrInstructions.value,
      },
      headerCorrections: {
        ...(group.retailerName.original ? { partyName: group.retailerName.original } : {}),
        ...(group.deliveryOrInstructions.original ? { narration: group.deliveryOrInstructions.original } : {}),
      },
      lines,
    };
  });
}

const ROW_KEYS: RowFieldKey[] = ["productName", "quantity", "unit", "rate", "discountOrScheme"];

function originals(row: ReviewState["rows"][number]): Partial<Record<RowFieldKey, FieldSnapshot>> {
  const out: Partial<Record<RowFieldKey, FieldSnapshot>> = {};
  for (const key of ROW_KEYS) {
    const original = row[key].original;
    if (original) out[key] = original;
  }
  return out;
}
