import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { toExtractionResult, type ExtractionResult, type ReaderKind } from "@/domain/extraction-result";
import type { ExtractionOutput, ExtractionRecord } from "@/domain/extraction";
import type { ClaimedStep, DocumentJob, JobStatus, JobStep, RunnerTick, StepCompletion } from "@/domain/jobs";
import type { Catalogue, CatalogueRecord, LiveDraft, LivePlan } from "@/domain/live-drafts";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import type { AgentTask } from "@/domain/agent";
import type { DemoPassDecision, DemoPassRequest, ProviderLimits, ReservationDecision, ReservationOutcome, ReservationRequest, UsageDay, VoiceKind, VoiceReservationRequest } from "@/domain/reading-quota";
import type { AllowedMimeType, AuditEvent, Batch, OrderDraft } from "@/domain/types";

/** Private document storage (D-012). Implementations must never expose files publicly. */
export interface DocumentStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  /** Removes a stored file (used only to clean up an upload that was refused as a duplicate). */
  delete(key: string): Promise<void>;
}

/** The fields that identify one stored version of a batch. */
export type BatchVersion = Pick<Batch, "revision" | "status" | "updatedAt">;

/** Records written in the same atomic step as a batch change. */
export interface BatchWriteExtras {
  orders?: OrderDraft[];
  events?: AuditEvent[];
  extraction?: ExtractionRecord;
  proposal?: Proposal;
  /**
   * When set, the whole write is refused unless the stored proposal still has this
   * status — so a proposal rejected in the meantime can never be applied (P-015).
   */
  proposalExpectedStatus?: Proposal["status"];
  /**
   * D-120: the document's drafts saved at validation, with the retailer and product records they use, written in the same
   * transaction as the document. Replaces this document's drafts that are not approved; never touches an approved one.
   */
  liveDrafts?: LivePlan;
}

/**
 * Persistence. Collections are logically separate (D-025): batches (document +
 * review state), extractions (immutable provider output), orders, auditEvents
 * (append-only), proposals, transcriptions. Every record carries an orgId; the
 * service enforces organisation scoping.
 */
