import { createHash } from "node:crypto";
import {
  BatchError,
  applyEdit,
  batchMetrics,
  cancelBatch,
  completeExtraction,
  confirmPopulation,
  failExtraction,
  newBatch,
  reviewSummary,
  canRetryExtraction,
  startExtraction,
  startManualReview,
} from "@/domain/batch";
import { ExtractionRejectedError, toReviewState } from "@/domain/extraction";
import type { ProposedAction } from "@/domain/orders";
import { ReviewOpError, type ReviewOp } from "@/domain/review";
import type { AllowedMimeType, Batch, Issue, OrderDraft } from "@/domain/types";
import { ExtractionError, type BatchRepository, type DocumentStorage, type Extractor } from "./ports";

export type ServiceErrorCode =
  | "NOT_FOUND"
  | "EMPTY_FILE"
  | "UNSUPPORTED_TYPE"
  | "FILE_TOO_LARGE"
  | "DUPLICATE_DOCUMENT"
  | "CONFLICT"
  | "INVALID_EDIT"
  | BatchError["code"];

export class ServiceError extends Error {
  constructor(public code: ServiceErrorCode, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

/** Claude's image input limit is 5 MB per image; PDFs may be larger. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

const EXTENSIONS: Record<AllowedMimeType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** Detects the real file type from its first bytes; the browser-declared type is not trusted. */
export function sniffMimeType(bytes: Uint8Array): AllowedMimeType | null {
  const startsWith = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (startsWith([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  return null;
}

export interface BatchView {
  batch: Batch;
  issues: Issue[];
  proposed: ProposedAction | null;
  orders: OrderDraft[];
  metrics: ReturnType<typeof batchMetrics>;
  /** True when "Retry extraction" is allowed (failed, or stuck longer than EXTRACTION_STALE_MS). */
  canRetryExtraction: boolean;
}

export interface ServiceDeps {
  storage: DocumentStorage;
  repo: BatchRepository;
  extractor: Extractor;
  now?: () => Date;
  newId?: () => string;
}

export class BatchService {
  private now: () => Date;
  private newId: () => string;

  constructor(private deps: ServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  async upload(input: { bytes: Uint8Array; originalName: string }): Promise<Batch> {
    const { bytes } = input;
    if (bytes.length === 0) throw new ServiceError("EMPTY_FILE", "The file is empty.");
    const mimeType = sniffMimeType(bytes);
    if (!mimeType) {
      throw new ServiceError("UNSUPPORTED_TYPE", "Only JPEG, PNG, WEBP photos and PDF scans are supported.");
    }
    const limit = mimeType === "application/pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (bytes.length > limit) {
      throw new ServiceError(
        "FILE_TOO_LARGE",
        `The file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the limit is ${limit / 1024 / 1024} MB for this file type. Retake the photo at lower resolution or scan as PDF.`,
      );
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = await this.deps.repo.findActiveBySha256(sha256);
    if (existing) {
      throw new ServiceError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: existing.id });
    }

    const id = this.newId();
    const storageKey = `${id}.${EXTENSIONS[mimeType]}`;
    await this.deps.storage.put(storageKey, bytes);
    const batch = newBatch(
      id,
      { storageKey, originalName: input.originalName.slice(0, 200), mimeType, sizeBytes: bytes.length, sha256 },
      this.now(),
    );
    if (!(await this.deps.repo.saveBatch(batch, null))) throw new ServiceError("CONFLICT", "Could not create the batch.");
    return batch;
  }

  /** Runs extraction to completion. Safe to call in the background after upload. */
  async runExtraction(batchId: string): Promise<Batch> {
    const started = await this.mutate(batchId, (b) => startExtraction(b, this.now()));
    const { extractor } = this.deps;
    let outcome: (b: Batch) => Batch;
    try {
      const bytes = await this.deps.storage.get(started.document.storageKey);
      const output = await extractor.extract({ bytes, mimeType: started.document.mimeType });
      const review = toReviewState(output, this.newId);
      outcome = (b) => completeExtraction(b, review, { provider: extractor.provider, model: extractor.model, demo: extractor.demo }, this.now());
    } catch (error) {
      const message =
        error instanceof ExtractionError || error instanceof ExtractionRejectedError
          ? error.message
          : "Extraction failed unexpectedly. Please retry or enter the order manually.";
      if (!(error instanceof ExtractionError || error instanceof ExtractionRejectedError)) console.error("extraction error", error);
      outcome = (b) => failExtraction(b, message, { provider: extractor.provider, model: extractor.model }, this.now());
    }
    try {
      return await this.mutate(batchId, outcome);
    } catch (error) {
      // Batch was cancelled while extracting: discard the result rather than resurrecting it.
      if (error instanceof ServiceError && error.code === "INVALID_STATE") return (await this.deps.repo.getBatch(batchId))!;
      throw error;
    }
  }

  startManualEntry(batchId: string) {
    return this.mutate(batchId, (b) => startManualReview(b, this.now()));
  }

  edit(batchId: string, op: ReviewOp, expectedRevision: number) {
    return this.mutate(batchId, (b) => applyEdit(b, op, expectedRevision, this.now(), this.newId));
  }

  cancel(batchId: string) {
    return this.mutate(batchId, (b) => cancelBatch(b, this.now()));
  }

  async confirm(batchId: string, expectedRevision: number): Promise<BatchView> {
    const batch = await this.require(batchId);
    let result;
    try {
      result = confirmPopulation(batch, expectedRevision, this.now(), this.newId);
    } catch (error) {
      throw this.translate(error);
    }
    if (!result.alreadyPopulated) {
      const saved = await this.deps.repo.saveBatch(result.batch, batch, result.orders);
      if (!saved) {
        // Someone else changed or approved this batch in the meantime; re-evaluate against the stored state.
        return this.confirmAfterConflict(batchId, expectedRevision);
      }
    }
    return this.view(batchId);
  }

  private async confirmAfterConflict(batchId: string, expectedRevision: number): Promise<BatchView> {
    const latest = await this.require(batchId);
    if (latest.status === "populated" && latest.population?.revision === expectedRevision) return this.view(batchId);
    throw new ServiceError("CONFLICT", "This batch changed while you were approving it. Review the latest values and approve again.");
  }

  async view(batchId: string): Promise<BatchView> {
    const batch = await this.require(batchId);
    const { issues, proposed } = reviewSummary(batch);
    const orders = batch.population ? await this.deps.repo.getOrders(batch.population.orderIds) : [];
    return { batch, issues, proposed, orders, metrics: batchMetrics(batch), canRetryExtraction: canRetryExtraction(batch, this.now()) };
  }

  list() {
    return this.deps.repo.listBatches();
  }

  async document(batchId: string): Promise<{ bytes: Uint8Array; mimeType: AllowedMimeType }> {
    const batch = await this.require(batchId);
    return { bytes: await this.deps.storage.get(batch.document.storageKey), mimeType: batch.document.mimeType };
  }

  private async require(batchId: string): Promise<Batch> {
    const batch = await this.deps.repo.getBatch(batchId);
    if (!batch) throw new ServiceError("NOT_FOUND", "Batch not found.");
    return batch;
  }

  /** Read → pure transition → conditional save. Fails with CONFLICT instead of overwriting a concurrent change. */
  private async mutate(batchId: string, transition: (b: Batch) => Batch): Promise<Batch> {
    const batch = await this.require(batchId);
    let next: Batch;
    try {
      next = transition(batch);
    } catch (error) {
      throw this.translate(error);
    }
    if (!(await this.deps.repo.saveBatch(next, batch))) {
      throw new ServiceError("CONFLICT", "This batch was changed by another action. Reload and try again.");
    }
    return next;
  }

  private translate(error: unknown): unknown {
    if (error instanceof BatchError) return new ServiceError(error.code, error.message);
    if (error instanceof ReviewOpError) return new ServiceError("INVALID_EDIT", error.message);
    return error;
  }
}
