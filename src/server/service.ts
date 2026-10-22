import { createHash } from "node:crypto";
import { ActionSchema, planAction, type Action, type DataAction, type Proposal, type Transcription } from "@/domain/actions";
import {
  BatchError,
  applyEdit,
  batchMetrics,
  cancelBatch,
  canRetryExtraction,
  completeExtraction,
  confirmPopulation,
  failExtraction,
  newBatch,
  reviewSummary,
  startExtraction,
  startManualReview,
} from "@/domain/batch";
import { ExtractionRejectedError, toReviewState, type ExtractionRecord } from "@/domain/extraction";
import type { ProposedAction } from "@/domain/orders";
import { validateReview } from "@/domain/validation";
import { DESTRUCTIVE_OPS, ReviewOpError, applyReviewOp, describeConfirmation, type AnyOp, type ReviewOp } from "@/domain/review";
import type { Actor, AllowedMimeType, AuditEvent, Batch, ChangeVia, EditLogEntry, FieldSnapshot, Issue, OrderDraft } from "@/domain/types";
import { LEGACY_ORG_ID } from "./adapters/local";
import { ExtractionError, type BatchRepository, type BatchWriteExtras, type DocumentStorage, type Extractor } from "./ports";
import {
  FOCUSED_LINE,
  InterpreterError,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_SECONDS,
  SPEECH_LANGUAGES,
  SpeechError,
  biasVocabulary,
  sniffAudio,
  wavDurationSeconds,
  type CommandInterpreter,
  type CommandQuery,
  type SpeechLanguage,
  type SpeechToText,
} from "./voice/ports";

export type ServiceErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_FOUND"
  | "EMPTY_FILE"
  | "UNSUPPORTED_TYPE"
  | "FILE_TOO_LARGE"
  | "DUPLICATE_DOCUMENT"
  | "CONFLICT"
  | "INVALID_EDIT"
  | "VALIDATION_FAILED"
  | "PROPOSAL_CLOSED"
  | "STALE_PROPOSAL"
  | "REVERT_NOT_POSSIBLE"
  | "UNSUPPORTED_AUDIO"
  | "AUDIO_TOO_LONG"
  | "TOOL_REJECTED"
  | "TASK_ACTIVE"
  | "INVALID_TRANSITION"
  | "FEATURE_DISABLED"
  | "SPEECH_FAILED"
  | "INTERPRETER_FAILED"
  | "CONFIRMATION_REQUIRED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "RATE_LIMITED"
  | "BAD_REQUEST"
  | BatchError["code"];

export class ServiceError extends Error {
  constructor(public code: ServiceErrorCode, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

/** Claude's image input limit is 5 MB per image; PDFs may be larger. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
/** Proposals not confirmed within this time expire and must be previewed again. */
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
/** Proposals and transcriptions older than this are deleted (audit events are kept). */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Default per-user limit for voice transcription and command interpretation (cost control). */
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 20;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** Stable fingerprint of a request payload (key order independent). */
function fingerprint(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return sha256(JSON.stringify(sort(value)));
}

/** Sliding one-minute window per key. In-process only (fine for one server; use a shared store when scaling). */
class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private perMinute: number, private now: () => Date) {}
  take(key: string): boolean {
    const t = this.now().getTime();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= this.perMinute) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }
}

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

/** Machine-readable result of previewing or interpreting a change or command. */
export type ActionOutcome =
  | { status: "proposal_created"; proposal: Proposal; replayed?: boolean }
  | {
      status: "clarification_required";
      slot: "retailer" | "product" | "to_retailer";
      query: string;
      reason: "ambiguous" | "not_found";
      candidates: { id: string; label: string }[];
      message: string;
      transcript: string | null;
      /** The understood action (names only), so a picked candidate can be previewed by id. */
      action?: Action;
    }
  | { status: "unsupported"; reason: string; transcript: string | null }
  /** Read-only answer to a question ("what needs review?"); nothing was changed. */
  | {
      status: "answer";
      query: CommandQuery;
      message: string;
      items: { message: string; severity: Issue["severity"]; rowId?: string; groupId?: string; field?: string }[];
      transcript: string | null;
    }
  /**
   * "Approve this order": nothing is approved. The employee must approve through the
   * normal approval step (POST /confirm with `proposed.revision`), after reading this.
   */
  | { status: "approval_requested"; proposed: ProposedAction; blocking: Issue[]; message: string; transcript: string | null };

/** Command input: typed text or a transcription, plus what the employee has selected on screen. */
export interface TranscribeInput {
  audio: Uint8Array;
  language?: string;
  requestId?: string;
  /** Optional open document: its retailer/product names are sent as recognition hints. */
  batchId?: string;
}

export interface CommandInput {
  text?: string;
  transcriptionId?: string;
  requestId?: string;
  /** The line the employee has selected ("this product"); validated against the batch. */
  context?: { focusedRowId?: string };
}

/** Corrections a user can undo by voice, by the audit action that recorded them. */
const UNDOABLE = new Set(["set_row_field", "set_group_field", "restore_field", "move_row", "add_row", "delete_row", "add_group", "delete_group"]);

export interface ProposalDecision {
  status: "applied" | "rejected";
  alreadyDecided: boolean;
  proposal: Proposal;
  view: BatchView;
}

export interface ServiceDeps {
  storage: DocumentStorage;
  repo: BatchRepository;
  extractor: Extractor;
  speech?: SpeechToText;
  interpreter?: CommandInterpreter;
  defaultLanguage?: SpeechLanguage;
  /** Per-user requests per minute for transcription and interpretation. */
  rateLimitPerMinute?: number;
  now?: () => Date;
  newId?: () => string;
}

/** Result of a direct manual edit: applied immediately, or turned into a proposal that needs confirmation. */
export type EditResult = { status: "applied"; batch: Batch; replayed: boolean } | { status: "proposal_created"; proposal: Proposal };

const SYSTEM_USER = "system";

/** Spoken/typed changes of a number need the employee to confirm that exact number (D-033). */
function valueCheckOf(batch: Batch, ops: { op: string }[], via: ChangeVia, doubtful: boolean): Proposal["valueCheck"] {
  if (via !== "voice" && via !== "text_command") return null;
  const op = ops[0] as { op: string; rowId?: string; field?: string; status?: string; value?: string | null };
  if (ops.length !== 1 || op.op !== "set_row_field" || (op.field !== "quantity" && op.field !== "rate") || op.status !== "present" || !op.value) return null;
  const row = batch.review?.rows.find((r) => r.id === op.rowId);
  const current = row?.[op.field as "quantity" | "rate"];
  return { field: op.field, value: op.value, before: current?.value === null || current?.value === undefined ? null : String(current.value), mustRetype: doubtful };
}
const orgOf = (b: { orgId?: string }) => b.orgId ?? LEGACY_ORG_ID;