export interface BatchRepository {
  getBatch(id: string): Promise<Batch | null>;
  /** `edits: false` leaves out each document's change log, for lists that do not show it. */
  listBatches(orgId: string, options?: { edits?: boolean }): Promise<Batch[]>;
  findActiveBySha256(sha256: string, orgId: string): Promise<Batch | null>;
  /**
   * Saves a batch only if its stored revision/status/updatedAt still match `expected`
   * (optimistic concurrency). Returns false on conflict. `extras` are written in the
   * same atomic step, so a batch change and its audit events can never diverge.
   * Inserting a new batch (`expected === null`) is refused when an active batch of the
   * same organisation already has the same document hash (unique constraint, P-017).
   */
  saveBatch(batch: Batch, expected: BatchVersion | null, extras?: BatchWriteExtras): Promise<boolean>;
  getOrders(ids: string[]): Promise<OrderDraft[]>;
  getOrder(id: string): Promise<OrderDraft | null>;
  getExtraction(batchId: string): Promise<ExtractionRecord | null>;
  listAuditEvents(filter: { batchId?: string; entityId?: string }): Promise<AuditEvent[]>;
  findAuditEventByRequestId(batchId: string, requestId: string): Promise<AuditEvent | null>;
  appendAuditEvents(events: AuditEvent[]): Promise<void>;
  getProposal(id: string): Promise<Proposal | null>;
  /** All proposals of one document (any status), oldest first. */
  listProposals(batchId: string): Promise<Proposal[]>;
  findProposalByRequestId(batchId: string, requestId: string): Promise<Proposal | null>;
  /**
   * Inserts or updates a proposal; with `expectedStatus`, updates only if the stored status
   * still matches. `events` are appended in the same atomic step.
   */
  saveProposal(proposal: Proposal, expectedStatus?: Proposal["status"], events?: AuditEvent[]): Promise<boolean>;
  getClarification(id: string): Promise<Clarification | null>;
  /** Inserts or updates a clarification; with `expectedStatus`, updates only if the stored status still matches. */
  saveClarification(clarification: Clarification, expectedStatus?: Clarification["status"], events?: AuditEvent[]): Promise<boolean>;
  /** Retention: deletes transcriptions, clarifications and proposals created before `before`. */
  purge(before: string): Promise<{ proposals: number; transcriptions: number; clarifications: number }>;
  /**
   * Paid provider use by one organisation since a time (D-065 demo quotas), counted from records that already
   * exist: readings that completed or failed, readings in progress, and transcriptions. Read-only.
   */
  countPaidUsageSince(orgId: string, since: string): Promise<{ readings: number; transcriptions: number }>;
  /**
   * The only way to paid reading (D-084). In ONE atomic step, serialised across every server instance: counts the
   * recent attempts, decides, and on ok stores the reservation. Two simultaneous calls can never both take the last slot.
   */
  reserveReading(request: ReservationRequest): Promise<ReservationDecision>;
  /** The same decision without reserving anything (`batchId: null`), to refuse an upload before it is stored. */
  readingCapacity(request: Omit<ReservationRequest, "batchId" | "id" | "userId">): Promise<ReservationDecision>;
  /** The hard cap on real provider requests: atomically decides and records ONE request, before it is sent. */
  reserveProviderCall(call: ProviderCallRequest): Promise<ReservationDecision>;
  /** The tokens the provider reported for a request it answered. */
  recordProviderUsage(callId: string, usage: ProviderTokens): Promise<void>;
  /** Counts a refused request for the usage report. Counts only. */
  recordReadingBlock(block: { day: string; scope: string; window: string; demo: boolean }): Promise<void>;
  /** Atomically checks the pass limits and stores the pass. A challenge can only ever be spent once. */
  issueDemoPass(request: DemoPassRequest): Promise<DemoPassDecision>;
  /** Paid voice, D-086: the same atomic step as reading, under its own lock. */
  reserveVoice(request: VoiceReservationRequest): Promise<ReservationDecision>;
  reserveVoiceCall(call: Omit<ProviderCallRequest, "attempt"> & { kind: VoiceKind }): Promise<ReservationDecision>;
  settleVoice(id: string, outcome: ReservationOutcome, at: string): Promise<void>;
  /** Daily usage since a date, newest first: counts only. */
  readingUsage(since: string): Promise<UsageDay[]>;
  /** Records how an attempt ended. Settling twice changes nothing. */
  settleReading(id: string, outcome: ReservationOutcome, at: string): Promise<void>;
  getTranscription(id: string): Promise<Transcription | null>;
  findTranscriptionByRequestId(orgId: string, requestId: string): Promise<Transcription | null>;
  saveTranscription(t: Transcription): Promise<void>;
  getAgentTask(id: string): Promise<AgentTask | null>;
  findAgentTaskByRequestId(orgId: string, userId: string, requestId: string): Promise<AgentTask | null>;
  listAgentTasks(orgId: string, userId: string): Promise<AgentTask[]>;
  /**
   * D-144: agent tasks that follow document jobs in this environment (`following.scope`), oldest first, for the
   * scheduler to advance — of every organisation (the scheduler is the server's own worker; each task is then advanced
   * as its own owner, through the same organisation-scoped service).
   */
  listFollowingAgentTasks(scope: string, limit: number): Promise<AgentTask[]>;
  /**
   * Inserts a new task only if its owner has no active task (`isActiveTask` at `now`) and no task
   * with the same requestId, in ONE atomic step with its audit events (P1). Refused inserts write
   * nothing. In SQL this is a transaction (or a partial unique index on the owner's active task).
   */
  // Document jobs (D-117). Every write that belongs to a step is conditional on the worker's claim id.
  /**
   * Stores a new job with its first step. Refused while the document has another active job, unless that job is named
   * in `supersede` (the document was claimed again because the job had stopped): it is then marked superseded in the
   * same transaction.
   */
  createJob(job: DocumentJob, first: JobStep, supersede?: string): Promise<{ ok: true } | { ok: false; reason: "active"; activeJobId: string }>;
  getJob(id: string): Promise<{ job: DocumentJob; steps: JobStep[] } | null>;
  /** The document's jobs, newest first, only within `orgId`. */
  listJobs(orgId: string, batchId: string): Promise<{ job: DocumentJob; steps: JobStep[] }[]>;
  /**
   * Claims one step that is due (pending and due, or running with an expired lease) of an active job, optionally only of
   * one job or one document: a new claim id, a fresh lease and the next attempt, atomically. Null when nothing is due.
   */
  claimStep(filter: { jobId?: string; batchId?: string; scope?: string }, claimId: string, now: Date, leaseMs: number): Promise<ClaimedStep | null>;
  /** Extends the lease while the worker still holds the claim. False: the claim was lost; stop. */
  renewStepLease(stepId: string, claimId: string, until: string): Promise<boolean>;
  /** Ends the worker's attempt (and possibly the job, or adds the next step) atomically, only while it holds the claim. */
  completeStep(stepId: string, claimId: string, completion: StepCompletion, now: Date): Promise<boolean>;
  /** D-120: the organisation's retailer and product records and the aliases a person confirmed. */
  getCatalogue(orgId: string): Promise<Catalogue>;
  /** D-120: drafts saved at validation (every state), newest first, only within `orgId`; optionally one document's. */
  listLiveDrafts(orgId: string, filter?: { batchId?: string }): Promise<LiveDraft[]>;
  /** D-120: the organisation's retailer records, newest activity first. */
  listRetailerRecords(orgId: string): Promise<(CatalogueRecord & { createdAt: string; updatedAt: string })[]>;
  /** Records one scheduler run (D-118). */
  recordRunnerTick(tick: RunnerTick): Promise<void>;
  /** Deletes the record of scheduler runs that started before `before`; returns how many. */
  purgeRunnerTicks(before: string): Promise<number>;
  /** The most recent scheduler runs, newest first. */
  listRunnerTicks(limit: number): Promise<RunnerTick[]>;
  /** D-133: this environment's jobs created since `since` (newest first, at most `limit`), with their steps, for metrics. */
  listRecentJobs(scope: string, since: string, limit: number): Promise<{ job: DocumentJob; steps: JobStep[] }[]>;
  /** D-129: the queue of this environment's active jobs, counts only: due steps (and the oldest), running, expired leases, queued jobs. */
  jobQueueStats(scope: string, now: Date): Promise<{ dueSteps: number; oldestDueAt: string | null; runningSteps: number; expiredLeases: number; queuedJobs: number; oldestQueuedAt: string | null }>;
  /** Moves an active job to an end state (cancelled, superseded); its unfinished steps are cancelled. */
  endJob(jobId: string, to: Extract<JobStatus, "cancelled" | "superseded" | "failed">, now: Date, failureCategory?: DocumentJob["failureCategory"]): Promise<boolean>;
  insertAgentTask(task: AgentTask, events: AuditEvent[], requestId: string | null, now: Date): Promise<{ ok: true } | { ok: false; reason: "active"; activeTaskId: string } | { ok: false; reason: "duplicate_request"; taskId: string }>;
  /**
   * Updates a task only if its stored revision still equals `expectedRevision` (optimistic
   * concurrency). With `now`, it is also refused if the saved task would be active while the
   * owner has ANOTHER active task (one-active-task rule on every write, e.g. a retry, not only
   * on insert). `events` are appended in the same atomic step; a refused save writes nothing.
   */
  saveAgentTask(task: AgentTask, expectedRevision: number, events?: AuditEvent[], now?: Date): Promise<{ ok: true } | { ok: false; reason: "revision" } | { ok: false; reason: "active"; activeTaskId: string }>;
}

