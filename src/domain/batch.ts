import { buildOrderDrafts, buildProposedAction, type ProposedAction } from "./orders";
import { applyReviewOp, settleUnderstanding, type AnyOp } from "./review";
import { READING_STAGES, type Batch, type BatchStatus, type ExtractionMeta, type Issue, type OrderDraft, type ReadingStage, type ReviewState, type StoredDocument } from "./types";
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

export function newBatch(id: string, document: StoredDocument, now: Date, owner?: { orgId: string; createdBy: string }): Batch {
  const at = now.toISOString();
  return {
    id,
    ...(owner ? { orgId: owner.orgId, createdBy: owner.createdBy } : {}),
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

/** One line of the documents list: computed from the same validation as the review screen; not stored. */
export function documentSummary(b: Batch) {
  return {
    id: b.id,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    status: b.status,
    originalName: b.document.originalName,
    demo: b.extraction?.demo ?? false,
    retailerCount: b.review?.groups.length ?? 0,
    rowCount: b.review?.rows.length ?? 0,
    blockingCount: b.status === "in_review" && b.review ? validateReview(b.review).filter((i) => i.severity === "blocking").length : 0,
  };
}

/**
 * An extraction that has not finished within this time is treated as lost
 * (server restart, crashed background job, failed final save) and may be retried.
 */
export const EXTRACTION_STALE_MS = 5 * 60 * 1000;

export function isExtractionStale(batch: Batch, now: Date): boolean {
  return batch.status === "extracting" && now.getTime() - Date.parse(batch.updatedAt) > EXTRACTION_STALE_MS;
}

export function canRetryExtraction(batch: Batch, now: Date): boolean {
  return batch.status === "extraction_failed" || isExtractionStale(batch, now);
}

/**
 * Refuses a step of a reading whose claim was replaced by a newer one (D-115): a reading that is still running after the
 * document was claimed again (it counted as stuck) must not record progress, a result or a failure on the new claim.
 * A reading without a claim id (claimed before D-115) is not checked, as before.
 */
function requireClaim(batch: Batch, claimId: string | undefined) {
  if (claimId !== undefined && batch.extraction?.claimId !== claimId) {
    throw new BatchError("INVALID_STATE", "This reading was replaced by a newer reading of the same document; its result is not used.");
  }
}

/**
 * Claims the document for reading. With the reader named, the claim also records the first step, `received` (D-109);
 * the result of any earlier reading is cleared either way, so a retry starts from its own first step.
 */
export function startExtraction(batch: Batch, now: Date, reader?: { provider: string; model: string | null; claimId?: string }): Batch {
  if (!(batch.status === "uploaded" || canRetryExtraction(batch, now))) {
    throw new BatchError("INVALID_STATE", `Cannot start extraction while the batch is "${batch.status}".`);
  }
  const at = now.toISOString();
  const extraction: ExtractionMeta | null = reader ? { ...reader, demo: false, completedAt: null, error: null, progress: { stage: "received", at, since: at } } : null;
  return { ...batch, status: "extracting", extraction, updatedAt: at };
}

/**
 * Records a later step of a reading that is still under way (D-109). Steps only move forward: a repeated or earlier
 * step leaves the batch as it is. Changes neither the revision nor the review, and adds no edit, so it never touches
 * what approval is bound to (D-015). Refused unless the document is being read.
 */
export function markReadingStage(batch: Batch, stage: ReadingStage, now: Date, claimId?: string): Batch {
  requireStatus(batch, ["extracting"], "record a reading step");
  requireClaim(batch, claimId);
  const current = batch.extraction?.progress?.stage;
  if (current && READING_STAGES.indexOf(stage) <= READING_STAGES.indexOf(current)) return batch;
  const at = now.toISOString();
  const base: ExtractionMeta = batch.extraction ?? { provider: "unknown", model: null, demo: false, completedAt: null, error: null };
  return { ...batch, extraction: { ...base, progress: { stage, at, since: batch.extraction?.progress?.since ?? batch.updatedAt } }, updatedAt: at };
}

/**
 * A reading that is still going, on purpose (D-121: waiting for the delayed Gemini retry, or moving to the fallback
 * reader): its time is restarted so it is not counted as stuck (EXTRACTION_STALE_MS) while each part is within its limit.
 */
export function markReadingAlive(batch: Batch, now: Date, claimId?: string): Batch {
  requireStatus(batch, ["extracting"], "record a reading step");
  requireClaim(batch, claimId);
  return { ...batch, updatedAt: now.toISOString() };
}

export function completeExtraction(batch: Batch, review: ReviewState, meta: Omit<ExtractionMeta, "completedAt" | "error">, now: Date): Batch {
  requireStatus(batch, ["extracting"], "complete extraction");
  requireClaim(batch, meta.claimId);
  const at = now.toISOString();
  const revision = batch.revision + 1;
  return {
    ...batch,
    status: "in_review",
    review,
    revision,
    extraction: { ...meta, completedAt: at, error: null },
    edits: [...batch.edits, { at, revision, kind: "system", action: "extraction_completed", summary: meta.demo ? `Loaded ${meta.provider} test data (document was not read by AI)` : "Extraction completed" }],
    updatedAt: at,
  };
}

export function failExtraction(batch: Batch, error: string, meta: { provider: string; model: string | null; claimId?: string }, now: Date): Batch {
  requireStatus(batch, ["extracting"], "fail extraction");
  requireClaim(batch, meta.claimId);
  return {
    ...batch,
    status: "extraction_failed",
    // The step it had reached stays (D-109), so the page can show where the reading stopped.
    extraction: { ...meta, demo: false, completedAt: now.toISOString(), error, ...(batch.extraction?.progress ? { progress: batch.extraction.progress } : {}) },
    updatedAt: now.toISOString(),
  };
}

/**
 * Lets the accountant fill everything by hand when extraction is unusable: after a failed or stuck reading, or
 * before any reading when automatic reading is not available (e.g. the demo workspace, D-064).
 */
export function startManualReview(batch: Batch, now: Date): Batch {
  if (!(batch.status === "uploaded" || canRetryExtraction(batch, now))) {
    throw new BatchError("INVALID_STATE", `Cannot start manual entry while the batch is "${batch.status}".`);
  }
  const at = now.toISOString();
  const revision = batch.revision + 1;
  return {
    ...batch,
    status: "in_review",
    review: { groups: [], rows: [], documentNotes: [] },
    revision,
    edits: [...batch.edits, { at, revision, kind: "system", action: "manual_entry_started", summary: "Started manual entry" }],
    updatedAt: at,
  };
}

export function applyEdit(batch: Batch, op: AnyOp, expectedRevision: number, now: Date, newId: () => string): Batch {
  requireStatus(batch, ["in_review"], "edit");
  if (expectedRevision !== batch.revision) {
    throw new BatchError("STALE_REVISION", "This batch changed since you loaded it. Reload to see the latest values.");
  }
  const { state, summary, change, structural } = applyReviewOp(batch.review!, op, newId);
  const at = now.toISOString();
  const revision = batch.revision + 1;
  const entry = { at, revision, kind: "correction" as const, action: op.op, summary, ...(change ? { change } : {}), ...(structural ? { structural } : {}) };
  return { ...batch, review: settleUnderstanding(state, op), revision, edits: [...batch.edits, entry], updatedAt: at };
}

export function reviewSummary(batch: Batch): { issues: Issue[]; proposed: ProposedAction | null } {
  if (!batch.review || batch.status !== "in_review") return { issues: batch.review ? validateReview(batch.review) : [], proposed: null };
  const issues = [...backupReaderIssue(batch), ...validateReview(batch.review)];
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
  const orders = buildOrderDrafts(batch.review!, {
    batchId: batch.id,
    revision: batch.revision,
    now,
    newId,
    source: {
      documentName: batch.document.originalName,
      documentSha256: batch.document.sha256,
      extractionProvider: batch.extraction?.provider ?? null,
      extractionModel: batch.extraction?.model ?? null,
      demo: batch.extraction?.demo ?? false,
      correctionCount: countCorrections(batch),
    },
  });
  const at = now.toISOString();
  return {
    batch: {
      ...batch,
      status: "populated",
      population: { revision: batch.revision, populatedAt: at, orderIds: orders.map((o) => o.id) },
      edits: [...batch.edits, { at, revision: batch.revision, kind: "system", action: "approved", summary: `Approved: populated ${orders.length} order-entry form(s)` }],
      updatedAt: at,
    },
    orders,
    alreadyPopulated: false,
  };
}

export function cancelBatch(batch: Batch, now: Date): Batch {
  requireStatus(batch, ["uploaded", "extracting", "extraction_failed", "in_review"], "cancel");
  const at = now.toISOString();
  return { ...batch, status: "cancelled", edits: [...batch.edits, { at, revision: batch.revision, kind: "system", action: "cancelled", summary: "Cancelled" }], updatedAt: at };
}

/** Number of employee corrections during review (success criterion "corrections required"). */
export function countCorrections(batch: Batch): number {
  return batch.edits.filter((e) => e.kind === "correction").length;
}

/** Per-batch measurements for the first use case's success criteria (§J.0). */
export function batchMetrics(batch: Batch): {
  corrections: number;
  reviewSeconds: number | null;
  totalSeconds: number | null;
  ordersCreated: number;
} {
  const reviewStart = batch.extraction?.completedAt ?? null;
  const end = batch.population?.populatedAt ?? null;
  const secs = (a: string | null, b: string | null) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 1000) : null);
  return {
    corrections: countCorrections(batch),
    reviewSeconds: secs(reviewStart, end),
    totalSeconds: secs(batch.createdAt, end),
    ordersCreated: batch.population?.orderIds.length ?? 0,
  };
}

/**
 * D-119: a reading answered by the backup reader is said so in the review, first, so the person checking knows another
 * reader produced every line. A warning: approval still needs that person, as for every reading.
 */
function backupReaderIssue(batch: Batch): Issue[] {
  const from = batch.extraction?.fallbackFrom;
  if (!from || batch.status !== "in_review") return [];
  return [{ code: "READ_BY_BACKUP_READER", severity: "warning", message: `Read by the backup reader (${batch.extraction!.provider}) because ${from.provider} was not available (${from.category.replace(/_/g, " ")}). Check every retailer, product, quantity and unit against the paper before approving.` }];
}
