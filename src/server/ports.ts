import type { ExtractionOutput, ExtractionRecord } from "@/domain/extraction";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import type { AgentTask } from "@/domain/agent";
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
}

/**
 * Persistence. Collections are logically separate (D-025): batches (document +
 * review state), extractions (immutable provider output), orders, auditEvents
 * (append-only), proposals, transcriptions. Every record carries an orgId; the
 * service enforces organisation scoping.
 */
export interface BatchRepository {
  getBatch(id: string): Promise<Batch | null>;
  listBatches(orgId: string): Promise<Batch[]>;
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
  getTranscription(id: string): Promise<Transcription | null>;
  findTranscriptionByRequestId(orgId: string, requestId: string): Promise<Transcription | null>;
  saveTranscription(t: Transcription): Promise<void>;
  getAgentTask(id: string): Promise<AgentTask | null>;
  findAgentTaskByRequestId(orgId: string, userId: string, requestId: string): Promise<AgentTask | null>;
  listAgentTasks(orgId: string, userId: string): Promise<AgentTask[]>;
  /**
   * Inserts a new task only if its owner has no active task (`isActiveTask` at `now`) and no task
   * with the same requestId, in ONE atomic step with its audit events (P1). Refused inserts write
   * nothing. In SQL this is a transaction (or a partial unique index on the owner's active task).
   */
  insertAgentTask(task: AgentTask, events: AuditEvent[], requestId: string | null, now: Date): Promise<{ ok: true } | { ok: false; reason: "active"; activeTaskId: string } | { ok: false; reason: "duplicate_request"; taskId: string }>;
  /**
   * Updates a task only if its stored revision still equals `expectedRevision` (optimistic
   * concurrency). With `now`, it is also refused if the saved task would be active while the
   * owner has ANOTHER active task (one-active-task rule on every write, e.g. a retry, not only
   * on insert). `events` are appended in the same atomic step; a refused save writes nothing.
   */
  saveAgentTask(task: AgentTask, expectedRevision: number, events?: AuditEvent[], now?: Date): Promise<{ ok: true } | { ok: false; reason: "revision" } | { ok: false; reason: "active"; activeTaskId: string }>;
}

export interface ExtractorInput {
  bytes: Uint8Array;
  mimeType: AllowedMimeType;
}

export interface Extractor {
  readonly provider: string;
  readonly model: string | null;
  /** True for canned demo data; the UI must say so prominently. */
  readonly demo: boolean;
  extract(input: ExtractorInput): Promise<ExtractionOutput>;
}

export class ExtractionError extends Error {}