export interface ProviderCallRequest {
  id: string;
  reservationId: string;
  attempt: number;
  now: Date;
  limits: ProviderLimits;
}

export interface ProviderTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface ExtractorInput {
  bytes: Uint8Array;
  mimeType: AllowedMimeType;
  /**
   * Must be awaited immediately before EVERY request to a paid provider, retries included (D-085). Throws
   * ProviderCallRefused when the request may not be sent; the adapter then stops without sending it.
   */
  beforeRequest?: (attempt: number) => Promise<void>;
  /** The provider's own token counts for the request just answered. */
  onUsage?: (usage: ProviderTokens) => void | Promise<void>;
  /** Every request this reading sent or was refused, once the reading ends (succeeded or not), for the audit trail (D-114). */
  onAttempts?: (attempts: ProviderAttemptRecord[]) => void;
}

/**
 * One request of a reading, as kept in the audit trail (D-114). Safe to store and show: status codes, timings and waits
 * only; never the key, the document, the request or the provider's message text.
 */
export interface ProviderAttemptRecord {
  n: number;
  /** Seconds after the reading started. */
  startedSeconds: number;
  seconds: number;
  /** `refused`: the request was not sent (no permission under the reading limits). */
  outcome: "answered" | "error" | "timed_out" | "refused";
  /** Why this request failed (D-119); null for the answered one. */
  category: ExtractionFailureCategory | null;
  /** The reader this request went to, when a reading used more than one (D-119 fallback). */
  provider?: string;
  httpStatus: number | null;
  /** The provider's status name, e.g. UNAVAILABLE, RESOURCE_EXHAUSTED. */
  providerStatus: string | null;
  /** What the error response's body was (never its text): google_error, json_other, html, text or empty. */
  bodyKind: "google_error" | "json_other" | "html" | "text" | "empty" | null;
  /** For failures without an HTTP answer: the error class and system codes (e.g. UND_ERR_CONNECT_TIMEOUT). */
  errorName: string | null;
  causeCodes: string[];
  /** What the provider asked us to wait (Retry-After or its own retry delay), in seconds. */
  retryAfterSeconds: number | null;
  /** How long we waited before the next request (null: there was none). */
  waitSeconds: number | null;
  /** Why no further request was sent after this one, when it failed. */
  stopReason: string | null;
  /** The model the provider said answered, when it says (it can differ from the one asked for, e.g. a retired alias). */
  servedModel: string | null;
  tokens: ProviderTokens | null;
  /** D-137: billed units of a per-unit reader (Cloud Vision: one per image or PDF page), on the answered request. */
  units?: number | null;
}