/**
 * Application service: the only code that changes stored data. Every public
 * method takes the acting user and only touches that organisation's records;
 * other organisations' records are reported as NOT_FOUND (no existence leak).
 */
export class BatchService {
  private now: () => Date;
  private newId: () => string;
  private limiter: RateLimiter;
  private inflightTranscriptions = new Map<string, Promise<Transcription>>();
  private lastPurge = 0;

  constructor(private deps: ServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.limiter = new RateLimiter(deps.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE, this.now);
  }

  /** A view of the service bound to one actor (used by routes and tests). */
  forActor(actor: Actor) {
    return {
      upload: (input: { bytes: Uint8Array; originalName: string }) => this.upload(actor, input),
      runExtraction: async (batchId: string) => {
        await this.requireBatch(actor, batchId);
        return this.runExtraction(batchId);
      },
      startManualEntry: (batchId: string) => this.startManualEntry(actor, batchId),
      edit: (batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string) => this.edit(actor, batchId, op, expectedRevision, requestId),
      submitEdit: (batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string) => this.submitEdit(actor, batchId, op, expectedRevision, requestId),
      cancel: async (batchId: string) => (await this.cancel(actor, batchId)).batch,
      cancelUpload: (batchId: string) => this.cancel(actor, batchId),
      confirm: (batchId: string, revision: number) => this.confirm(actor, batchId, revision),
      view: (batchId: string) => this.view(actor, batchId),
      /** Which extractor is configured, and whether using it means an external, paid request. */
      extractionInfo: () => this.extractionInfo(),
      list: () => this.list(actor),
      document: (batchId: string) => this.document(actor, batchId),
      extraction: (batchId: string) => this.extraction(actor, batchId),
      audit: (batchId: string) => this.audit(actor, batchId),
      order: (orderId: string) => this.order(actor, orderId),
      previewAction: (batchId: string, action: unknown, via: "manual" | "voice" | "text_command" = "manual", requestId?: string) =>
        this.previewAction(actor, batchId, action, via, { requestId }),
      confirmProposal: (batchId: string, proposalId: string, opts: { confirmedValue?: string } = {}) => this.confirmProposal(actor, batchId, proposalId, opts),
      correctProposal: (batchId: string, proposalId: string, value: string) => this.correctProposal(actor, batchId, proposalId, value),
      rejectProposal: (batchId: string, proposalId: string) => this.rejectProposal(actor, batchId, proposalId),
      proposeRevert: (batchId: string, eventId: string) => this.previewAction(actor, batchId, { action: "revert_change", audit_event_id: eventId }, "manual", {}),
      transcribe: (input: TranscribeInput) => this.transcribe(actor, input),
      interpretCommand: (batchId: string, input: CommandInput) => this.interpretCommand(actor, batchId, input),
    };
  }

  // -------------------------------------------------------------------------
  // Documents and extraction

