import { buildOrderDrafts, buildProposedAction, type ProposedAction } from "./orders";
import { applyReviewOp, type ReviewOp } from "./review";
import type { Batch, BatchStatus, ExtractionMeta, Issue, OrderDraft, ReviewState, StoredDocument } from "./types";
import { hasBlocking, validateReview } from "./validation";

export type BatchErrorCode =
  | "INVALID_STATE"
  | "STALE_REVISION"
  | "BLOCKING_ISSUES"
  | "ALREADY_POPULATED";

/** A rule violation the API reports to the user (never a crash). */
export class BatchError extends Error {
  constructor(public code: BatchErrorCode, message: string) {
    super(message);
  }
}

function requireStatus(batch: Batch, allowed: BatchStatus[], action: string) {
  if (!allowed.includes(batch.status)) {
    throw new BatchError("INVALID_STATE", `Cannot ${action} while the batch is "${batch.status}".`);
  }
}

export function newBatch(id: string, document: StoredDocument, now: Date): Batch {
  const at = now.toISOString();
  return {
    id,
    createdAt: at,
    updatedAt: at,
    status: "uploaded",
    document,
    extraction: null,
    review: null,
    revision: 0,
    edits: [],
    population: null,
  };
}

export function startExtraction(batch: Batch, now: Date): Batch {
  requireStatus(batch, ["uploaded", "extraction_failed"], "start extraction");
  return { ...batch, status: "extracting", extraction: null, updatedAt: now.toISOString() };
}

export function completeExtraction(batch: Batch, review: ReviewState, meta: Omit<ExtractionMeta, "completedAt" | "error">, now: Date): Batch {
  requireStatus(batch, ["extracting"], "complete extraction");
  const at = now.toISOString();
  const revision = batch.revision + 1;
  return {
    ...batch,
    status: "in_review",
    review,
    revision,
    extraction: { ...meta, completedAt: at, error: null },
    edits: [...batch.edits, { at, revision, summary: meta.demo ? "Loaded DEMO sample data (document was not read)" : "Extraction completed" }],
    updatedAt: at,
  };
}

export function failExtraction(batch: Batch, error: string, meta: { provider: string; model: string | null }, now: Date): Batch {
  requireStatus(batch, ["extracting"], "fail extraction");
  return {
    ...batch,
    status: "extraction_failed",
    extraction: { ...meta, demo: false, completedAt: now.toISOString(), error },
    updatedAt: now.toISOString(),
  };
}

/** Lets the accountant fill everything by hand when extraction is unusable. */
export function startManualReview(batch: Batch, now: Date): Batch {
  requireStatus(batch, ["extraction_failed"], "start manual entry");
  const at = now.toISOString();
  const revision = batch.revision + 1;
  return {
    ...batch,
    status: "in_review",
    review: { groups: [], rows: [], documentNotes: [] },
    revision,
    edits: [...batch.edits, { at, revision, summary: "Started manual entry" }],
    updatedAt: at,
  };
}

export function applyEdit(batch: Batch, op: ReviewOp, expectedRevision: number, now: Date, newId: () => string): Batch {
  requireStatus(batch, ["in_review"], "edit");
  if (expectedRevision !== batch.revision) {
    throw new BatchError("STALE_REVISION", "This batch changed since you loaded it. Reload to see the latest values.");
  }
  const { state, summary } = applyReviewOp(batch.review!, op, newId);
  const at = now.toISOString();
  const revision = batch.revision + 1;
  return { ...batch, review: state, revision, edits: [...batch.edits, { at, revision, summary }], updatedAt: at };
}

export function reviewSummary(batch: Batch): { issues: Issue[]; proposed: ProposedAction | null } {
  if (!batch.review || batch.status !== "in_review") return { issues: batch.review ? validateReview(batch.review) : [], proposed: null };
  const issues = validateReview(batch.review);
  const blocking = issues.filter((i) => i.severity === "blocking").length;
  return {
    issues,
    proposed: buildProposedAction(batch.review, batch.revision, { blocking, warning: issues.length - blocking }),
  };
}

/**
 * Explicit approval → one draft order per retailer.
 * Idempotent per revision (D-015): approving the same revision twice returns the
 * orders created the first time instead of creating duplicates.
 */
export function confirmPopulation(
  batch: Batch,
  expectedRevision: number,
  now: Date,
  newId: () => string,
): { batch: Batch; orders: OrderDraft[]; alreadyPopulated: boolean } {
  if (batch.status === "populated") {
    if (batch.population?.revision === expectedRevision) {
      return { batch, orders: [], alreadyPopulated: true };
    }
    throw new BatchError("ALREADY_POPULATED", "This document has already been used to populate orders.");
  }
  requireStatus(batch, ["in_review"], "confirm");
  if (expectedRevision !== batch.revision) {
    throw new BatchError("STALE_REVISION", "The extracted data changed after you reviewed it. Review the latest values before approving.");
  }
  const issues = validateReview(batch.review!);
  if (hasBlocking(issues)) {
    throw new BatchError("BLOCKING_ISSUES", "Some fields still need your input before the order-entry forms can be populated.");
  }
  const orders = buildOrderDrafts(batch.review!, { batchId: batch.id, revision: batch.revision, now, newId });
  const at = now.toISOString();
  return {
    batch: {
      ...batch,
      status: "populated",
      population: { revision: batch.revision, populatedAt: at, orderIds: orders.map((o) => o.id) },
      edits: [...batch.edits, { at, revision: batch.revision, summary: `Approved: populated ${orders.length} order-entry form(s)` }],
      updatedAt: at,
    },
    orders,
    alreadyPopulated: false,
  };
}

export function cancelBatch(batch: Batch, now: Date): Batch {
  requireStatus(batch, ["uploaded", "extracting", "extraction_failed", "in_review"], "cancel");
  const at = now.toISOString();
  return { ...batch, status: "cancelled", edits: [...batch.edits, { at, revision: batch.revision, summary: "Cancelled" }], updatedAt: at };
}