export interface Extractor {
  readonly provider: string;
  readonly model: string | null;
  /** True for canned demo data; the UI must say so prominently. */
  readonly demo: boolean;
  /** The adapter awaits `beforeRequest` itself before each request. Otherwise the service does, once, before calling it. */
  readonly gatesRequests?: boolean;
  extract(input: ExtractorInput): Promise<ExtractionOutput>;
}

/**
 * Any reader of documents, as the orchestration sees it (D-116): Gemini today through `readerFromExtractor`, the OCR
 * fallback later (an OCR provider plus deterministic structuring rules). Every reader gets the same input, including the
 * reservation hooks for paid requests, and returns the same versioned `ExtractionResult`; failures are `ExtractionError`s
 * with a category.
 */
export interface DocumentReader {
  readonly kind: ReaderKind;
  readonly provider: string;
  readonly model: string | null;
  readonly demo: boolean;
  readonly gatesRequests?: boolean;
  read(input: ExtractorInput): Promise<ExtractionResult>;
}

/**
 * Today's extractors as `DocumentReader`s, without changing what they do: the answer is the extractor's, wrapped with
 * who read it, the model that answered and the attempts (D-114).
 */
export function readerFromExtractor(extractor: Extractor): DocumentReader {
  return {
    kind: "multimodal_model",
    provider: extractor.provider,
    model: extractor.model,
    demo: extractor.demo,
    gatesRequests: extractor.gatesRequests,
    async read(input) {
      let attempts: ProviderAttemptRecord[] = [];
      const output = await extractor.extract({
        ...input,
        onAttempts: (a) => {
          attempts = a;
          input.onAttempts?.(a);
        },
      });
      const servedModel = attempts.find((a) => a.servedModel)?.servedModel ?? null;
      return toExtractionResult(output, { kind: "multimodal_model", provider: extractor.provider, model: extractor.model, servedModel }, attempts);
    },
  };
}

/**
 * A reading that ended without a usable answer. The message is what the person sees (unchanged); the category says why,
 * for the audit trail and, from the job runner on, for deciding whether to wait, fall back or stop (D-116).
 */
export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly category: ExtractionFailureCategory = "unknown",
  ) {
    super(message);
  }
}
/** A request was refused before it was sent. Nothing reached the provider for this attempt. */
export class ProviderCallRefused extends ExtractionError {
  constructor(message: string, category: Extract<ExtractionFailureCategory, "limit_refused" | "limits_unavailable"> = "limit_refused") {
    super(message, category);
  }
}