  async upload(actor: Actor, input: { bytes: Uint8Array; originalName: string }): Promise<Batch> {
    const { bytes } = input;
    if (bytes.length === 0) throw new ServiceError("EMPTY_FILE", "The file is empty.");
    const mimeType = sniffMimeType(bytes);
    if (!mimeType) throw new ServiceError("UNSUPPORTED_TYPE", "Only JPEG, PNG, WEBP photos and PDF scans are supported.");
    const limit = mimeType === "application/pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (bytes.length > limit) {
      throw new ServiceError(
        "FILE_TOO_LARGE",
        `The file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the limit is ${limit / 1024 / 1024} MB for this file type. Retake the photo at lower resolution or scan as PDF.`,
      );
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = await this.deps.repo.findActiveBySha256(sha256, actor.orgId);
    if (existing) throw new ServiceError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: existing.id });

    const id = this.newId();
    const storageKey = `${id}.${EXTENSIONS[mimeType]}`;
    await this.deps.storage.put(storageKey, bytes);
    const batch = newBatch(
      id,
      { storageKey, originalName: input.originalName.slice(0, 200), mimeType, sizeBytes: bytes.length, sha256 },
      this.now(),
      { orgId: actor.orgId, createdBy: actor.userId },
    );
    const event = this.event(batch, { userId: actor.userId, via: "manual" }, "document_uploaded", `Uploaded ${batch.document.originalName}`, {
      after: { name: batch.document.originalName, sha256, sizeBytes: bytes.length },
    });
    if (!(await this.deps.repo.saveBatch(batch, null, { events: [event] }))) {
      // Lost a race with an identical upload (unique hash per organisation): remove our copy and report the duplicate.
      await this.deps.storage.delete(storageKey).catch(() => undefined);
      const winner = await this.deps.repo.findActiveBySha256(sha256, actor.orgId);
      if (winner) throw new ServiceError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: winner.id });
      throw new ServiceError("CONFLICT", "Could not create the batch.");
    }
    return batch;
  }

  /** Runs extraction to completion. Internal/background: callers must have checked access. */
  async runExtraction(batchId: string): Promise<Batch> {
    const system = { userId: SYSTEM_USER, via: "system" as const };
    const started = await this.mutate(null, batchId, (b) => startExtraction(b, this.now()), system);
    const { extractor } = this.deps;
    let outcome: (b: Batch) => Batch;
    let record: ExtractionRecord | undefined;
    let failure: string | null = null;
    try {
      const bytes = await this.deps.storage.get(started.document.storageKey);
      const output = await extractor.extract({ bytes, mimeType: started.document.mimeType });
      const review = toReviewState(output, this.newId);
      record = {
        id: this.newId(),
        batchId,
        orgId: orgOf(started),
        provider: extractor.provider,
        model: extractor.model,
        demo: extractor.demo,
        createdAt: this.now().toISOString(),
        output,
      };
      outcome = (b) => completeExtraction(b, review, { provider: extractor.provider, model: extractor.model, demo: extractor.demo }, this.now());
    } catch (error) {
      const expected = error instanceof ExtractionError || error instanceof ExtractionRejectedError;
      failure = expected ? (error as Error).message : "Extraction failed unexpectedly. Please retry or enter the order manually.";
      if (!expected) console.error("extraction error", error instanceof Error ? error.message : "unknown");
      const message = failure;
      outcome = (b) => failExtraction(b, message, { provider: extractor.provider, model: extractor.model }, this.now());
    }
    try {
      return await this.mutate(null, batchId, outcome, system, {
        extraction: record,
        extraEvents: (b) =>
          failure === null ? [] : [this.event(b, system, "extraction_failed", `Extraction failed: ${failure}`, { after: { provider: extractor.provider, error: failure } })],
      });
    } catch (error) {
      // Batch was cancelled while extracting: discard the result rather than resurrecting it.
      if (error instanceof ServiceError && error.code === "INVALID_STATE") return (await this.deps.repo.getBatch(batchId))!;
      throw error;
    }
  }

  async extraction(actor: Actor, batchId: string): Promise<ExtractionRecord | null> {
    await this.requireBatch(actor, batchId);
    return this.deps.repo.getExtraction(batchId);
  }

  startManualEntry(actor: Actor, batchId: string) {
    return this.mutate(actor, batchId, (b) => startManualReview(b, this.now()), { userId: actor.userId, via: "manual" });
  }

  /**
   * Cancels an upload (soft cancel, D-027). Idempotent (P-026): repeating it on an
   * already-cancelled upload — sequentially or concurrently — succeeds with
   * `alreadyCancelled: true`, changes nothing and writes no second audit event.
   * Cancelling after approval is still refused.
   */
  async cancel(actor: Actor, batchId: string): Promise<{ batch: Batch; alreadyCancelled: boolean }> {
    const current = await this.requireBatch(actor, batchId);
    if (current.status === "cancelled") return { batch: current, alreadyCancelled: true };
    try {
      const batch = await this.mutate(actor, batchId, (b) => cancelBatch(b, this.now()), { userId: actor.userId, via: "manual" });
      return { batch, alreadyCancelled: false };
    } catch (error) {
      // Lost a race with another cancel of the same upload: report the same success.
      if (error instanceof ServiceError && error.code === "CONFLICT") {
        const latest = await this.requireBatch(actor, batchId);
        if (latest.status === "cancelled") return { batch: latest, alreadyCancelled: true };
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Corrections

  /**
   * Direct manual correction by ids (review UI). Same op allowlist as voice.
   * Idempotent with `requestId`: a retried request returns the current state without re-applying.
   */
  async edit(actor: Actor, batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string): Promise<Batch> {
    const result = await this.submitEdit(actor, batchId, op, expectedRevision, requestId);
    if (result.status === "proposal_created") {
      throw new ServiceError("CONFIRMATION_REQUIRED", "This change removes or moves order data and must be confirmed.", { proposalId: result.proposal.id });
    }
    return result.batch;
  }

  /**
   * Manual edit by ids. Non-destructive ops apply immediately; destructive ones
   * (delete/move line, remove retailer) become a proposal that must be confirmed
   * server-side. With `requestId`, a retry returns the earlier result; the same key
   * with a different payload is refused (P-018).
   */
  async submitEdit(actor: Actor, batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string): Promise<EditResult> {
    const batch = await this.requireBatch(actor, batchId);
    const fp = fingerprint(op);
    if (DESTRUCTIVE_OPS.has(op.op)) {
      if (requestId) {
        const existing = await this.deps.repo.findProposalByRequestId(batchId, requestId);
        if (existing) {
          if (existing.requestFingerprint !== fp) throw this.keyReused();
          return { status: "proposal_created", proposal: existing };
        }
      }
      if (expectedRevision !== batch.revision) throw new ServiceError("STALE_REVISION", "This batch changed since you loaded it. Reload to see the latest values.");
      const proposal = await this.createOpProposal(actor, batch, op, requestId ?? null, fp);
      return { status: "proposal_created", proposal };
    }
    if (requestId) {
      const prior = await this.deps.repo.findAuditEventByRequestId(batchId, requestId);
      if (prior) {
        if ((prior.requestFingerprint ?? fp) !== fp) throw this.keyReused();
        return { status: "applied", batch, replayed: true };
      }
    }
    const next = await this.mutate(actor, batchId, (b) => applyEdit(b, op, expectedRevision, this.now(), this.newId), { userId: actor.userId, via: "manual" }, { requestId, requestFingerprint: fp });
    return { status: "applied", batch: next, replayed: false };
  }

  private keyReused() {
    return new ServiceError("IDEMPOTENCY_KEY_REUSED", "This requestId was already used for a different request. Use a new requestId.");
  }

  /** Builds and stores a confirmation-required proposal for a destructive manual op. */
  private async createOpProposal(actor: Actor, batch: Batch, op: ReviewOp, requestId: string | null, fp: string): Promise<Proposal> {
    if (batch.status !== "in_review" || !batch.review) {
      throw new ServiceError("INVALID_STATE", `Changes are only possible while the document is in review (it is "${batch.status}").`);
    }
    let dry;
    try {
      dry = applyReviewOp(batch.review, op, this.newId);
    } catch (error) {
      throw this.translate(error);
    }
    const now = this.now();
    const proposal: Proposal = {
      id: this.newId(),
      orgId: orgOf(batch),
      batchId: batch.id,
      createdBy: actor.userId,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString(),
      via: "manual",
      status: "pending",
      baseRevision: batch.revision,
      action: { action: "manual_op", op },
      ops: [op],
      preview: {
        summary: dry.summary,
        ...describeConfirmation(batch.review, op),
        changes: dry.structural
          ? [{ target: { kind: dry.structural.kind, id: dry.structural.id }, label: dry.summary, before: JSON.stringify(dry.structural.before), after: JSON.stringify(dry.structural.after) }]
          : [],
      },
      requiresConfirmation: true,
      reasons: ["This change removes or moves order data."],
      transcriptionId: null,
      transcript: null,
      requestId,
      requestFingerprint: fp,
      appliedRevision: null,
      decidedAt: null,
      decidedBy: null,
    };
    await this.deps.repo.saveProposal(proposal, undefined, [this.proposalEvent(batch, actor.userId, proposal, "proposal_created")]);
    return proposal;
  }

  /**
   * Validates a structured action, resolves its targets and stores a dry-run
   * proposal. Never changes review data. Returns a clarification when a target is
   * ambiguous or unknown; throws VALIDATION_FAILED for invalid values.
   */
  async previewAction(
    actor: Actor,
    batchId: string,
    rawAction: unknown,
    via: ChangeVia,
    extra: { requestId?: string; transcript?: string | null; transcriptionId?: string | null; requestFingerprint?: string; notes?: string[]; corrected?: boolean },
  ): Promise<ActionOutcome> {
    const parsed = ActionSchema.safeParse(rawAction);
    if (!parsed.success) {
      throw new ServiceError("VALIDATION_FAILED", "This change is not permitted or is incomplete.", { fieldErrors: fieldErrorsOf(parsed.error) });
    }
    const batch = await this.requireBatch(actor, batchId);
    if (batch.status !== "in_review" || !batch.review) {
      throw new ServiceError("INVALID_STATE", `Changes are only possible while the document is in review (it is "${batch.status}").`);
    }
    const action = parsed.data;
    const plan = action.action === "revert_change" ? await this.planRevert(batch, action.audit_event_id) : planAction(batch.review, action as DataAction, via, this.newId);
    const transcript = extra.transcript ?? null;
    if (plan.kind === "invalid") throw new ServiceError("VALIDATION_FAILED", plan.message, { fieldErrors: plan.fieldErrors });
    if (plan.kind === "clarification_required") {
      return { status: "clarification_required", slot: plan.slot, query: plan.query, reason: plan.reason, candidates: plan.candidates, message: plan.message, transcript, action };
    }
    const now = this.now();
    const proposal: Proposal = {
      id: this.newId(),
      orgId: orgOf(batch),
      batchId,
      createdBy: actor.userId,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString(),
      via,
      status: "pending",
      baseRevision: batch.revision,
      action,
      ops: plan.ops,
      preview: plan.preview,
      requiresConfirmation: plan.requiresConfirmation || action.action === "revert_change",
      valueCheck: valueCheckOf(batch, plan.ops, via, Boolean(extra.notes?.length) && !extra.corrected),
      // Interpreter notes (e.g. a possibly misheard number) come first so the employee reads them before confirming.
      reasons: [...(extra.notes ?? []), ...(action.action === "revert_change" ? [...plan.reasons, "Reverting restores an earlier value."] : plan.reasons)],
      transcriptionId: extra.transcriptionId ?? null,
      transcript,
      requestId: extra.requestId ?? null,
      requestFingerprint: extra.requestId ? (extra.requestFingerprint ?? fingerprint(action)) : null,
      appliedRevision: null,
      decidedAt: null,
      decidedBy: null,
    };
    await this.deps.repo.saveProposal(proposal, undefined, [this.proposalEvent(batch, actor.userId, proposal, "proposal_created")]);
    await this.housekeeping();
    return { status: "proposal_created", proposal };
  }

  /**
   * Applies a pending proposal exactly once. Re-confirming an applied proposal is a no-op that returns the same result.
   * Spoken/typed quantity or rate changes also need `confirmedValue` equal to the proposed value (D-033).
   */
  async confirmProposal(actor: Actor, batchId: string, proposalId: string, opts: { confirmedValue?: string } = {}): Promise<ProposalDecision> {
    const batch = await this.requireBatch(actor, batchId);
    const proposal = await this.requireProposal(actor, batchId, proposalId);
    if (proposal.status === "applied") return { status: "applied", alreadyDecided: true, proposal, view: await this.view(actor, batchId) };
    await this.assertOpen(proposal, batch);
    const check = proposal.valueCheck;
    if (check) {
      const label = check.field === "quantity" ? "quantity" : "rate";
      const confirmed = opts.confirmedValue?.trim();
      const same = confirmed !== undefined && confirmed !== "" && Number(confirmed) === Number(check.value);
      if (!same) {
        const message =
          confirmed === undefined || confirmed === ""
            ? `Confirm the new ${label} (${check.value}) before applying. Nothing was changed.`
            : `The ${label} you confirmed (${confirmed}) is not the proposed ${label} (${check.value}). Nothing was changed; correct the ${label} instead.`;
        await this.deps.repo.appendAuditEvents([
          this.event(batch, { userId: actor.userId, via: proposal.via }, "confirmation_refused", message, {
            after: { proposed: check.value, confirmed: confirmed ?? null, field: check.field },
            proposalId,
            requestId: proposal.requestId,
          }),
        ]);
        throw new ServiceError("CONFIRMATION_REQUIRED", message, { field: check.field, proposedValue: check.value });
      }
    }

    let next = batch;
    try {
      for (const op of proposal.ops) next = applyEdit(next, op, next.revision, this.now(), this.newId);
    } catch (error) {
      throw this.translate(error);
    }
    const decided: Proposal = { ...proposal, status: "applied", appliedRevision: next.revision, decidedAt: this.now().toISOString(), decidedBy: actor.userId };
    const events = this.eventsFromEdits(batch, next, { userId: actor.userId, via: proposal.via }, { proposalId, requestId: proposal.requestId, requestFingerprint: proposal.requestFingerprint });
    // Atomic: refused if the proposal was rejected/expired meanwhile, or the batch changed (P-015).
    const saved = await this.deps.repo.saveBatch(next, batch, { events, proposal: decided, proposalExpectedStatus: "pending" });
    if (!saved) {
      const latest = await this.deps.repo.getProposal(proposalId);
      if (latest?.status === "applied") return { status: "applied", alreadyDecided: true, proposal: latest, view: await this.view(actor, batchId) };
      if (latest && latest.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${latest.status}; it was not applied.`);
      throw new ServiceError("CONFLICT", "The document changed while this change was being applied. Preview it again.");
    }
    return { status: "applied", alreadyDecided: false, proposal: decided, view: await this.view(actor, batchId) };
  }

  /**
   * The employee corrects the number of a pending spoken/typed quantity or rate change
   * ("34" → "30"). Builds a new proposal for the same line through the action layer
   * (validated, same channel and transcript, the correction noted) and marks the old one
   * superseded. Nothing is applied; the new proposal still needs confirmation.
   */
  async correctProposal(actor: Actor, batchId: string, proposalId: string, value: string): Promise<ActionOutcome> {
    const batch = await this.requireBatch(actor, batchId);
    const old = await this.requireProposal(actor, batchId, proposalId);
    await this.assertOpen(old, batch);
    const check = old.valueCheck;
    const op = old.ops[0];
    if (!check || !op || op.op !== "set_row_field") {
      throw new ServiceError("VALIDATION_FAILED", "Only a spoken or typed quantity or rate change can be corrected here.");
    }
    const corrected = value.trim();
    if (Number(corrected) === Number(check.value)) throw new ServiceError("VALIDATION_FAILED", `The ${check.field} is already ${check.value}.`, { fieldErrors: { value: "Unchanged" } });
    const outcome = await this.previewAction(
      actor,
      batchId,
      { action: "update_order_line", product: { id: op.rowId }, field: check.field === "quantity" ? "quantity" : "selling_rate", new_value: corrected, new_status: "present" },
      old.via,
      { transcript: old.transcript, transcriptionId: old.transcriptionId, notes: [`You corrected the ${check.field} from ${check.value} to ${corrected}.`], corrected: true },
    );
    const superseded: Proposal = { ...old, status: "superseded", decidedAt: this.now().toISOString(), decidedBy: actor.userId };
    if (!(await this.deps.repo.saveProposal(superseded, "pending", [this.proposalEvent(batch, actor.userId, superseded, "proposal_superseded")]))) {
      // The old proposal was decided meanwhile: withdraw the new one so two versions never coexist.
      if (outcome.status === "proposal_created") {
        const withdrawn: Proposal = { ...outcome.proposal, status: "rejected", decidedAt: this.now().toISOString(), decidedBy: actor.userId };
        await this.deps.repo.saveProposal(withdrawn, "pending", [this.proposalEvent(batch, actor.userId, withdrawn, "proposal_rejected")]);
      }
      throw new ServiceError("PROPOSAL_CLOSED", "This proposed change was already decided; it was not corrected.");
    }
    return outcome;
  }

  async rejectProposal(actor: Actor, batchId: string, proposalId: string): Promise<ProposalDecision> {
    await this.requireBatch(actor, batchId);
    const proposal = await this.requireProposal(actor, batchId, proposalId);
    if (proposal.status === "rejected") return { status: "rejected", alreadyDecided: true, proposal, view: await this.view(actor, batchId) };
    if (proposal.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${proposal.status}.`);
    const decided: Proposal = { ...proposal, status: "rejected", decidedAt: this.now().toISOString(), decidedBy: actor.userId };
    const batch = await this.requireBatch(actor, batchId);
    if (!(await this.deps.repo.saveProposal(decided, "pending", [this.proposalEvent(batch, actor.userId, decided, "proposal_rejected")]))) {
      const latest = await this.deps.repo.getProposal(proposalId);
      if (latest?.status === "rejected") return { status: "rejected", alreadyDecided: true, proposal: latest, view: await this.view(actor, batchId) };
      throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${latest?.status ?? "decided"}; it cannot be rejected.`);
    }
    return { status: "rejected", alreadyDecided: false, proposal: decided, view: await this.view(actor, batchId) };
  }

  /** Plans restoring the value recorded before an audited field change (rollback strategy). */
  private async planRevert(batch: Batch, eventId: string) {
    const event = (await this.deps.repo.listAuditEvents({ batchId: batch.id })).find((e) => e.id === eventId);
    if (!event) throw new ServiceError("NOT_FOUND", "Audit event not found.");
    const target = event.target;
    const before = event.before as FieldSnapshot | null;
    const after = event.after as FieldSnapshot | null;
    if (!target?.field || !before || !after || typeof before !== "object" || !("status" in before)) {
      throw new ServiceError("REVERT_NOT_POSSIBLE", "Only field corrections can be reverted. Structural changes (add, move, remove) must be undone with a new change.");
    }
    const review = batch.review!;
    const current =
      target.kind === "row"
        ? (review.rows.find((r) => r.id === target.id) as unknown as Record<string, { status: string; value: unknown; raw: string | null }> | undefined)?.[target.field]
        : (review.groups.find((g) => g.id === target.id) as unknown as Record<string, { status: string; value: unknown; raw: string | null }> | undefined)?.[target.field];
    if (!current) throw new ServiceError("REVERT_NOT_POSSIBLE", "The changed line or retailer no longer exists.");
    const same = current.status === after.status && (current.value === null ? null : String(current.value)) === after.value;
    if (!same) throw new ServiceError("REVERT_NOT_POSSIBLE", "This value has been changed again since; revert the later change first.");
    // Restores the exact earlier snapshot (status, value and raw reading) — P-019.
    const op: AnyOp =
      target.kind === "row"
        ? { op: "restore_field", target: "row", id: target.id, field: target.field as never, snapshot: before }
        : { op: "restore_field", target: "group", id: target.id, field: target.field as never, snapshot: before };
    return {
      kind: "plan" as const,
      ops: [op],
      preview: {
        summary: `Revert: ${event.summary}`,
        ...describeConfirmation(review, op),
        changes: [{ target, label: `${target.field} (revert)`, before: after, after: before }],
      },
      requiresConfirmation: true,
      reasons: [] as string[],
    };
  }

  // -------------------------------------------------------------------------
  // Voice

  async transcribe(actor: Actor, input: TranscribeInput): Promise<Transcription> {
    const speech = this.deps.speech;
    if (!speech || speech.provider === "disabled") throw new ServiceError("FEATURE_DISABLED", "Voice input is turned off on this installation.");
    const audioSha256 = sha256(input.audio);
    if (input.requestId) {
      const existing = await this.deps.repo.findTranscriptionByRequestId(actor.orgId, input.requestId);
      if (existing) {
        if (existing.audioSha256 !== audioSha256) throw this.keyReused();
        return existing; // retried upload: no second (billable) transcription
      }
      // Concurrent retries share one provider call (P-021).
      const key = `${actor.orgId}:${input.requestId}`;
      const inflight = this.inflightTranscriptions.get(key);
      if (inflight) {
        const t = await inflight;
        if (t.audioSha256 !== audioSha256) throw this.keyReused();
        return t;
      }
      const run = this.transcribeOnce(actor, speech, input, audioSha256).finally(() => this.inflightTranscriptions.delete(key));
      this.inflightTranscriptions.set(key, run);
      return run;
    }
    return this.transcribeOnce(actor, speech, input, audioSha256);
  }

  private async transcribeOnce(actor: Actor, speech: SpeechToText, input: TranscribeInput, audioSha256: string): Promise<Transcription> {
    if (!this.limiter.take(`speech:${actor.orgId}:${actor.userId}`)) {
      throw new ServiceError("RATE_LIMITED", "Too many voice requests. Wait a minute and try again.");
    }
    if (input.audio.length === 0) throw new ServiceError("EMPTY_FILE", "The recording is empty.");
    if (input.audio.length > MAX_AUDIO_BYTES) throw new ServiceError("FILE_TOO_LARGE", `The recording is too large. Keep voice commands under ${MAX_AUDIO_SECONDS} seconds.`);
    const kind = sniffAudio(input.audio);
    if (kind === "webm") throw new ServiceError("UNSUPPORTED_AUDIO", "WebM recordings are not supported by the speech service. Record as OGG, M4A, MP3 or WAV.");
    if (!kind) throw new ServiceError("UNSUPPORTED_AUDIO", "Unsupported audio format. Use WAV, MP3, OGG, FLAC, AAC or M4A.");
    if (kind === "audio/wav") {
      const seconds = wavDurationSeconds(input.audio);
      if (seconds === null) throw new ServiceError("UNSUPPORTED_AUDIO", "The WAV recording is damaged or not plain PCM audio. Record again.");
      if (seconds > MAX_AUDIO_SECONDS) throw new ServiceError("AUDIO_TOO_LONG", `The recording is ${Math.round(seconds)} seconds; keep voice commands under ${MAX_AUDIO_SECONDS} seconds.`);
    }
    const language = (input.language ?? this.deps.defaultLanguage ?? "en-IN") as SpeechLanguage;
    // Names on the open document help recognition; the batch must belong to this organisation.
    let vocabulary: string[] | undefined;
    if (input.batchId) {
      const batch = await this.requireBatch(actor, input.batchId);
      const review = batch.review;
      if (review) vocabulary = biasVocabulary([...review.groups.map((g) => g.retailerName.value ?? ""), ...review.rows.map((r) => r.productName.value ?? "")]);
    }
    if (!SPEECH_LANGUAGES.includes(language)) {
      throw new ServiceError("VALIDATION_FAILED", "Unsupported language.", { fieldErrors: { language: `Use one of ${SPEECH_LANGUAGES.join(", ")}` } });
    }
    const requestId = input.requestId ?? this.newId();
    let result;
    try {
      result = await speech.transcribe({ audio: input.audio, mimeType: kind, language, requestId, vocabulary });
    } catch (error) {
      if (error instanceof SpeechError) throw new ServiceError("SPEECH_FAILED", error.message, { reason: error.code });
      console.error("speech provider error", error instanceof Error ? error.message : "unknown");
      throw new ServiceError("SPEECH_FAILED", "Voice input failed unexpectedly. Edit the field manually instead.", { reason: "FAILED" });
    }
    const transcription: Transcription = {
      id: this.newId(),
      audioSha256,
      orgId: actor.orgId,
      createdBy: actor.userId,
      createdAt: this.now().toISOString(),
      provider: speech.provider,
      language,
      transcript: result.transcript,
      providerRequestId: result.providerRequestId,
      requestId: input.requestId ?? null,
    };
    await this.deps.repo.saveTranscription(transcription); // transcript only; audio is never stored
    await this.housekeeping();
    return transcription;
  }

  /**
   * Interprets a typed or transcribed instruction. Changes become proposals (never
   * applied here); questions get read-only answers; "undo" is planned from this user's
   * own last change; "approve" only returns what approval would do. Commands that are
   * not applied (not understood, ambiguous, invalid, blocked) are audited.
   */
  async interpretCommand(actor: Actor, batchId: string, input: CommandInput): Promise<ActionOutcome> {
    const interpreter = this.deps.interpreter;
    if (!interpreter) throw new ServiceError("FEATURE_DISABLED", "Command interpretation is turned off on this installation.");
    let text = input.text?.trim() ?? "";
    let via: ChangeVia = "text_command";
    let transcriptionId: string | null = null;
    if (input.transcriptionId) {
      const t = await this.deps.repo.getTranscription(input.transcriptionId);
      if (!t || t.orgId !== actor.orgId) throw new ServiceError("NOT_FOUND", "Transcription not found.");
      text = t.transcript;
      via = "voice";
      transcriptionId = t.id;
    }
    if (!text) throw new ServiceError("VALIDATION_FAILED", "Provide a command text or a transcription.", { fieldErrors: { text: "Required" } });
    if (text.length > 500) throw new ServiceError("VALIDATION_FAILED", "The command is too long.", { fieldErrors: { text: "At most 500 characters" } });

    const batch = await this.requireBatch(actor, batchId);
    // A retried command returns the proposal it already produced (no second interpretation).
    const fp = fingerprint({ text: input.transcriptionId ? null : text, transcriptionId, focusedRowId: input.context?.focusedRowId ?? null });
    if (input.requestId) {
      const existing = await this.deps.repo.findProposalByRequestId(batchId, input.requestId);
      if (existing) {
        if (existing.requestFingerprint !== fp) throw this.keyReused();
        return { status: "proposal_created", proposal: existing, replayed: true };
      }
    }
    if (batch.status !== "in_review" || !batch.review) {
      throw new ServiceError("INVALID_STATE", `Changes are only possible while the document is in review (it is "${batch.status}").`);
    }
    const review = batch.review;
    const context = {
      retailers: review.groups.map((g) => g.retailerName.value ?? g.retailerName.raw ?? "").filter(Boolean),
      products: review.rows.map((r) => ({
        name: r.productName.value ?? r.productName.raw ?? "",
        retailer: review.groups.find((g) => g.id === r.groupId)?.retailerName.value ?? null,
      })),
    };
    if (!this.limiter.take(`interpret:${actor.orgId}:${actor.userId}`)) {
      throw new ServiceError("RATE_LIMITED", "Too many commands. Wait a minute and try again.");
    }
    let interpretation;
    try {
      interpretation = await interpreter.interpret(text, context);
    } catch (error) {
      if (error instanceof InterpreterError) throw new ServiceError("INTERPRETER_FAILED", error.message);
      console.error("interpreter error", error instanceof Error ? error.message : "unknown");
      throw new ServiceError("INTERPRETER_FAILED", "The command could not be interpreted. Edit the field manually instead.");
    }
    const reject = (outcome: string, reason: string) => this.auditRejection(batch, actor, via, text, transcriptionId, input.requestId, outcome, reason);

    switch (interpretation.kind) {
      case "unsupported":
        await reject("unsupported", interpretation.reason);
        return { status: "unsupported", reason: interpretation.reason, transcript: text };
      case "query":
        return { ...this.answer(review, interpretation.query), transcript: text };
      case "task": {
        const reason = "That is a task for all of today's documents. Start it from the assistant on the documents page.";
        await reject("unsupported", reason);
        return { status: "unsupported", reason, transcript: text };
      }
      case "approve": {
        const { issues, proposed } = reviewSummary(batch);
        const blocking = issues.filter((i) => i.severity === "blocking");
        if (!proposed) throw new ServiceError("INVALID_STATE", "This document cannot be approved in its current state.");
        if (!proposed.canConfirm) await reject("approval_blocked", `${blocking.length} problem(s) must be fixed before approval.`);
        const n = proposed.orders.length;
        const message = proposed.canConfirm
          ? `Ready for your approval: this creates ${n} draft order${n === 1 ? "" : "s"} (one per retailer). Nothing is invoiced, posted or charged.`
          : `Not ready to approve: ${blocking.length} problem${blocking.length === 1 ? "" : "s"} must be fixed first.`;
        return { status: "approval_requested", proposed, blocking, message, transcript: text };
      }
      case "undo":
      case "action": {
        let action: Action;
        let notes: string[] = [];
        if (interpretation.kind === "undo") {
          const undo = await this.planUndo(actor, batch);
          if ("reason" in undo) {
            await reject("undo_not_possible", undo.reason);
            return { status: "unsupported", reason: undo.reason, transcript: text };
          }
          action = undo.action;
        } else {
          action = interpretation.action;
          notes = interpretation.notes ?? [];
          if ("product" in action && typeof action.product === "object" && action.product.id === FOCUSED_LINE.id) {
            const focused = input.context?.focusedRowId;
            if (!focused || !review.rows.some((r) => r.id === focused)) {
              const message = "Which product do you mean? Select the line first, or say the product name.";
              await reject("clarification_required", message);
              return { status: "clarification_required", slot: "product", query: "this product", reason: "not_found", candidates: [], message, transcript: text };
            }
            action = { ...action, product: { id: focused } };
          }
        }
        let outcome: ActionOutcome;
        try {
          outcome = await this.previewAction(actor, batchId, action, via, { requestId: input.requestId, transcript: text, transcriptionId, requestFingerprint: fp, notes });
        } catch (error) {
          if (error instanceof ServiceError && (error.code === "VALIDATION_FAILED" || error.code === "REVERT_NOT_POSSIBLE")) await reject("invalid", error.message);
          throw error;
        }
        if (outcome.status === "clarification_required") await reject("clarification_required", outcome.message);
        return outcome;
      }
    }
  }

  /** Read-only answers built from the same validation the review screen shows. */
  private answer(review: NonNullable<Batch["review"]>, query: CommandQuery): Omit<Extract<ActionOutcome, { status: "answer" }>, "transcript"> {
    const issues = validateReview(review);
    const missing = (i: Issue) => i.code.endsWith("_MISSING") || i.code === "UNASSIGNED_ROWS";
    const picked = query === "missing_info" ? issues.filter(missing) : issues.filter((i) => i.rowId || i.code === "UNASSIGNED_ROWS");
    const items = picked.map((i) => ({ message: i.message, severity: i.severity, rowId: i.rowId, groupId: i.groupId, field: i.field }));
    const n = items.length;
    const message =
      query === "missing_info"
        ? n === 0
          ? "Nothing required is missing."
          : `${n} required detail${n === 1 ? " is" : "s are"} missing.`
        : n === 0
          ? "No product lines need review."
          : `${n} item${n === 1 ? " needs" : "s need"} review.`;
    return { status: "answer", query, message, items };
  }

  /**
   * Plans undoing this user's most recent correction on the batch. It never skips back
   * to an older change: if the latest one cannot be undone automatically, it says why.
   */
  private async planUndo(actor: Actor, batch: Batch): Promise<{ action: Action } | { reason: string }> {
    const mine = (await this.deps.repo.listAuditEvents({ batchId: batch.id })).filter((e) => e.actor.userId === actor.userId && UNDOABLE.has(e.action));
    const last = mine[mine.length - 1];
    if (!last) return { reason: "You have not made any change on this document yet, so there is nothing to undo." };
    switch (last.action) {
      case "set_row_field":
      case "set_group_field":
      case "restore_field":
        return { action: { action: "revert_change", audit_event_id: last.id } };
      case "add_row":
        return { action: { action: "remove_order_line", product: { id: last.target!.id } } };
      case "move_row": {
        const from = (last.before as { groupId?: string | null } | null)?.groupId ?? null;
        if (!from) return { reason: `Your last change ("${last.summary}") moved a line out of the unassigned list; assign it manually instead.` };
        return { action: { action: "move_order_line", product: { id: last.target!.id }, to_retailer: { id: from } } };
      }
      default:
        return { reason: `Your last change ("${last.summary}") removed data and cannot be undone automatically. Add the line or retailer again instead.` };
    }
  }

  /** Records a command that did not lead to a change (who, what was said, why). */
  private async auditRejection(batch: Batch, actor: Actor, via: ChangeVia, transcript: string, transcriptionId: string | null, requestId: string | undefined, outcome: string, reason: string) {
    await this.deps.repo.appendAuditEvents([
      this.event(batch, { userId: actor.userId, via }, "command_rejected", `Command not applied (${outcome.replace(/_/g, " ")}): ${reason}`, {
        after: { outcome, reason, transcript, transcriptionId },
        requestId: requestId ?? null,
      }),
    ]);
  }

  // -------------------------------------------------------------------------
  // Approval, reads

  async confirm(actor: Actor, batchId: string, expectedRevision: number): Promise<BatchView> {
    const batch = await this.requireBatch(actor, batchId);
    let result;
    try {
      result = confirmPopulation(batch, expectedRevision, this.now(), this.newId);
    } catch (error) {
      throw this.translate(error);
    }
    if (!result.alreadyPopulated) {
      const orders = result.orders.map((o) => ({ ...o, orgId: orgOf(batch) }));
      const who = { userId: actor.userId, via: "manual" as const };
      const events = [
        ...this.eventsFromEdits(batch, result.batch, who, {}),
        ...orders.map((o) =>
          this.event(result.batch, who, "draft_order_created", `Draft order created for ${o.header.partyName}`, {
            entity: { type: "order", id: o.id },
            after: { partyName: o.header.partyName, lines: o.lines.length, revision: o.batchRevision },
          }),
        ),
      ];
      const saved = await this.deps.repo.saveBatch(result.batch, batch, { orders, events });
      if (!saved) return this.confirmAfterConflict(actor, batchId, expectedRevision);
    }
    return this.view(actor, batchId);
  }

  private async confirmAfterConflict(actor: Actor, batchId: string, expectedRevision: number): Promise<BatchView> {
    const latest = await this.requireBatch(actor, batchId);
    if (latest.status === "populated" && latest.population?.revision === expectedRevision) return this.view(actor, batchId);
    throw new ServiceError("CONFLICT", "This batch changed while you were approving it. Review the latest values and approve again.");
  }

  async view(actor: Actor, batchId: string): Promise<BatchView> {
    const batch = await this.requireBatch(actor, batchId);
    const { issues, proposed } = reviewSummary(batch);
    const orders = batch.population ? await this.deps.repo.getOrders(batch.population.orderIds) : [];
    return { batch, issues, proposed, orders, metrics: batchMetrics(batch), canRetryExtraction: canRetryExtraction(batch, this.now()) };
  }

  extractionInfo(): { provider: string; enabled: boolean; external: boolean } {
    const provider = this.deps.extractor.provider;
    // Only known offline extractors count as free; anything else is treated as external and paid.
    return { provider, enabled: provider !== "disabled", external: !["disabled", "fixture", "synthetic"].includes(provider) };
  }

  list(actor: Actor) {
    return this.deps.repo.listBatches(actor.orgId);
  }

  async document(actor: Actor, batchId: string): Promise<{ bytes: Uint8Array; mimeType: AllowedMimeType }> {
    const batch = await this.requireBatch(actor, batchId);
    return { bytes: await this.deps.storage.get(batch.document.storageKey), mimeType: batch.document.mimeType };
  }

  async audit(actor: Actor, batchId: string): Promise<AuditEvent[]> {
    await this.requireBatch(actor, batchId);
    return this.deps.repo.listAuditEvents({ batchId });
  }

  async order(actor: Actor, orderId: string): Promise<{ order: OrderDraft; audit: AuditEvent[] }> {
    const order = await this.deps.repo.getOrder(orderId);
    if (!order || orgOf(order) !== actor.orgId) throw new ServiceError("NOT_FOUND", "Order not found.");
    const events = await this.deps.repo.listAuditEvents({ batchId: order.batchId });
    // The order's own events plus the review history of the lines it was built from.
    const lineIds = new Set(order.lines.map((l) => l.sourceRowId));
    const audit = events.filter(
      (e) => e.entity.id === order.id || (e.target?.kind === "row" && lineIds.has(e.target.id)) || (e.target?.kind === "group" && e.target.id === order.retailerGroupId),
    );
    return { order, audit };
  }

  // -------------------------------------------------------------------------
  // Internals

  private async requireBatch(actor: Actor | null, batchId: string): Promise<Batch> {
    const batch = await this.deps.repo.getBatch(batchId);
    if (!batch || (actor && orgOf(batch) !== actor.orgId)) throw new ServiceError("NOT_FOUND", "Batch not found.");
    return batch;
  }

  private async requireProposal(actor: Actor, batchId: string, proposalId: string): Promise<Proposal> {
    const proposal = await this.deps.repo.getProposal(proposalId);
    // A proposal is only usable on the batch (and organisation) it was created for.
    if (!proposal || proposal.batchId !== batchId || proposal.orgId !== actor.orgId) throw new ServiceError("NOT_FOUND", "Proposed change not found.");
    return proposal;
  }

  private async assertOpen(proposal: Proposal, batch: Batch): Promise<void> {
    if (proposal.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${proposal.status}.`);
    if (this.now().getTime() > Date.parse(proposal.expiresAt)) {
      const expired: Proposal = { ...proposal, status: "expired", decidedAt: this.now().toISOString() };
      await this.deps.repo.saveProposal(expired, "pending", [this.proposalEvent(batch, SYSTEM_USER, expired, "proposal_expired")]);
      throw new ServiceError("PROPOSAL_CLOSED", "This proposed change expired. Preview it again.");
    }
    if (batch.revision !== proposal.baseRevision || batch.status !== "in_review") {
      const superseded: Proposal = { ...proposal, status: "superseded", decidedAt: this.now().toISOString() };
      await this.deps.repo.saveProposal(superseded, "pending", [this.proposalEvent(batch, SYSTEM_USER, superseded, "proposal_superseded")]);
      throw new ServiceError("STALE_PROPOSAL", "The document changed after this change was proposed. Preview it again.");
    }
  }

  /** Read → pure transition → conditional save with audit events in the same atomic write. */
  private async mutate(
    actor: Actor | null,
    batchId: string,
    transition: (b: Batch) => Batch,
    who: { userId: string; via: ChangeVia },
    opts: { requestId?: string; requestFingerprint?: string; extraction?: ExtractionRecord; extraEvents?: (next: Batch) => AuditEvent[] } = {},
  ): Promise<Batch> {
    const batch = await this.requireBatch(actor, batchId);
    let next: Batch;
    try {
      next = transition(batch);
    } catch (error) {
      throw this.translate(error);
    }
    const events = [...this.eventsFromEdits(batch, next, who, { requestId: opts.requestId, requestFingerprint: opts.requestFingerprint }), ...(opts.extraEvents?.(next) ?? [])];
    const extras: BatchWriteExtras = { events, ...(opts.extraction ? { extraction: opts.extraction } : {}) };
    if (!(await this.deps.repo.saveBatch(next, batch, extras))) {
      throw new ServiceError("CONFLICT", "This batch was changed by another action. Reload and try again.");
    }
    return next;
  }

  /** Converts the domain's new change-log entries into audit events with actor and channel. */
  private eventsFromEdits(
    prev: Batch,
    next: Batch,
    who: { userId: string; via: ChangeVia },
    ids: { requestId?: string | null; requestFingerprint?: string | null; proposalId?: string | null },
  ): AuditEvent[] {
    return next.edits.slice(prev.edits.length).map((entry: EditLogEntry) => {
      const c = entry.change;
      const s = entry.structural;
      const groupField = c && (c.field === "retailerName" || c.field === "deliveryOrInstructions");
      return this.event(next, who, entry.action ?? "change", entry.summary, {
        at: entry.at,
        revision: entry.revision,
        target: c ? { kind: groupField ? "group" : "row", id: c.targetId, field: c.field } : s ? { kind: s.kind, id: s.id } : null,
        before: c?.before ?? s?.before ?? null,
        after: c?.after ?? s?.after ?? null,
        requestId: ids.requestId ?? null,
        requestFingerprint: ids.requestFingerprint ?? null,
        proposalId: ids.proposalId ?? null,
      });
    });
  }

  /** Audit event for a proposal lifecycle step (created / rejected / expired / superseded) — P-020. */
  private proposalEvent(batch: Batch, userId: string, proposal: Proposal, action: string): AuditEvent {
    return this.event(batch, { userId, via: userId === SYSTEM_USER ? "system" : proposal.via }, action, `${action.replace("_", " ")}: ${proposal.preview.summary}`, {
      after: { status: proposal.status, via: proposal.via, transcript: proposal.transcript, transcriptionId: proposal.transcriptionId },
      proposalId: proposal.id,
      requestId: proposal.requestId,
    });
  }

  /** Retention clean-up, at most once per hour per process. */
  private async housekeeping(): Promise<void> {
    const t = this.now().getTime();
    if (t - this.lastPurge < 60 * 60 * 1000) return;
    this.lastPurge = t;
    await this.deps.repo.purge(new Date(t - RETENTION_MS).toISOString()).catch((e) => console.error("purge failed", e instanceof Error ? e.message : "unknown"));
  }

  private event(
    batch: Batch,
    who: { userId: string; via: ChangeVia },
    action: string,
    summary: string,
    extra: Partial<Pick<AuditEvent, "at" | "revision" | "target" | "before" | "after" | "requestId" | "requestFingerprint" | "proposalId" | "entity">>,
  ): AuditEvent {
    return {
      id: this.newId(),
      orgId: orgOf(batch),
      at: extra.at ?? this.now().toISOString(),
      actor: who,
      action,
      entity: extra.entity ?? { type: "batch", id: batch.id },
      batchId: batch.id,
      target: extra.target ?? null,
      before: extra.before ?? null,
      after: extra.after ?? null,
      summary,
      revision: extra.revision ?? batch.revision,
      requestId: extra.requestId ?? null,
      requestFingerprint: extra.requestFingerprint ?? null,
      proposalId: extra.proposalId ?? null,
    };
  }

  private translate(error: unknown): unknown {
    if (error instanceof BatchError) return new ServiceError(error.code, error.message);
    if (error instanceof ReviewOpError) return new ServiceError("INVALID_EDIT", error.message);
    return error;
  }
}

function fieldErrorsOf(error: { issues: { path: PropertyKey[]; message: string; code: string }[] }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.map(String).join(".") || "action";
    out[key] ??= issue.code === "unrecognized_keys" ? `Field not permitted: ${issue.message}` : issue.message;
  }
  return out;
}

export type { Action };
