import { createHash } from "node:crypto";
import { ActionSchema, describeAction, planAction, resolveLine, resolveRetailer, withChosenTarget, type Action, type Clarification, type DataAction, type Proposal, type Transcription } from "@/domain/actions";
import {
  BatchError,
  applyEdit,
  batchMetrics,
  cancelBatch,
  canRetryExtraction,
  completeExtraction,
  confirmPopulation,
  documentSummary,
  failExtraction,
  markReadingStage,
  markReadingAlive,
  newBatch,
  reviewSummary,
  startExtraction,
  startManualReview,
  countCorrections,
} from "@/domain/batch";
import { ExtractionRejectedError, toReviewState, type ExtractionRecord } from "@/domain/extraction";
import { checkExtractionResult, type ExtractionResult } from "@/domain/extraction-result";
import { estimateCost, estimateUnitCost } from "@/domain/provider-prices";
import { injectedFaultReader, testFaultFor } from "./extractors/test-faults";
import { progressEvents, type ProgressEvent } from "@/domain/progress-events";
import { answerProgressQuestion, classifyQuestion, type ProgressAnswer } from "@/domain/progress-questions";
import { narrationLang } from "@/domain/narration";
import { consolidate, identifyRetailer, recogniseProducts, type ConsolidationSummary, type ProductFindings, type RetailerFinding } from "@/domain/section-agents";
import { clearedPlan, planLiveDrafts, type LiveDraft, type LivePlan } from "@/domain/live-drafts";
import { ACTIVE_JOB_STATUSES, JOB_POLICY_VERSION, jobSummary, newStep, type ClaimedStep, type DocumentJob, type JobStep, type JobSummary, type RunnerTick, type StepCompletion } from "@/domain/jobs";
import { JobRunner, type JobRunnerTimings } from "./jobs/runner";
import { JobDispatcher, type DispatchLimits, type SchedulerHealth } from "./jobs/dispatcher";
import type { JobMetrics } from "@/domain/job-metrics";
import { FAILURE_POLICY, type ExtractionFailureCategory } from "@/domain/extraction-failure";
import type { DemoPassDecision, ReadingLimits, ReservationDecision, ReservationOutcome, UsageDay, VoiceKind } from "@/domain/reading-quota";
import { compareAfterAnswer, integrationContext, understandDocument, type IntegrationContext, type PlacementChoice } from "@/domain/integration";
import { suggestByVariant } from "@/domain/spoken-variants";
import { NOT_SAVED } from "./voice/codemix";
import { doubtQuestion, matchOffered, mergeAlternatives, soundAlikeNumbers } from "./voice/number-doubt";
import type { Carry, Missing } from "./voice/understand";
import { detectLanguage, type LanguageContext, type ReplyLanguage } from "./voice/language";
import { UPLOADABLE_TYPES, parseUploadIntent, type UploadDocumentType } from "@/domain/upload-intent";
import { parseDocumentDate, safeTimeZone } from "@/domain/document-date";
import { wordSimilarity } from "@/domain/names";
import { voiceUploadLang, voiceUploadText, type VoiceUploadLang } from "@/domain/voice-upload-messages";
import { issueUploadAction, verifyUploadAction, type UploadActionClaims } from "./voice-upload";
import { answerText, appliedText, approvalText, askText, clarifyText, completionSpoken, confirmText, declinedText, factsOf, navigateText, notOfferedText, refusalText, readySpoken, reply as replyIn, whichQuantitySpoken, workingText, type Reply } from "./voice/replies";
import type { ProposedAction } from "@/domain/orders";
import { retailerKey, summariseRetailers, unplacedGroupIds, type RetailerSummary } from "@/domain/retailers";
import { canonicalRetailerName, isMcpReview, keepConfirmedRetailers, mcpExtractionOutput, mcpInvoiceDate } from "@/server/mcp/place";
import { validateReview } from "@/domain/validation";
import { DESTRUCTIVE_OPS, ReviewOpError, applyReviewOp, describeConfirmation, type AnyOp, type ReviewOp } from "@/domain/review";
import type { Actor, AllowedMimeType, AuditEvent, Batch, ChangeVia, EditLogEntry, FieldSnapshot, Issue, OrderDraft, ProductRow, ReadingStage, ReviewState } from "@/domain/types";
import { MAX_IMAGE_BYTES, MAX_PDF_BYTES, tooLargeMessage } from "@/domain/upload";
import { latestRetailerDocument } from "@/domain/opening";
import { LEGACY_ORG_ID } from "./adapters/local";
import { newChallenge, newPass, verifySolution } from "./demo-pass";
import { inspectDocument } from "./document-limits";
import { fallbackReader } from "./extractors/fallback";
import { ExtractionError, ProviderCallRefused, readerFromExtractor, type DocumentReader, type BatchRepository, type BatchWriteExtras, type DocumentStorage, type Extractor, type ProviderAttemptRecord, type ProviderTokens } from "./ports";
import {
  FOCUSED_LINE,
  InterpreterError,
  MAX_AUDIO_BYTES,
  MAX_SPEECH_TEXT,
  type TextToSpeech,
  MAX_AUDIO_SECONDS,
  SPEECH_LANGUAGES,
  SpeechError,
  biasVocabulary,
  sniffAudio,
  wavDurationSeconds,
  type CommandInterpreter,
  type CommandQuery,
  type Interpretation,
  type NavigationTarget,
  type SpeechLanguage,
  type SpeechToText,
} from "./voice/ports";

export type ServiceErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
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
  | "CLARIFICATION_CLOSED"
  | "STALE_CLARIFICATION"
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
  /** Reading a document would call a paid external service and the employee has not confirmed that. */
  | "PAID_CONFIRMATION_REQUIRED"
  | "IDEMPOTENCY_KEY_REUSED"
  | "RATE_LIMITED"
  /** A safeguard could not be checked, so nothing was sent to a paid provider (fail closed, D-084). */
  | "SERVICE_UNAVAILABLE"
  /** A demo visitor needs a pass before paid reading; the browser gets one by itself (D-085). */
  | "DEMO_PASS_REQUIRED"
  /** The document is outside what may be sent to a paid reader (D-085). */
  | "DOCUMENT_NOT_ACCEPTED"
  | "BAD_REQUEST"
  /** D-152: a voice upload action that expired, or that is not genuine. */
  | "ACTION_EXPIRED"
  | "ACTION_INVALID"
  /** D-153: a payment or product invoice found by voice: not uploaded into the retailer sales-document workflow. */
  | "DOCUMENT_TYPE_NOT_PROCESSED"
  | BatchError["code"];

export class ServiceError extends Error {
  constructor(public code: ServiceErrorCode, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

/** Upload limits live in the shared domain module so the browser checks the same values. */
export { MAX_IMAGE_BYTES, MAX_PDF_BYTES };
/** Proposals not confirmed within this time expire and must be previewed again. */
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
/** How long a clarification question can be answered (same window as a proposal). */
export const CLARIFICATION_TTL_MS = PROPOSAL_TTL_MS;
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
/** D-065 defaults: at most this many paid Gemini readings per demo organisation per 24 h. Demo voice has no workspace-wide daily cap (D-089). */
export const DEFAULT_DEMO_LIMITS = { readingsPerDay: 20, readingsPerMinute: 2 };
/** D-066 defaults for every signed-in organisation: a ceiling against runaway cost, well above a pilot's daily use. */
export const DEFAULT_ORG_LIMITS = { readingsPerDay: 200 };

/**
 * D-084 defaults for paid document reading, counted per attempt in the database. One attempt is at most
 * GEMINI_MAX_ATTEMPTS provider requests. Override with READING_* and DEMO_* variables (see container.ts).
 */
export const DEFAULT_READING_LIMITS = {
  global: { perDay: 200, perMinute: 12, concurrent: 4 },
  /** Requests really sent to the provider, the hard ceiling: 200 readings plus room for 40 retries. */
  provider: { perDay: 240, perMinute: 15, tokensPerDay: 3_000_000 },
  demo: { perDay: 20, perMinute: 2, concurrent: 1 },
  /** One demo browser (its pass). */
  demoVisitor: { perDay: 3, perMinute: 1 },
  /** One network: wider than a visitor, because an office shares one address. */
  demoNetwork: { perDay: 6, perMinute: 2 },
  demoPass: { perDay: 40, perNetworkPerDay: 6, difficulty: 17 },
  documents: {
    signedIn: { maxPdfBytes: 4 * 1024 * 1024, maxPdfPages: 20, maxPdfContentBytes: 1024 * 1024, maxImagePixels: 50_000_000 },
    demo: { maxPdfBytes: 2 * 1024 * 1024, maxPdfPages: 3, maxPdfContentBytes: 200 * 1024, maxImagePixels: 25_000_000 },
  },
  organisation: { perDay: 200, perMinute: 10, concurrent: 3 },
  user: { perDay: 100, perMinute: 6 },
  document: { perDay: 3 },
};
export type ReadingLimitsConfig = typeof DEFAULT_READING_LIMITS;

/**
 * D-086 defaults for paid voice, counted per request in the database. `calls` is the hard cap on requests really sent
 * to Gnani. Only the whole service has a daily cap (D-108): no visitor, network, user or organisation has a daily
 * allowance of its own (D-089 removed the demo's). Each is still held by its per-minute and concurrent limits.
 */
const voiceDefaults = (callsPerDay: number) => ({
  calls: { perDay: callsPerDay, perMinute: 90, tokensPerDay: Number.MAX_SAFE_INTEGER },
  global: { perDay: 1500, perMinute: 60, concurrent: 10 },
  organisation: { perMinute: 30, concurrent: 5 },
  user: { perMinute: 20 },
  demo: { perMinute: 6, concurrent: 2 },
  demoVisitor: { perMinute: 4 },
  demoNetwork: { perMinute: 6 },
});
export const DEFAULT_VOICE_LIMITS = { transcribe: voiceDefaults(1500), speak: voiceDefaults(1800) };
/** No daily allowance at this level (D-108): the per-minute, concurrent and global limits still apply. */
const NO_DAILY_LIMIT = Number.MAX_SAFE_INTEGER;
export type VoiceLimitsConfig = typeof DEFAULT_VOICE_LIMITS;
const VOICE_LEASE_MS = 2 * 60 * 1000;
/** A reading abandoned by a dead server frees its slot after this. Longer than the provider time limit, retries included. */
export const READING_LEASE_MS = 5 * 60 * 1000;
/** A reading's outcome is saved up to this many times (D-115), waiting in between: brief trouble, not an outage. */
export const READING_SAVE_ATTEMPTS = 3;
/** D-137: failures that are the setup's, not the provider's availability: never handed to the fallback; alerted. */
export const CONFIGURATION_FAULTS: ReadonlySet<ExtractionFailureCategory> = new Set(["credentials", "model_unavailable", "not_configured"]);
/** D-123: more retailer sections than this on one slip: saved as read, without the section agents. */
export const MAX_SECTION_AGENTS = 20;
/** D-131: how long one job's section checks share the organisation's records on one server. */
export const SECTION_RECORDS_TTL_MS = 60_000;
/** D-128: a queued reading is tried again no sooner than this, growing per wait up to QUEUE_MAX_BACKOFF_MS. */
export const QUEUE_MIN_WAIT_MS = 5_000;
export const QUEUE_MAX_BACKOFF_MS = 60_000;
/** D-128: a reading waits in the queue at most this long, then ends as refused (with the reason), never silently. */
export const QUEUE_MAX_WAIT_MS = 30 * 60 * 1000;
/** D-128: limits that free up by themselves within minutes; a daily or token cap does not. */
export function isTemporaryRefusal(d: Extract<ReservationDecision, { ok: false }>): boolean {
  return d.window === "concurrent" || d.window === "minute";
}
/**
 * D-128: what a NEW reading may queue for. The document's own concurrency limit at the start means it is already being
 * read (another reservation holds it): refused as "already being read", as before, never queued behind itself.
 */
export function queueableAtStart(d: Extract<ReservationDecision, { ok: false }>): boolean {
  return isTemporaryRefusal(d) && d.scope !== "document";
}
/** D-124: a reading's job and drafts are looked up for its progress events until this long after it ended. */
export const PROGRESS_WINDOW_MS = 10 * 60 * 1000;
export const READING_SAVE_BACKOFF_MS = [1000, 3000] as const;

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

/** One document's screen, in one answer (D-087). */
export interface WorkspaceData {
  view: BatchView;
  proposals: Proposal[];
  closed: Proposal[];
  events: AuditEvent[];
}

export interface BatchView {
  batch: Batch;
  issues: Issue[];
  proposed: ProposedAction | null;
  orders: OrderDraft[];
  metrics: ReturnType<typeof batchMetrics>;
  /** True when "Retry extraction" is allowed (failed, or stuck longer than EXTRACTION_STALE_MS). */
  canRetryExtraction: boolean;
  /**
   * D-124: what has happened to the document's current reading, from stored state only (progress-events.ts): the
   * processing timeline shows it and, from V2, the narration speaks it. Empty for a document never read.
   */
  progress: ProgressEvent[];
  /**
   * 2026-11-23: how the current reading ran. "agents": as an orchestration job, whose recorded steps `progress` holds
   * (also long after the reading, so a reload or an older document shows what the agents really did). "legacy": read by
   * the single-request reader, with no job and no agent steps. null: not read yet, or not known (the job lookup failed).
   */
  workflow: "agents" | "legacy" | null;
  /** True while the reading is under way or just ended (PROGRESS_WINDOW_MS): only then is `progress` news to announce. */
  progressLive: boolean;
}

/**
 * Machine-readable result of previewing or interpreting a change or command. A spoken or typed command's result also
 * carries the language it was given in and the assistant's reply in that language (D-082); neither changes the result.
 */
export type ActionOutcome = ActionOutcomeBase & { language?: LanguageContext; reply?: Reply };
/** D-156: what a document's command route answers: a change, a question … or a voice upload or search. */
export type DocumentCommandOutcome = ActionOutcome | VoiceUploadOutcome;

/**
 * D-152…D-156: a voice upload or search, answered from ANY voice entry point (the Documents assistant, the Voice
 * Assistant, a Retailer page's assistant): the page runs the discovery in its own panel.
 */
export type VoiceUploadOutcome =
  /**
   * D-152: "upload a retailer invoice from my computer". The page asks the person to choose the file (their own click
   * opens the picker) and sends it with `action.token` through the ordinary upload route. Nothing was uploaded yet.
   */
  | {
      status: "upload_requested";
      action: UploadActionClaims & { token: string };
      reply: { text: string; lang: VoiceUploadLang };
      /** D-153: this organisation's own retailer names, for names in file names (matched in the browser only). */
      retailerHints: string[];
      transcript: string;
    }
  /** D-152: an upload command whose document type is missing, contradictory or not readable here: asked, not guessed. */
  | { status: "upload_clarification"; about?: "type" | "date"; options: UploadDocumentType[]; reply: { text: string; lang: VoiceUploadLang }; transcript: string };
type ActionOutcomeBase =
  | { status: "proposal_created"; proposal: Proposal; replayed?: boolean; carry?: Carry }
  /** Applied at once (voice-first, D-079): every part was clear. Audited like a confirmed proposal; undo works the same. */
  | { status: "applied"; proposal: Proposal; view: BatchView; transcript: string | null; replayed?: boolean; carry?: Carry }
  /**
   * One part of a change is missing or unclear (D-079): the question is about exactly that part. `options` are the
   * numbers to choose from when the number itself is in doubt; `carry` is sent back with the answer.
   */
  | {
      status: "ask";
      missing: Missing;
      message: string;
      options?: string[];
      carry: Carry;
      transcript: string | null;
      /** The quantity of one known line is one of exactly two numbers: the screen offers them as the only choices (D-096). */
      chooseQuantity?: boolean;
      /** A spoken answer to those choices settled nothing; they stay open. */
      notOffered?: boolean;
      /** The line that question is about, as stored, when the words heard name exactly one. */
      quantityFor?: string;
    }
  | {
      status: "clarification_required";
      slot: "retailer" | "product" | "to_retailer";
      query: string;
      reason: "ambiguous" | "not_found";
      candidates: { id: string; label: string }[];
      message: string;
      transcript: string | null;
      /** What was understood, in plain words (OPEN-Q44). */
      understood: string;
      /** The understood action, for display only; the server keeps its own copy. */
      action: DataAction;
      /** Answer with POST …/clarifications/:id/resolve { candidateId }. Null when there is nothing to choose from (not found). */
      clarificationId: string | null;
      expiresAt: string | null;
      /** What the command was about, sent back with a spoken answer (D-079). */
      carry?: Carry;
    }
  | { status: "unsupported"; reason: string; transcript: string | null }
  /** Read-only answer to a question ("what needs review?"); nothing was changed. */
  | {
      status: "answer";
      query: CommandQuery;
      message: string;
      items: { message: string; severity: Issue["severity"]; rowId?: string; groupId?: string; field?: string }[];
      /** For "summary" / "quantities_by_retailer": one entry per retailer table, exactly as stored (D-067). */
      table?: AnswerTable;
      transcript: string | null;
    }
  /**
   * "Approve this order": nothing is approved. The employee must approve through the
   * normal approval step (POST /confirm with `proposed.revision`), after reading this.
   */
  | { status: "approval_requested"; proposed: ProposedAction; blocking: Issue[]; message: string; transcript: string | null }
  /** Go to a screen (no data read or changed); the page navigates. */
  | { status: "navigate"; to: NavigationTarget; retailer?: string; transcript: string | null }
  /** "Read this document" for a document that is not read yet: reading is OFFERED; the employee starts it (D-045). */
  | { status: "read_offered"; batchId: string; documentName: string; transcript: string | null };

/** Command input: typed text or a transcription, plus what the employee has selected on screen. */
export interface TranscribeInput {
  audio: Uint8Array;
  language?: string;
  requestId?: string;
  /** Optional open document: its retailer/product names are sent as recognition hints. */
  batchId?: string;
}

/** A command from Upload, Documents or a document not yet in review (D-046). */
/**
 * D-153: the organisation's retailer record a spoken name means: every distinctive word of one side found in the
 * other ("sharma general store" ↔ "Sharma General Store"; "gupta" ↔ "Gupta Traders"). Only one such record, else none.
 */
export function matchRetailerName(said: string, names: string[]): string | null {
  return resolveRetailerName(said, names)?.name ?? null;
}

/**
 * D-156/D-157: the organisation's retailer record a spoken name means, and how sure that is.
 *   exact    — the same words (any order; plural "s" ignored);
 *   contains — a shorter form said ("Gupta" for "Gupta Traders"): every word said is in exactly one record;
 *   similar  — Gnani's spelling of a name ("sarma general stor" → "Sharma General Store"): every word on BOTH sides
 *              alike (phonetic, close spelling or a prefix), in exactly one record. Generic words count: "Sharma
 *              General Store" is never "Sharma Kirana Store". The reply then says what was heard (never silent).
 * More than one candidate, or none: null (the name is used as said).
 */
export function resolveRetailerName(said: string, names: string[]): { name: string; how: "exact" | "contains" | "similar" } | null {
  const words = (n: string) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
  const s = words(said);
  if (!s.length) return null;
  const unique = [...new Set(names)];
  const key = (w: string[]) => [...w].sort().join(" ");
  const exact = unique.filter((n) => key(words(n)) === key(s));
  if (exact.length) return new Set(exact.map((n) => key(words(n)))).size === 1 ? { name: exact[0], how: "exact" } : null;
  const containing = unique.filter((n) => s.every((w) => words(n).includes(w)));
  if (containing.length === 1) return { name: containing[0], how: "contains" };
  if (containing.length > 1) return null;
  const alike = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) || wordSimilarity(a, b) >= 0.75;
  const similar = unique.filter((n) => {
    const w = words(n);
    return w.length === s.length && s.every((x) => w.some((y) => alike(x, y))) && w.every((y) => s.some((x) => alike(x, y)));
  });
  return similar.length === 1 ? { name: similar[0], how: "similar" } : null;
}

/** D-153: the file a voice upload chose, as the audit keeps it (never a path). */
export interface VoiceSelectedFile {
  how: "found" | "picked";
  folderKind: "downloads" | "documents" | "other" | null;
  size: number;
  type: string;
  lastModified: number;
}
/** D-153: the search intent of a voice upload action, for the audit. */
function voiceSearchOf(v: UploadActionClaims) {
  const c = v.criteria;
  return { mode: c.mode, date: c.date ? { from: c.date.from, to: c.date.to, phrase: c.date.phrase } : null, retailer: c.retailer ?? null, retailerKnown: c.retailerKnown ?? false, folder: c.folder ?? null, searched: c.discover ?? false };
}

/** D-152: a refused voice upload action, explained. */
function uploadActionRefusal(code: "ACTION_INVALID" | "ACTION_EXPIRED" | "FORBIDDEN"): ServiceError {
  if (code === "ACTION_EXPIRED") return new ServiceError("ACTION_EXPIRED", "This upload request has expired. Say the command again to choose the file.");
  if (code === "FORBIDDEN") return new ServiceError("FORBIDDEN", "This upload request belongs to someone else.");
  return new ServiceError("ACTION_INVALID", "This upload request is not valid. Say the command again to choose the file.");
}

/** D-152: what the page reports about a voice upload action. */
export type UploadActionEvent = "picker_opened" | "file_selected" | "cancelled" | "timed_out" | "folder_access_requested" | "folder_access_granted" | "folder_access_denied" | "search_completed" | "candidate_confirmed" | "candidate_rejected" | "fallback_picker";
/** D-153: why a found file was offered, from a fixed list (stored with the upload's audit entry; no names). */
export const DISCOVERY_LABELS = ["type_words", "retailer_name", "filename_date", "content_date", "pdf_created_date", "modified_date", "near_date", "other_type_words", "content_type_words", "asked_retailer", "other_retailer"] as const;
export type UploadSearchSummary = { folders: number; filesVisited: number; candidates: number; decision: "one" | "several" | "none"; truncated: boolean };

export interface WorkspaceCommandInput {
  text?: string;
  transcriptionId?: string;
  requestId?: string;
  /** The document on screen, if any; with `focusedRowId` when it is in review. */
  context?: { batchId?: string; focusedRowId?: string; conversationId?: string; timeZone?: string };
}

/** Everything the per-document flow can answer, plus workspace-only outcomes. None of these changed data. */
export type WorkspaceOutcome =
  | DocumentCommandOutcome
  /** The agent's multi-document task: the page starts it through the agent (same words / transcription). */
  | { status: "agent_task"; transcript: string; transcriptionId: string | null }
  /** The command needs a document as its target and none is open: the employee must choose one (nothing guessed). */
  | { status: "needs_document"; message: string; transcript: string }
  /** A plain answer about the current document's state; nothing to do. */
  | { status: "info"; message: string; transcript: string };

/** A read-only table answer: each retailer with its lines, or its totals per unit (D-067). */
export type AnswerTable = { retailer: string; lines: { product: string; quantity: string; unit: string }[] }[];

/** A document in review on the Order list: its retailers have no draft order until it is approved. */
export interface AwaitingReview {
  batchId: string;
  documentName: string;
  uploadedAt: string;
  demo: boolean;
  retailers: { name: string | null; lineCount: number }[];
  unassignedLines: number;
}

export interface CommandInput {
  text?: string;
  transcriptionId?: string;
  /** One spoken command recorded in parts (D-081): its transcriptions in order, read as one sentence. */
  transcriptionIds?: string[];
  requestId?: string;
  /**
   * The line the employee has selected ("this product"); validated against the batch. `carry`: what the previous
   * command was about (names, resolved again); `chosenValue`: a number the employee picked from the ones offered;
   * `lastLanguage`: the language of the previous reply, kept when this command gives no language signal (D-082).
   * `tapped`: a button sent this, so its words say nothing about the language the person speaks (D-094).
   * `offered`: the two quantities on screen; these words are a spoken answer, and only one of them can come of it (D-096).
   */
  context?: { focusedRowId?: string; carry?: Carry; chosenValue?: string; lastLanguage?: ReplyLanguage; tapped?: boolean; offered?: string[]; conversationId?: string; timeZone?: string };
  /** Voice-first screen (D-079): apply a complete, unambiguous, clearly heard change without asking again. */
  directApply?: boolean;
  /**
   * The same reading as `directApply`, but only a quantity change with nothing left in doubt is saved at once (D-099);
   * anything else waits for the employee to confirm (Retailers, D-097). Doubt is still
   * asked about and the number still shown filled in; only the last step, saving by itself, is withheld.
   */
  confirmFirst?: boolean;
}

/** Corrections a user can undo by voice, by the audit action that recorded them. */
const UNDOABLE = new Set(["set_row_field", "set_group_field", "restore_field", "move_row", "add_row", "delete_row", "restore_row", "add_group", "delete_group"]);

/** A new line gets its id when it is saved, not when it is previewed: the saved proposal names the line that really exists (D-093). */
function withSavedRowIds(proposal: Proposal, before: Batch, after: Batch): Proposal["preview"] {
  const known = new Set(before.review?.rows.map((r) => r.id));
  const added = (after.review?.rows ?? []).filter((r) => !known.has(r.id));
  let next = 0;
  const changes = proposal.preview.changes.map((change, i) => {
    if (proposal.ops[i]?.op !== "add_row" || !added[next]) return change;
    return { ...change, target: { ...change.target, id: added[next++].id } };
  });
  return { ...proposal.preview, changes };
}

export interface ProposalDecision {
  status: "applied" | "rejected";
  alreadyDecided: boolean;
  proposal: Proposal;
  view: BatchView;
  /** For a spoken or typed command: what was done, in the language it was given in (D-082). */
  language?: LanguageContext;
  reply?: Reply;
}

export interface ServiceDeps {
  storage: DocumentStorage;
  repo: BatchRepository;
  extractor: Extractor;
  speech?: SpeechToText;
  /** Spoken replies (D-076); absent = the browser's own voice reads them. */
  speechOutput?: TextToSpeech;
  /** D-126: spoken replies may also be streamed (TTS_STREAMING=on, when the speech service can). Off by default. */
  speechStreaming?: boolean;
  interpreter?: CommandInterpreter;
  defaultLanguage?: SpeechLanguage;
  /** Per-user requests per minute for transcription and interpretation. */
  rateLimitPerMinute?: number;
  /**
   * Paid-provider budget for the public demo workspace (D-065): per demo organisation in any rolling 24 hours,
   * counted from stored records (so it holds across server instances), plus a per-minute burst limit.
   */
  demoLimits?: { readingsPerDay: number; readingsPerMinute: number };
  /** Cost ceiling for every signed-in organisation (D-066): paid readings per rolling 24 h (voice has none of its own, D-108). */
  orgLimits?: { readingsPerDay: number };
  /** Limits on paid reading, enforced in the database before the provider is called (D-084). */
  readingLimits?: ReadingLimitsConfig;
  /** Limits on paid voice, enforced in the database before Gnani is called (D-086). */
  voiceLimits?: VoiceLimitsConfig;
  /** User ids allowed to see the usage report (D-085). Empty: nobody. */
  usageAdmins?: ReadonlySet<string>;
  now?: () => Date;
  /** D-128: jitter for queue waits (0–1); injected in tests. */
  random?: () => number;
  newId?: () => string;
  /** Waits between attempts to save a reading's outcome (D-115); replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * D-117: read documents through durable jobs (`DOCUMENT_JOBS=on`). Off by default: readings then run exactly as
   * before. Needs the document_jobs migration.
   */
  documentJobs?: boolean;
  /**
   * D-146: with document jobs on, the organisations whose readings use them (DOCUMENT_JOBS_ORGS). Unset: every
   * organisation (D-117). Set: only these; every other organisation reads inline exactly as with jobs off, so jobs can
   * be turned on in Production for a synthetic organisation first. The scheduler, health and metrics stay on.
   */
  documentJobsOrgs?: ReadonlySet<string> | null;
  jobTimings?: Partial<JobRunnerTimings>;
  /** How much one scheduler run may take on (D-118). */
  dispatchLimits?: Partial<DispatchLimits>;
  /**
   * D-119: a backup reader, tried only after the primary failed for a provider-side reason (FAILURE_POLICY). Unset by
   * default (EXTRACTION_FALLBACK_PROVIDER): readings then use the primary alone, exactly as before.
   */
  fallbackExtractor?: Extractor;
  /**
   * D-120: save each document's retailer-wise drafts, with retailer and product records, whenever its review is saved
   * (`LIVE_DRAFTS=on`). Off by default: drafts are created only by approval, exactly as before. Needs the D-120 migration.
   */
  liveDrafts?: boolean;
  /**
   * D-121: the fallback path's own document reader (OCR + structuring, P5.3), used by document jobs only after Gemini
   * ended with a fallback-eligible failure and, for a temporary one, one delayed Gemini retry. Unset (default): no
   * fallback; a failed reading is saved as a failure exactly as before.
   */
  fallbackDocumentReader?: DocumentReader;
  /**
   * D-131: which readings go through the per-section checks and consolidation: "fallback" (default) — the fallback
   * reader's only, as since D-123; "all" — Gemini's too (JOB_SECTION_CHECKS=all).
   */
  sectionChecks?: "fallback" | "all";
  /** D-138: READER_TEST_FAULTS (test verification; in Production only with READER_TEST_FAULTS_ORGS, D-146). */
  readerTestFaults?: boolean;
  /**
   * D-146: the organisations test faults may act on (READER_TEST_FAULTS_ORGS); unset: every organisation (outside
   * Production only — in Production `readerTestFaults` is on only with this list, see test-faults.ts).
   */
  readerTestFaultOrgs?: ReadonlySet<string> | null;
  /**
   * Which deployment this is, for document jobs (D-118): production, preview or development. Jobs are created with it and
   * runners claim only jobs with it, because Preview and Production share one database (D-070).
   */
  jobScope?: string;
}

/** Result of a direct manual edit: applied immediately, or turned into a proposal that needs confirmation. */
export type EditResult = { status: "applied"; batch: Batch; replayed: boolean } | { status: "proposal_created"; proposal: Proposal };

const SYSTEM_USER = "system";

/** One paid voice request in progress (D-086). */
interface VoiceGate {
  beforeRequest(): Promise<void>;
  settle(succeeded: boolean): Promise<void>;
}

/** "in about 3 hours", worded for a person; the exact time goes with it as `retryAt`. */
function tryAgainIn(seconds: number): string {
  if (seconds < 90) return "in about a minute";
  if (seconds < 90 * 60) return `in about ${Math.ceil(seconds / 60)} minutes`;
  return `in about ${Math.ceil(seconds / 3600)} hours`;
}

/**
 * Spoken/typed changes of a number need the employee to confirm that exact number (D-033).
 * A spoken number is never prefilled: it must be typed (D-052); a typed command's number may be,
 * unless the interpreter had a doubt. The quantity of an added line is checked the same way.
 */
/** Kept with a question whose command was not certain, so answering it does not make the change certain (D-099). */
const UNSURE = "Check this change before applying.";

/** A quantity, on one line, whose number is settled: the only change the Retailers assistant saves without asking (D-099). */
function isSettledQuantity(p: Proposal): boolean {
  return p.action.action === "update_order_line" && p.action.field === "quantity" && p.valueCheck?.field === "quantity" && !p.valueCheck.mustRetype;
}

function valueCheckOf(batch: Batch, ops: { op: string }[], via: ChangeVia, doubtful: boolean): Proposal["valueCheck"] {
  if (via !== "voice" && via !== "text_command") return null;
  const mustRetype = via === "voice" || doubtful;
  const op = ops[0] as { op: string; rowId?: string; field?: string; status?: string; value?: string | null; values?: { quantity: string } };
  if (ops.length !== 1) return null;
  if (op.op === "add_row" && op.values) return { field: "quantity", value: op.values.quantity, before: null, mustRetype };
  if (op.op !== "set_row_field" || (op.field !== "quantity" && op.field !== "rate") || op.status !== "present" || !op.value) return null;
  const row = batch.review?.rows.find((r) => r.id === op.rowId);
  const current = row?.[op.field as "quantity" | "rate"];
  return { field: op.field, value: op.value, before: current?.value === null || current?.value === undefined ? null : String(current.value), mustRetype };
}
const orgOf = (b: { orgId?: string }) => b.orgId ?? LEGACY_ORG_ID;

/**
 * A sentence that stops on a joining word is not finished (D-081). Always: "aur", a possessive ("Colgate ki"), a field
 * word ("… ki quantity"), "24 se" (a number then "from"), English "to/for/of", or a filler ("umm"). A place word
 * ("Raju store mein", "… ko", "… se") only when no verb was said yet — "Dettol hata do Raju store se" is finished.
 */
const DANGLING_ALWAYS = /(?:^|\s)(?:aur|ate|and|or|ka|ki|ke|di|da|quantity|qty|matra|maatra|rate|price|jagah|yaani|matlab|to|for|of|from|umm*|hmm+|uh+|um|aa+|err?|\d+ (?:se|ton|to|from))$/;
const DANGLING_PLACE = /(?:^|\s)(?:mein|me|main|mine|vich|wich|ch|ko|nu|se|ton|in|at|wala|wali|wale|jo)$/;
const SAID_VERB = /(?:^|\s)(?:kar|karo|kardo|cardo|card|karna|karni|karne|karde|kijiye|hata\w*|nikal\w*|kaat\w*|remove|delete|move|shift|transfer|add|jod\w*|daal\w*|bhej\w*|badha\w*|ghata\w*|undo|wapas|set|change|update|make|chahiye|dikha\w*|batao|bataiye|show)(?:\s|$)/;
const danglingEnd = (words: string) => DANGLING_ALWAYS.test(words) || (DANGLING_PLACE.test(words) && !SAID_VERB.test(words));

/** The number a spoken update or addition would set, if any. */
function spokenValue(action: Action): string | null {
  if (action.action === "update_order_line" && (action.field === "quantity" || action.field === "selling_rate") && action.new_value !== null) return String(action.new_value);
  if (action.action === "add_order_line") return String(action.quantity);
  return null;
}

/** The conversation's subject from an older rule's action (names as said; the server resolves them again). */
function carryOf(action: DataAction): Carry {
  const name = (r: unknown) => (typeof r === "string" ? r : undefined);
  switch (action.action) {
    case "update_order_line":
      return { action: "update", product: name(action.product), retailer: name(action.retailer), field: action.field === "selling_rate" ? "selling_rate" : action.field === "unit" ? "unit" : "quantity" };
    case "add_order_line":
      return { action: "add", product: action.product_name, retailer: name(action.retailer) };
    case "remove_order_line":
      return { action: "remove", product: name(action.product), retailer: name(action.retailer) };
    case "move_order_line":
      return { action: "move", product: name(action.product), retailer: name(action.retailer), toRetailer: name(action.to_retailer) };
    default:
      return {};
  }
}

/** The line and retailer a proposal actually targets, with their stored names, for the next command's context. */
function carryFromProposal(proposal: Proposal, review: NonNullable<Batch["review"]>): Carry | undefined {
  const op = proposal.ops[0] as { op: string; rowId?: string; groupId?: string; field?: string; values?: { productName: string } } | undefined;
  if (!op) return undefined;
  const row = op.rowId ? review.rows.find((r) => r.id === op.rowId) : undefined;
  const groupId = row?.groupId ?? op.groupId;
  const retailer = review.groups.find((g) => g.id === groupId)?.retailerName.value ?? undefined;
  const product = row?.productName.value ?? op.values?.productName ?? undefined;
  const kind = proposal.action.action;
  const action = kind === "update_order_line" ? "update" : kind === "add_order_line" ? "add" : kind === "remove_order_line" ? "remove" : kind === "move_order_line" ? "move" : undefined;
  const field = op.field === "rate" ? "selling_rate" : op.field === "unit" ? "unit" : op.field === "quantity" ? "quantity" : undefined;
  return { ...(action ? { action } : {}), ...(retailer ? { retailer } : {}), ...(product ? { product } : {}), ...(field ? { field } : {}) };
}

/** A number picked on screen, completing the previous command (D-079). */
/**
 * Whether a question is exactly two possible quantities of one known line (D-096). With no number heard, or with more than
 * two, there are not two honest choices, so it stays a spoken question. A new line with no unit cannot be completed by a
 * number and would otherwise be read as an update; a rate keeps its own choices.
 */
function asksWhichQuantity(missing: Missing, carry: Carry, options: string[] | undefined): boolean {
  if (missing !== "which_number" || new Set(options).size !== 2) return false;
  if ((carry.field ?? "quantity") !== "quantity" || !carry.product) return false;
  return carry.action !== "add" || Boolean(carry.retailer && carry.unit);
}

/** "Colgate 100g · Raju General Store", through the same matching a change uses: what is shown is the line it would reach. */
function storedLine(review: ReviewState, carry: Carry): string | null {
  const retailer = carry.retailer ? resolveRetailer(review, carry.retailer) : null;
  if (retailer && retailer.kind !== "resolved") return null;
  const line = carry.product ? resolveLine(review, carry.product, retailer?.id ?? null) : null;
  if (!line || line.kind !== "resolved") return null;
  const groupId = review.rows.find((r) => r.id === line.id)?.groupId;
  const store = review.groups.find((g) => g.id === groupId)?.retailerName.value;
  return store ? `${line.label} · ${store}` : line.label;
}

function fromChosenValue(value: string, carry: Carry): Interpretation {
  if (carry.action === "add" && carry.retailer && carry.product && carry.unit) {
    return { kind: "action", action: { action: "add_order_line", retailer: carry.retailer, product_name: carry.product, quantity: value, unit: carry.unit }, certain: true, carry };
  }
  if (!carry.product) return { kind: "unsupported", reason: "Which product? Say the whole change again." };
  return {
    kind: "action",
    action: { action: "update_order_line", product: carry.product, field: carry.field ?? "quantity", new_value: value, new_status: "present", ...(carry.retailer ? { retailer: carry.retailer } : {}) },
    certain: true,
    carry: { ...carry, value },
  };
}


/**
 * Application service: the only code that changes stored data. Every public
 * method takes the acting user and only touches that organisation's records;
 * other organisations' records are reported as NOT_FOUND (no existence leak).
 */
export class BatchService {
  private now: () => Date;
  private random: () => number;
  /** D-131: per job, the records its section checks share (see sectionRecords). */
  private sectionRecordsCache = new Map<string, { until: number; records: Promise<{ context: IntegrationContext; products: string[] | undefined }> }>();
  private newId: () => string;
  private sleep: (ms: number) => Promise<void>;
  private limiter: RateLimiter;
  private demoLimits: { readingsPerDay: number; readingsPerMinute: number };
  private readingLimits: ReadingLimitsConfig;
  private voiceLimits: VoiceLimitsConfig;
  private orgLimits: { readingsPerDay: number };
  private inflightTranscriptions = new Map<string, Promise<Transcription>>();
  private lastPurge = 0;
  private runner: JobRunner;
  private dispatcher: JobDispatcher;

  constructor(private deps: ServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.limiter = new RateLimiter(deps.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE, this.now);
    this.demoLimits = deps.demoLimits ?? DEFAULT_DEMO_LIMITS;
    this.readingLimits = deps.readingLimits ?? DEFAULT_READING_LIMITS;
    this.voiceLimits = deps.voiceLimits ?? DEFAULT_VOICE_LIMITS;
    this.orgLimits = deps.orgLimits ?? DEFAULT_ORG_LIMITS;
    this.runner = new JobRunner(
      deps.repo,
      { executeStep: (c) => this.executeJobStep(c), abandon: (c, reason) => this.abandonJob(c, reason) },
      { now: () => this.now(), newId: () => this.newId() },
      deps.jobTimings,
      deps.jobScope ?? "default",
    );
    this.dispatcher = new JobDispatcher(deps.repo, this.runner, { now: () => this.now(), newId: () => this.newId() }, () => deps.documentJobs === true, deps.dispatchLimits, deps.jobScope ?? "default");
  }

  /**
   * One scheduler run (D-118): works through due job steps of every organisation, bounded, and records the run. Called
   * only by the signed internal tick endpoint; each step still checks that its job and its document share an
   * organisation, and only BatchService writes documents.
   */
  dispatchJobs(trigger: "scheduler" | "manual" = "scheduler"): Promise<RunnerTick> {
    return this.dispatcher.tick(trigger);
  }
  /** D-133: the harness's metrics (counts, durations, provider failure rates, estimated cost) over the last `windowMs`. */
  jobMetrics(windowMs?: number): Promise<JobMetrics> {
    return this.dispatcher.metrics(windowMs);
  }

  /** D-129: the scheduler's and the queue's health, for monitoring (counts and times only). */
  schedulerHealth(): Promise<SchedulerHealth> {
    return this.dispatcher.health();
  }


  /** Whether readings run as durable jobs here (D-117). */
  get documentJobsEnabled(): boolean {
    return this.deps.documentJobs === true;
  }

  /** D-146: whether this organisation's readings run as durable jobs (jobs on, and the organisation listed if a list is set). */
  jobsEnabledFor(orgId: string): boolean {
    if (this.deps.documentJobs !== true) return false;
    const orgs = this.deps.documentJobsOrgs;
    return !orgs || orgs.has(orgId);
  }

  /** D-144: this deployment's job scope (D-118): its scheduler advances only jobs and agent tasks of this scope. */
  get jobScopeName(): string {
    return this.deps.jobScope ?? "default";
  }

  /** A view of the service bound to one actor (used by routes and tests). */
  forActor(actor: Actor) {
    return {
      upload: (input: { bytes: Uint8Array; originalName: string; voiceAction?: UploadActionClaims; discovery?: string[]; selected?: VoiceSelectedFile }) => this.upload(actor, input),
      /** D-152: checks a voice upload action for this caller (throws ACTION_EXPIRED / ACTION_INVALID / FORBIDDEN). */
      checkUploadAction: (token: string) => this.checkUploadAction(actor, token),
      acknowledgeUploadAction: (input: { token: string; event: UploadActionEvent; summary?: UploadSearchSummary }) => this.acknowledgeUploadAction(actor, input),
      runExtraction: async (batchId: string) => {
        await this.requireBatch(actor, batchId);
        if (this.jobsEnabledFor(actor.orgId)) {
          const { job } = await this.enqueueReading(actor, batchId);
          await this.runner.runJob(job.id);
          return this.requireBatch(actor, batchId);
        }
        const { started, reservationId } = await this.beginReading(actor, batchId);
        return this.finishExtraction(started, reservationId);
      },
      /** Refuses an upload before it is stored when the demo could not read it anyway (D-084). Changes nothing. */
      checkUploadCapacity: () => this.checkUploadCapacity(actor),
      demoChallenge: async () => this.demoChallenge(actor),
      issueDemoPass: (input: { challenge: string; solution: string }) => this.issueDemoPass(actor, input),
      usageReport: () => this.usageReport(actor),
      /**
       * The employee's "Read document" (D-045): checks access and the paid-reader confirmation,
       * then claims the document (uploaded / failed / stuck → extracting) before answering, so a
       * second click is refused (INVALID_STATE) instead of starting a second read. `finish` does
       * the reading itself and is run after the answer has been sent.
       */
      startReading: async (batchId: string, opts: { allowPaid?: boolean } = {}) => {
        await this.requireBatch(actor, batchId);
        const info = this.extractionInfo();
        if (info.external && opts.allowPaid !== true) {
          throw new ServiceError("PAID_CONFIRMATION_REQUIRED", `Reading this document sends it to a paid external service (${info.provider}). Confirm before it is read.`, { provider: info.provider });
        }
        if (this.jobsEnabledFor(actor.orgId)) {
          // D-117: the reading becomes a durable job; `finish` works through its steps, and anyone can resume it later.
          const { started, job } = await this.enqueueReading(actor, batchId);
          // The job id travels with the document to the Retailer page (`&job=`), so the page follows this job.
          return { batch: started, jobId: job.id as string | null, finish: async () => (await this.runner.runJob(job.id), (await this.deps.repo.getBatch(batchId))!) };
        }
        const { started, reservationId } = await this.beginReading(actor, batchId);
        return { batch: started, jobId: null as string | null, finish: () => this.finishExtraction(started, reservationId) };
      },
      /** The document's reading jobs, newest first (D-117): states and attempts only, no claim ids. */
      jobs: async (batchId: string): Promise<JobSummary[]> => {
        await this.requireBatch(actor, batchId);
        return (await this.deps.repo.listJobs(actor.orgId, batchId)).map(({ job, steps }) => jobSummary(job, steps));
      },
      /**
       * Resumes this document's job if a step is due or was abandoned by an interrupted request (D-117). Cheap when there
       * is nothing to do; safe to call from many requests at once (every step is claimed atomically).
       */
      recoverJobs: async (batchId: string): Promise<number> => {
        if (!this.jobsEnabledFor(actor.orgId)) return 0; // jobs off: nothing to resume, and no extra read on every status check
        await this.requireBatch(actor, batchId);
        return this.runner.recover({ batchId });
      },
      startManualEntry: (batchId: string) => this.startManualEntry(actor, batchId),
      setDocumentNotes: (batchId: string, notes: string[]) => this.setDocumentNotes(actor, batchId, notes),
      placeConfirmedInvoice: (batchId: string, invoiceDate: string | null) => this.placeConfirmedInvoice(actor, batchId, invoiceDate),
      answerPlacement: (batchId: string, input: { target: string | null; choice: PlacementChoice; expectedRevision: number }) => this.answerPlacement(actor, batchId, input),
      edit: (batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string) => this.edit(actor, batchId, op, expectedRevision, requestId),
      submitEdit: (batchId: string, op: ReviewOp, expectedRevision: number, requestId?: string) => this.submitEdit(actor, batchId, op, expectedRevision, requestId),
      cancel: async (batchId: string) => (await this.cancel(actor, batchId)).batch,
      cancelUpload: (batchId: string) => this.cancel(actor, batchId),
      confirm: (batchId: string, revision: number) => this.confirm(actor, batchId, revision),
      view: (batchId: string) => this.view(actor, batchId),
      /** Which extractor is configured, and whether using it means an external, paid request. */
      extractionInfo: () => this.extractionInfo(),
      voiceInfo: () => this.voiceInfo(),
      speak: (text: string, language?: ReplyLanguage) => this.speak(actor, text, language),
      speakStream: (text: string, language?: ReplyLanguage) => this.speakStream(actor, text, language),
      askProgress: (batchId: string, input: { text: string; lastLanguage?: ReplyLanguage }) => this.askProgress(actor, batchId, input),
      list: () => this.list(actor),
      /** The documents without their change logs: what lists need (D-087). */
      listSummaries: () => this.deps.repo.listBatches(actor.orgId, { edits: false }),
      workspace: (batchId: string) => this.workspace(actor, batchId),
      latestWorkspace: () => this.latestWorkspace(actor),
      document: (batchId: string) => this.document(actor, batchId),
      extraction: (batchId: string) => this.extraction(actor, batchId),
      audit: (batchId: string) => this.audit(actor, batchId),
      order: (orderId: string) => this.order(actor, orderId),
      orders: () => this.orders(actor),
      retailers: () => this.retailers(actor),
      /** D-120: saved drafts (every state) and retailer records; null with LIVE_DRAFTS off. */
      persisted: () => this.persisted(actor),
      previewAction: (batchId: string, action: unknown, via: "manual" | "voice" | "text_command" = "manual", requestId?: string) =>
        this.previewAction(actor, batchId, action, via, { requestId }),
      confirmProposal: async (batchId: string, proposalId: string, opts: { confirmedValue?: string; lastLanguage?: ReplyLanguage } = {}) => {
        let before: Batch | undefined; // the document as loaded for the decision: names a removed or moved line in the reply
        const decision = await this.confirmProposal(actor, batchId, proposalId, { ...opts, onLoad: (b) => (before = b) });
        return this.decisionWithReply(decision, before!, opts);
      },
      correctProposal: (batchId: string, proposalId: string, value: string) => this.correctProposal(actor, batchId, proposalId, value),
      rejectProposal: async (batchId: string, proposalId: string, opts: { lastLanguage?: ReplyLanguage } = {}) => {
        let before: Batch | undefined;
        const decision = await this.rejectProposal(actor, batchId, proposalId, (b) => (before = b));
        return this.decisionWithReply(decision, before!, opts);
      },
      resolveClarification: async (batchId: string, clarificationId: string, candidateId: string, opts?: { prefill?: boolean; applyResolved?: boolean; lastLanguage?: ReplyLanguage }) => {
        const before = await this.requireBatch(actor, batchId);
        return this.withReply(await this.resolveClarification(actor, batchId, clarificationId, candidateId, opts), before, { lastLanguage: opts?.lastLanguage });
      },
      cancelClarification: (batchId: string, clarificationId: string) => this.cancelClarification(actor, batchId, clarificationId),
      openProposals: (batchId: string) => this.openProposals(actor, batchId),
      proposeRevert: (batchId: string, eventId: string) => this.previewAction(actor, batchId, { action: "revert_change", audit_event_id: eventId }, "manual", {}),
      transcribe: (input: TranscribeInput) => this.transcribe(actor, input),
      interpretCommand: (batchId: string, input: CommandInput) => this.interpretCommand(actor, batchId, input),
      /** D-156: the command route: a voice upload or search first (strict words), else the document's command. */
      interpretCommandOrUpload: (batchId: string, input: CommandInput) => this.interpretCommandOrUpload(actor, batchId, input),
      commandComplete: (batchId: string, text: string) => this.commandComplete(actor, batchId, text),
      interpretWorkspaceCommand: (input: WorkspaceCommandInput) => this.interpretWorkspaceCommand(actor, input),
    };
  }

  // -------------------------------------------------------------------------
  // Documents and extraction

  async upload(actor: Actor, input: { bytes: Uint8Array; originalName: string; voiceAction?: UploadActionClaims; discovery?: string[]; selected?: VoiceSelectedFile }): Promise<Batch> {
    const { bytes } = input;
    if (bytes.length === 0) throw new ServiceError("EMPTY_FILE", "The file is empty.");
    const mimeType = sniffMimeType(bytes);
    if (!mimeType) throw new ServiceError("UNSUPPORTED_TYPE", "Only JPEG, PNG, WEBP photos and PDF scans are supported.");
    const limit = mimeType === "application/pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (bytes.length > limit) {
      throw new ServiceError("FILE_TOO_LARGE", tooLargeMessage(bytes.length, mimeType === "application/pdf" ? "PDF" : "photo"));
    }
    // The demo keeps nothing it would refuse to read (D-085).
    if (actor.demoWorkspace && this.extractionInfo().external) await this.assertReadable(bytes, mimeType, actor);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = await this.deps.repo.findActiveBySha256(sha256, actor.orgId);
    if (existing) {
      // D-153: a voice upload of a file already stored is recorded on that document (search intent, chosen file, outcome).
      if (input.voiceAction) await this.recordVoiceDuplicate(actor, existing, input).catch((e) => console.error("voice duplicate not audited", e instanceof Error ? e.name : "unknown"));
      throw new ServiceError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: existing.id });
    }

    const id = this.newId();
    const storageKey = `${id}.${EXTENSIONS[mimeType]}`;
    await this.deps.storage.put(storageKey, bytes);
    const batch = newBatch(
      id,
      { storageKey, originalName: input.originalName.slice(0, 200), mimeType, sizeBytes: bytes.length, sha256 },
      this.now(),
      { orgId: actor.orgId, createdBy: actor.userId },
    );
    // D-152: an upload a voice command asked for is recorded as such, with the action and the type said (ids only).
    const voice = input.voiceAction;
    const event = this.event(batch, { userId: actor.userId, via: voice ? "voice" : "manual" }, "document_uploaded", `Uploaded ${batch.document.originalName}`, {
      after: {
        name: batch.document.originalName,
        sha256,
        sizeBytes: bytes.length,
        ...(voice ? { voiceAction: voice.id, documentType: voice.documentType, ...(voice.criteria.date ? { askedDate: { from: voice.criteria.date.from, to: voice.criteria.date.to } } : {}) } : {}),
        // D-153: found in a shared folder and confirmed by the person: why it was offered (fixed labels only).
        ...(voice && input.discovery?.length ? { discovery: input.discovery.filter((l) => (DISCOVERY_LABELS as readonly string[]).includes(l)).slice(0, 10) } : {}),
        // D-153: the search intent, the chosen file and how it was confirmed (no path, no other file).
        ...(voice ? { voiceSearch: voiceSearchOf(voice), outcome: "uploaded" } : {}),
        ...(voice && input.selected ? { selected: { ...input.selected, name: batch.document.originalName } } : {}),
      },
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
    const { started, reservationId } = await this.beginReading(null, batchId);
    return this.finishExtraction(started, reservationId);
  }

  /**
   * The gate to paid reading (D-084): a reservation first, then the claim. A document that cannot be read takes no
   * quota, and a lost claim gives its reservation back. Free readers need neither.
   */
  private async beginReading(actor: Actor | null, batchId: string, opts: { queueable?: boolean } = {}): Promise<{ started: Batch; reservationId: string | null; queuedUntil?: string }> {
    if (!this.extractionInfo().external) return { started: await this.claimExtraction(batchId), reservationId: null };
    const batch = await this.requireBatch(actor, batchId);
    try {
      startExtraction(batch, this.now());
    } catch (error) {
      throw this.translate(error);
    }
    await this.assertReadable(await this.deps.storage.get(batch.document.storageKey), batch.document.mimeType, actor);
    const reservationId = this.newId();
    const request = { ...this.quotaRequest(actor, orgOf(batch), batch.createdBy), id: reservationId, batchId };
    let decision: ReservationDecision;
    try {
      decision = await this.deps.repo.reserveReading(request);
    } catch (error) {
      throw this.quotaUnavailable(error);
    }
    if (!decision.ok) {
      // D-128: with durable jobs, a reading over a temporary limit (too many at once, too many this minute) waits its
      // turn in the queue instead of being refused; a daily or token cap still refuses, since waiting cannot help today.
      // A place under a concurrency limit can free at any moment (a reading ends), so the queue tries again soon; the
      // limit's own time only counts for a per-minute window.
      if (opts.queueable && queueableAtStart(decision)) {
        const soon = this.now().getTime() + QUEUE_MIN_WAIT_MS;
        const at = decision.window === "minute" && decision.retryAt ? Math.max(soon, Date.parse(decision.retryAt)) : soon;
        return { started: await this.claimExtraction(batchId), reservationId: null, queuedUntil: new Date(at).toISOString() };
      }
      throw await this.quotaRefused(decision, request.demo);
    }
    try {
      return { started: await this.claimExtraction(batchId), reservationId };
    } catch (error) {
      await this.settleReading(reservationId, "released");
      throw error;
    }
  }

  private quotaRequest(actor: Actor | null, orgId: string, createdBy?: string) {
    const l = this.readingLimits;
    const demo = actor?.demoWorkspace === true;
    if (demo && !actor?.clientKey) throw new ServiceError("DEMO_PASS_REQUIRED", "A demo pass is needed before this document can be read.");
    const limits: ReadingLimits = {
      global: l.global,
      provider: l.provider,
      network: demo ? l.demoNetwork : null,
      organisation: demo ? { ...l.demo, perDay: this.demoLimits.readingsPerDay, perMinute: this.demoLimits.readingsPerMinute } : { ...l.organisation, perDay: this.orgLimits.readingsPerDay },
      client: demo ? l.demoVisitor : l.user,
      document: l.document,
    };
    const userId = actor?.userId ?? createdBy ?? SYSTEM_USER;
    // Everything here comes from the server: a verified pass and a keyed network hash, or the signed-in user.
    const clientKey = demo ? actor!.clientKey! : `user:${userId}`;
    return { orgId, userId, clientKey, networkKey: demo ? (actor?.networkKey ?? "network:unknown") : null, demo, now: this.now(), leaseMs: READING_LEASE_MS, limits };
  }

  /** The demo refuses an upload it could not read before the file is stored. Nothing is reserved. */
  private async checkUploadCapacity(actor: Actor): Promise<void> {
    if (!actor.demoWorkspace || !this.extractionInfo().external) return;
    const request = this.quotaRequest(actor, actor.orgId);
    let decision: ReservationDecision;
    try {
      decision = await this.deps.repo.readingCapacity(request);
    } catch (error) {
      throw this.quotaUnavailable(error);
    }
    if (!decision.ok) throw await this.quotaRefused(decision, true);
  }

  /** A document outside the limits never reaches a reservation or the provider (D-085). */
  private async assertReadable(bytes: Uint8Array, mimeType: AllowedMimeType, actor: Actor | null): Promise<void> {
    const demo = actor?.demoWorkspace === true;
    const refusal = await inspectDocument(bytes, mimeType, demo ? this.readingLimits.documents.demo : this.readingLimits.documents.signedIn, demo);
    if (!refusal) return;
    await this.countBlock("document", refusal.reason, demo);
    throw new ServiceError("DOCUMENT_NOT_ACCEPTED", refusal.message);
  }

  /** Monitoring must never decide anything: a failure here is only logged. */
  private async countBlock(scope: string, window: string, demo: boolean): Promise<void> {
    await this.deps.repo.recordReadingBlock({ day: this.now().toISOString().slice(0, 10), scope, window, demo }).catch((e) => console.error("block not counted", e instanceof Error ? e.name : "unknown"));
  }

  /** Step 1 of a demo pass: a fresh challenge for the browser. */
  private demoChallenge(actor: Actor) {
    if (!actor.demoWorkspace) throw new ServiceError("FORBIDDEN", "Passes are for the demo workspace.");
    return { ...newChallenge(this.readingLimits.demoPass.difficulty, this.now()), hasPass: Boolean(actor.clientKey) };
  }

  /** Step 2: a solved challenge becomes a signed pass, within the limits. A challenge works once. */
  private async issueDemoPass(actor: Actor, input: { challenge: string; solution: string }): Promise<{ value: string }> {
    if (!actor.demoWorkspace) throw new ServiceError("FORBIDDEN", "Passes are for the demo workspace.");
    const nonce = verifySolution(input.challenge, input.solution, this.now());
    if (!nonce) {
      await this.countBlock("pass", "invalid", true);
      throw new ServiceError("VALIDATION_FAILED", "This demo pass request is not valid. Try again.");
    }
    const pass = newPass(this.now());
    const limits = this.readingLimits.demoPass;
    let decision: DemoPassDecision;
    try {
      decision = await this.deps.repo.issueDemoPass({ id: pass.id, nonce, networkKey: actor.networkKey ?? "network:unknown", now: this.now(), expiresAt: pass.expiresAt, limits });
    } catch (error) {
      throw this.quotaUnavailable(error);
    }
    if (!decision.ok) {
      await this.countBlock("pass", decision.reason, true);
      if (decision.reason === "used") throw new ServiceError("VALIDATION_FAILED", "This demo pass request was already used. Try again.");
      throw await this.quotaRefused({ ok: false, scope: "organisation", window: "day", retryAt: decision.retryAt }, true, false);
    }
    return { value: pass.value };
  }

  /** Daily usage against the configured limits, for an administrator (D-085). Counts only; never a key or a visitor. */
  private async usageReport(actor: Actor): Promise<{ limits: Record<string, unknown>; days: UsageDay[] }> {
    if (actor.demoWorkspace || !this.deps.usageAdmins?.has(actor.userId)) throw new ServiceError("FORBIDDEN", "This page is for administrators.");
    const since = new Date(this.now().getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { global, provider, organisation, user, demo, demoVisitor, demoNetwork, demoPass, document } = this.readingLimits;
    return {
      limits: { voice: { transcribeCallsPerDay: this.voiceLimits.transcribe.calls.perDay, speakCallsPerDay: this.voiceLimits.speak.calls.perDay }, global, provider, organisation: { ...organisation, perDay: this.orgLimits.readingsPerDay }, user, demo: { ...demo, perDay: this.demoLimits.readingsPerDay, perMinute: this.demoLimits.readingsPerMinute }, demoVisitor, demoNetwork, demoPass: { perDay: demoPass.perDay, perNetworkPerDay: demoPass.perNetworkPerDay }, document },
      days: await this.deps.repo.readingUsage(since),
    };
  }

  /** Limits are never named: a client learns only when it can try again. */
  private async quotaRefused(decision: Extract<ReservationDecision, { ok: false }>, demo: boolean, count = true): Promise<ServiceError> {
    if (decision.scope === "document" && decision.window === "concurrent") return new ServiceError("INVALID_STATE", "This document is already being read.");
    if (count) await this.countBlock(decision.scope, decision.window, demo);
    const seconds = decision.retryAt ? Math.max(1, Math.ceil((Date.parse(decision.retryAt) - this.now().getTime()) / 1000)) : null;
    const wait = seconds === null ? "" : ` Try again ${tryAgainIn(seconds)}.`;
    const message =
      decision.scope === "document"
        ? `This document has been tried several times, so it will not be read again for now.${wait} You can enter it manually.`
        : decision.window === "day" || decision.window === "tokens" || decision.scope === "global" || decision.scope === "provider"
          ? `${demo ? "The demo reading limit has been reached" : decision.scope === "global" || decision.scope === "provider" ? "Automatic reading has reached its limit for now" : "Your reading limit has been reached"}, so this document was not read.${wait}${demo ? " You can sign in, or enter it manually." : " You can enter it manually."}`
          : `Too many documents are being read right now, so this one was not read.${wait}`;
    return new ServiceError("RATE_LIMITED", message, seconds === null ? {} : { retryAt: decision.retryAt, retryAfterSeconds: seconds });
  }

  /** Fail closed: without a working quota nothing goes to the paid provider. */
  private quotaUnavailable(error: unknown): ServiceError {
    console.error("reading quota unavailable", error instanceof Error ? error.name : "unknown");
    return new ServiceError("SERVICE_UNAVAILABLE", "Automatic reading is temporarily unavailable, so this document was not read. Try again in a few minutes.", { retryAfterSeconds: 120 });
  }

  /** A failure to record the end is not the document's problem: the lease expires and the attempt stays counted. */
  private async settleReading(id: string | null, outcome: ReservationOutcome): Promise<void> {
    if (!id) return;
    await this.deps.repo.settleReading(id, outcome, this.now().toISOString()).catch((e) => console.error("reading not settled", e instanceof Error ? e.name : "unknown"));
  }

  /**
   * Marks the document as being read (uploaded / failed / stuck → extracting); refused (INVALID_STATE) otherwise. The
   * claim records the first step, `received` (D-109).
   */
  private claimExtraction(batchId: string): Promise<Batch> {
    const system = { userId: SYSTEM_USER, via: "system" as const };
    const { extractor } = this.deps;
    // A fresh claim id per reading (D-115): only this reading may record its steps and its outcome on the document.
    const claimId = this.newId();
    return this.mutate(null, batchId, (b) => startExtraction(b, this.now(), { provider: extractor.provider, model: extractor.model, claimId }), system);
  }

  /**
   * Records a step of the reading once it is true (D-109), for the page to follow. Best effort: the step is only shown,
   * never relied on, so a step that cannot be written (another claim took over, the database is briefly unavailable)
   * is logged and the reading carries on; the final save decides the outcome as before.
   */
  private async recordReadingStage(batchId: string, stage: ReadingStage, claimId?: string): Promise<void> {
    const system = { userId: SYSTEM_USER, via: "system" as const };
    await this.mutate(null, batchId, (b) => markReadingStage(b, stage, this.now(), claimId), system).catch((e) =>
      console.error("reading step not recorded", stage, e instanceof Error ? e.name : "unknown"),
    );
  }

  /** D-121: the reading goes on (a delayed retry or the fallback): not stuck. Best effort, like the stages above. */
  private async keepReadingAlive(batchId: string, claimId?: string): Promise<void> {
    const system = { userId: SYSTEM_USER, via: "system" as const };
    await this.mutate(null, batchId, (b) => markReadingAlive(b, this.now(), claimId), system).catch((e) => console.error("reading time not refreshed", e instanceof Error ? e.name : "unknown"));
  }

  // -------------------------------------------------------------------------
  // Durable document jobs (D-117). The runner (src/server/jobs/runner.ts) claims steps; these do the work.

  /**
   * Claims the document for reading (reservation and D-115 claim, exactly as before) and records the reading as a job
   * whose first step is the paid read. A job left active by an interrupted reading that the document no longer belongs
   * to (it was claimed again just now) is marked superseded in the same write.
   */
  private async enqueueReading(actor: Actor, batchId: string): Promise<{ started: Batch; job: DocumentJob }> {
    const { started, reservationId, queuedUntil } = await this.beginReading(actor, batchId, { queueable: true });
    const orgId = orgOf(started);
    const claimId = started.extraction?.claimId;
    try {
      if (!claimId) throw new Error("document claimed without a claim id");
      const now = this.now();
      const at = now.toISOString();
      const demo = actor.demoWorkspace === true;
      const job: DocumentJob = {
        id: this.newId(),
        orgId,
        batchId,
        status: "queued",
        failureCategory: null,
        batchClaimId: claimId,
        createdBy: actor.userId,
        runnerScope: this.deps.jobScope ?? "default",
        createdAt: at,
        updatedAt: at,
        // Server-derived, the same values a reservation stores (D-084): what a retry after a crash needs to reserve again.
        quotaContext: { demo, userId: actor.userId, clientKey: demo ? (actor.clientKey ?? "demo:no-pass") : `user:${actor.userId}`, networkKey: demo ? (actor.networkKey ?? "network:unknown") : null },
        policyVersion: JOB_POLICY_VERSION,
        path: "primary",
      };
      // Queued (D-128): no reservation yet; the step reserves when its turn comes.
      const first = newStep(job.id, orgId, "read_document", 1, this.newId(), now, queuedUntil ? { reservationId: null, queued: true } : { reservationId }, queuedUntil ? { nextRunAt: new Date(queuedUntil) } : {});
      const active = (await this.deps.repo.listJobs(orgId, batchId)).find((j) => ACTIVE_JOB_STATUSES.has(j.job.status));
      const created = await this.deps.repo.createJob(job, first, active?.job.id);
      if (!created.ok) throw new ServiceError("INVALID_STATE", "This document is already being read.");
      return { started, job };
    } catch (error) {
      // Nothing was read: the document is not left "being read" by a job that does not exist.
      await this.saveReadOutcome(batchId, orgId, claimId, { ...unexpectedReadFailure(error, reservationId) }, null).catch(() => undefined);
      throw error;
    }
  }

  /** One step of a document job. Throws only for trouble a later attempt may not have; the runner retries those. */
  private async executeJobStep({ job, step }: ClaimedStep): Promise<StepCompletion> {
    const batch = await this.deps.repo.getBatch(job.batchId);
    // A job only ever works on a document of its own organisation (it is created from one, and checked again here).
    if (!batch || orgOf(batch) !== job.orgId) return { status: "failed", errorCategory: "job_document_missing", errorMessage: "The document of this job was not found.", job: { status: "failed", failureCategory: "unknown" } };
    const ended = this.jobEndedFor(batch, job, null);
    if (ended) return ended;
    if (batch.status !== "extracting") return { status: "failed", errorCategory: "job_document_state", errorMessage: `The document is "${batch.status}".`, job: { status: "failed", failureCategory: "unknown" } };

    if (step.step === "read_document" || step.step === "fallback_read") {
      // The first read uses the reservation made when the reading was started; every later read (a restart after a crash,
      // the fallback) reserves its own under the same limits.
      const first = step.step === "read_document" && step.stepKey === "" && step.attempt === 1 && step.input.queued !== true;
      if (step.step === "fallback_read") await this.keepReadingAlive(batch.id, job.batchClaimId);
      let reserved: string | null | ServiceError;
      if (first) reserved = (step.input.reservationId as string | null | undefined) ?? null;
      else {
        const r = await this.reserveForJob(job, step);
        if (typeof r === "object" && r !== null && "refused" in r) {
          // Measured from this step's first try (a later read of the job — the delayed retry, the fallback — has its own wait).
          const waitedMs = this.now().getTime() - Date.parse(step.history[0]?.startedAt ?? job.createdAt);
          // D-128: over a temporary limit, the read waits its turn (the attempt is given back), for at most
          // QUEUE_MAX_WAIT_MS; then, or for a daily or token cap, it ends as refused, with the reason, never silently.
          if (isTemporaryRefusal(r.refused) && waitedMs < QUEUE_MAX_WAIT_MS) return this.deferRead(step, r.refused);
          reserved = waitedMs >= QUEUE_MAX_WAIT_MS ? new ServiceError("RATE_LIMITED", `Too many documents were waiting to be read, and this one waited ${Math.round(waitedMs / 60000)} minutes. Retry it, or enter it manually.`) : await this.quotaRefused(r.refused, job.quotaContext.demo);
        } else reserved = r as string | null;
      }
      const fallback = step.step === "fallback_read" ? this.deps.fallbackDocumentReader : undefined;
      if (step.step === "fallback_read" && !fallback) return { status: "failed", errorCategory: "not_configured", errorMessage: "The fallback reader is not configured.", job: { status: "failed", failureCategory: "not_configured" } };
      let read: ReadOutcome =
        reserved instanceof ServiceError
          ? { result: null, failure: { message: reserved.message, category: "limit_refused" }, attempts: [], providerCalled: false, reservationId: null }
          : await this.readDocument(batch, reserved, fallback);
      // D-122: whoever read it is named, a failed fallback read too (not the primary that failed before it).
      if (fallback) read = { ...read, reader: { provider: fallback.provider, model: fallback.model } };
      const from = step.input.fallbackFrom as { provider: string; model: string | null; category: string } | undefined;
      if (fallback && read.result && from) {
        // The fallback's answer says what it replaced and why (D-119 fallbackFrom), so the review warns about it.
        read = { ...read, result: { ...read.result, source: { ...read.result.source, fallbackFrom: from } } };
      }
      if (fallback && read.failure && from) {
        // D-137: both readers failed. One message says so, naming both, so the person knows a retry later is the way on.
        read = { ...read, failure: { ...read.failure, message: `${readerName(from.provider)} was not available (${from.category.replace(/_/g, " ")}) and the backup reader (${readerName(fallback.provider)}) could not read it either: ${read.failure.message}` } };
      }
      return this.afterRead(job, step, read);
    }

    if (step.step === "identify_retailer" || step.step === "recognise_products" || step.step === "consolidate") return this.runSectionStep(job, step, batch);

    // save_reading: the stored result of the read step it was created after, placed and saved (never read again).
    const fromStep = step.input.fromStepId as string | undefined;
    const read = (await this.deps.repo.getJob(job.id))?.steps.find((s) => (fromStep ? s.id === fromStep : s.step === "read_document") && s.status === "succeeded")?.output as ReadOutcome | undefined;
    if (!read) return { status: "failed", errorCategory: "job_input_missing", errorMessage: "The reading's result is missing.", job: { status: "failed", failureCategory: "unknown" } };
    const context = read.result ? await this.integrationContextFor(batch) : null;
    // D-137: the saved audit of a fallback-path reading lists Gemini's failed requests first, then the fallback's, each
    // with its provider, so attempts, durations and cost cover the whole reading. The step outputs stay as they were
    // (the metrics count each request once, from its own step).
    const steps = job.path === "fallback" || read.reader ? ((await this.deps.repo.getJob(job.id))?.steps ?? []) : [];
    const fallbackStep = steps.find((s) => s.step === "fallback_read" && s.status === "succeeded");
    const primary = steps.find((s) => s.id === (fallbackStep?.input.primaryStepId as string | undefined))?.output as ReadOutcome | undefined;
    const earlier = (primary?.attempts ?? []).map((a) => ({ ...a, provider: a.provider ?? this.deps.extractor.provider }));
    const whole = earlier.length ? { ...read, attempts: [...earlier, ...read.attempts.map((a) => ({ ...a, n: a.n + earlier.length, provider: a.provider ?? read.reader?.provider }))] } : read;
    const saved = await this.saveReadOutcome(batch.id, job.orgId, job.batchClaimId, whole, context);
    return this.jobEndedFor(saved, job, read.failure?.category ?? null) ?? { status: "failed", errorCategory: "job_document_state", errorMessage: `The document is "${saved.status}" after saving.`, job: { status: "failed", failureCategory: "unknown" } };
  }

  /**
   * What follows a read (D-121, D-137): saving it, or — only when a fallback reader is configured and Gemini's failure
   * allows a fallback (FAILURE_POLICY: unavailable, overloaded, timed out, rate-limited after its Retry-After waits, out
   * of quota, unreachable) — the fallback read, AT ONCE, in the same job (D-137 removed the 4-minute delayed Gemini retry:
   * the distributor should not wait for it; Gemini's own bounded retries inside the read still run first, D-114). The
   * switch happens once, in the same write that records this step's end, so a late Gemini answer can no longer be saved
   * (its claim is gone), and only one reader's result is ever accepted.
   */
  private async afterRead(job: DocumentJob, step: JobStep, read: ReadOutcome): Promise<StepCompletion> {
    const at = this.now();
    const save = (): StepCompletion => ({ status: "succeeded", output: read, outputSchema: "read-outcome@1", next: newStep(job.id, job.orgId, "save_reading", step.seq + 1, this.newId(), at, { fromStepId: step.id }) });
    // D-123: a fallback reading goes through the section agents and consolidation before its one save; with
    // JOB_SECTION_CHECKS=all (D-131) Gemini's reading does too — the same graph for both readers.
    if (read.result && (step.step === "fallback_read" || this.deps.sectionChecks === "all")) return this.fanOutSections(job, step, read);
    const category = read.failure?.category;
    // D-137: a configuration fault (credentials, model, setting) is never handed to another reader — it would only hide
    // it. Its alert line is written where every reading is saved (saveReadOutcome), on both paths (D-139).
    if (read.result || !category || !this.deps.fallbackDocumentReader || step.step === "fallback_read" || !FAILURE_POLICY[category].fallbackEligible) return save();
    // Moving on to another read: this one's reservation is given back now (still counted if it reached the provider).
    await this.settleReading(read.reservationId, read.providerCalled ? "failed" : "released");
    await this.keepReadingAlive(job.batchId, job.batchClaimId);
    const fallbackFrom = { provider: this.deps.extractor.provider, model: this.deps.extractor.model, category };
    return {
      status: "succeeded",
      output: read,
      outputSchema: "read-outcome@1",
      next: newStep(job.id, job.orgId, "fallback_read", step.seq + 1, this.newId(), at, { fallbackFrom, primaryStepId: step.id }),
      job: { path: "fallback" },
    };
  }

  /**
   * D-123: one Retailer Identification and one Product Recognition step per retailer section (and one for the lines read
   * without a retailer), all claimable at once, then one consolidation step that waits for every one of them, then the
   * save. A slip with more sections than MAX_SECTION_AGENTS is saved as read (the agents only add checks).
   */
  private fanOutSections(job: DocumentJob, step: JobStep, read: ReadOutcome): StepCompletion {
    const at = this.now();
    const output = read.result!.output;
    const seq = step.seq + 1;
    const agents: JobStep[] = [];
    if (output.retailer_groups.length <= MAX_SECTION_AGENTS) {
      output.retailer_groups.forEach((_, i) => {
        agents.push(newStep(job.id, job.orgId, "identify_retailer", seq, this.newId(), at, { fromStepId: step.id, section: i }, { stepKey: `s${i}` }));
        agents.push(newStep(job.id, job.orgId, "recognise_products", seq, this.newId(), at, { fromStepId: step.id, section: i }, { stepKey: `s${i}` }));
      });
      if (output.unassigned_rows.length) agents.push(newStep(job.id, job.orgId, "recognise_products", seq, this.newId(), at, { fromStepId: step.id, section: "unassigned" }, { stepKey: "unassigned" }));
    }
    const consolidation = newStep(job.id, job.orgId, "consolidate", seq + 1, this.newId(), at, { fromStepId: step.id }, { dependsOn: agents.map((a) => a.id) });
    return { status: "succeeded", output: read, outputSchema: "read-outcome@1", next: [...agents, consolidation] };
  }

  /**
   * D-123: a section agent or the consolidation. The agents only read the organisation's records; a failure that keeps
   * happening (e.g. the database) leaves that agent's finding out on its last attempt instead of failing the reading,
   * since the agents add checks and the reading is complete without them.
   */
  private async runSectionStep(job: DocumentJob, step: JobStep, batch: Batch): Promise<StepCompletion> {
    const steps = (await this.deps.repo.getJob(job.id))?.steps ?? [];
    const read = steps.find((s) => s.id === step.input.fromStepId && s.status === "succeeded")?.output as ReadOutcome | undefined;
    if (!read?.result) return { status: "failed", errorCategory: "job_input_missing", errorMessage: "The reading's result is missing.", job: { status: "failed", failureCategory: "unknown" } };
    const output = read.result.output;

    if (step.step === "consolidate") {
      const found = steps.filter((s) => step.dependsOn.includes(s.id));
      const retailers = found.filter((s) => s.step === "identify_retailer").map((s) => (s.output as { finding: RetailerFinding | null } | null)?.finding ?? null);
      const products = found.filter((s) => s.step === "recognise_products").map((s) => (s.output as { finding: ProductFindings | null } | null)?.finding ?? null);
      const combined = consolidate(read.result, retailers, products);
      const outcome: ReadOutcome = { ...read, result: combined.result, consolidation: { ...combined.summary, agents: found.length } };
      return { status: "succeeded", output: outcome, outputSchema: "read-outcome@1", next: newStep(job.id, job.orgId, "save_reading", step.seq + 1, this.newId(), this.now(), { fromStepId: step.id }) };
    }

    try {
      // D-131: the organisation's records are loaded once per job and shared by its section checks (not 2 per section).
      const { context, products } = await this.sectionRecords(job, batch);
      const section = step.input.section as number | "unassigned";
      const finding = step.step === "identify_retailer" ? identifyRetailer(output, section as number, context) : recogniseProducts(output, section, { ...context, products });
      return { status: "succeeded", output: { finding }, outputSchema: step.step === "identify_retailer" ? "retailer-finding@1" : "product-findings@1" };
    } catch (error) {
      if (step.attempt < step.maxAttempts) throw error; // tried again later by the runner
      console.error("section agent left out", step.step, error instanceof Error ? error.name : "unknown");
      return { status: "succeeded", output: { finding: null, error: "not_completed" }, outputSchema: "agent-skipped@1" };
    }
  }

  /**
   * D-131: the records a job's section checks compare with, loaded once per job on this server and shared (they run
   * side by side and need the same records). Kept for SECTION_RECORDS_TTL_MS; a failed load is not kept, so a retry
   * loads again. Read-only data of the job's own organisation.
   */
  private sectionRecords(job: DocumentJob, batch: Batch): Promise<{ context: IntegrationContext; products: string[] | undefined }> {
    const now = Date.now();
    for (const [key, entry] of this.sectionRecordsCache) if (entry.until < now) this.sectionRecordsCache.delete(key);
    const hit = this.sectionRecordsCache.get(job.id);
    if (hit) return hit.records;
    const records = (async () => {
      const context = await this.integrationContextFor(batch);
      const products = this.deps.liveDrafts ? (await this.deps.repo.getCatalogue(job.orgId)).products.map((p) => p.name) : undefined;
      return { context, products };
    })();
    if (this.sectionRecordsCache.size >= 200) this.sectionRecordsCache.delete(this.sectionRecordsCache.keys().next().value!);
    this.sectionRecordsCache.set(job.id, { until: now + SECTION_RECORDS_TTL_MS, records });
    records.catch(() => this.sectionRecordsCache.delete(job.id));
    return records;
  }

  /**
   * The job's end when the document already shows it: saved by this job (an earlier attempt saved and then stopped
   * before recording it), cancelled, or claimed by a newer reading. Null while the document is still this job's to read.
   */
  private jobEndedFor(batch: Batch, job: DocumentJob, category: ExtractionFailureCategory | null): StepCompletion | null {
    const done = (status: "needs_review" | "failed" | "cancelled" | "superseded", failureCategory: DocumentJob["failureCategory"] = null): StepCompletion => ({
      status: "succeeded",
      output: { documentStatus: batch.status },
      outputSchema: "job-end@1",
      job: { status, failureCategory },
    });
    if (batch.status === "cancelled") return done("cancelled");
    if (batch.extraction?.claimId !== job.batchClaimId) return done("superseded");
    if (batch.status === "in_review") return done("needs_review");
    if (batch.status === "extraction_failed") return done("failed", category ?? "unknown");
    return null;
  }

  /**
   * A new reservation for a read restarted after a crash, from the context stored at the start (never a raw address).
   * The interrupted attempt's reservation is settled first: its worker has lost the step, so it no longer holds the
   * document's one reading slot (otherwise the restart would be refused until that reservation's lease ran out). It
   * stays counted (`failed`): its request may have been billed.
   */
  private async reserveForJob(job: DocumentJob, step: JobStep): Promise<string | null | { refused: Extract<ReservationDecision, { ok: false }> }> {
    if (!this.extractionInfo().external) return null;
    // The interrupted previous attempt of THIS step, if any (the first read's attempt 1 used the reservation from the start).
    const previous = step.attempt === 1 ? null : step.attempt === 2 && step.input.reservationId ? (step.input.reservationId as string) : attemptReservationId(step.id, step.attempt - 1);
    if (previous) await this.settleReading(previous, "failed");
    const q = job.quotaContext;
    const actor: Actor = { userId: q.userId, orgId: job.orgId, ...(q.demo ? { demoWorkspace: true as const, clientKey: q.clientKey, networkKey: q.networkKey ?? undefined } : {}) };
    const id = attemptReservationId(step.id, step.attempt);
    const request = { ...this.quotaRequest(actor, job.orgId), id, batchId: job.batchId };
    const decision = await this.deps.repo.reserveReading(request); // unavailable: thrown, the runner tries again later
    if (!decision.ok) return { refused: decision };
    return id;
  }

  /**
   * D-128: the read waits its turn. It is tried again when the limit says a place frees (at least QUEUE_MIN_WAIT_MS,
   * growing with each wait up to QUEUE_MAX_BACKOFF_MS, with jitter so waiting readings do not all retry at once), and
   * the document's reading time is refreshed so the wait is not taken for a stuck reading.
   */
  private async deferRead(step: JobStep, decision: Extract<ReservationDecision, { ok: false }>): Promise<StepCompletion> {
    const now = this.now().getTime();
    const waits = step.history.filter((h) => h.outcome === "deferred").length;
    const backoff = Math.min(QUEUE_MAX_BACKOFF_MS, QUEUE_MIN_WAIT_MS * 2 ** waits);
    const asked = decision.window === "minute" && decision.retryAt ? Date.parse(decision.retryAt) - now : 0;
    const wait = Math.min(QUEUE_MAX_BACKOFF_MS, Math.max(backoff, asked)) + Math.floor(this.random() * 2000);
    const job = await this.deps.repo.getJob(step.jobId);
    if (job) await this.keepReadingAlive(job.job.batchId, job.job.batchClaimId);
    return { status: "retry", deferred: true, nextRunAt: new Date(now + wait).toISOString(), errorCategory: "queued", errorMessage: `Waiting for a reading slot (${decision.scope} ${decision.window} limit).` };
  }

  /** The runner gave up on a step: the document says the reading stopped, unless it is no longer this job's. */
  private async abandonJob({ job }: ClaimedStep, reason: string): Promise<void> {
    const batch = await this.deps.repo.getBatch(job.batchId);
    if (!batch || orgOf(batch) !== job.orgId || batch.status !== "extracting" || batch.extraction?.claimId !== job.batchClaimId) return;
    console.error("document job abandoned", reason);
    const failure = { message: "The reading was interrupted and could not be completed. Retry, or enter the order manually.", category: "unknown" as const };
    await this.saveReadOutcome(batch.id, job.orgId, job.batchClaimId, { result: null, failure, attempts: [], providerCalled: false, reservationId: null }, null);
  }

  private async endActiveJobs(orgId: string, batchId: string, to: "cancelled" | "superseded"): Promise<void> {
    const jobs = await this.deps.repo.listJobs(orgId, batchId).catch(() => []);
    for (const { job } of jobs) if (ACTIVE_JOB_STATUSES.has(job.status)) await this.deps.repo.endJob(job.id, to, this.now()).catch(() => false);
  }

  /** Reads a claimed document and stores the validated result (or the failure). */
  private async finishExtraction(started: Batch, reservationId: string | null): Promise<Batch> {
    // Loaded before reading, so a failure here never wastes a paid reading.
    let context: IntegrationContext;
    try {
      context = await this.integrationContextFor(started);
    } catch (error) {
      return this.saveReadOutcome(started.id, orgOf(started), started.extraction?.claimId, unexpectedReadFailure(error, reservationId), null);
    }
    const read = await this.readDocument(started, reservationId);
    return this.saveReadOutcome(started.id, orgOf(started), started.extraction?.claimId, read, context);
  }

  /**
   * The reading itself (D-117 splits it from the save, so a job can store it as a step's result and save later without
   * reading again): the paid request under its reservation, and the D-114/D-116 check of the answer. Never throws for
   * a reading that failed: the failure, with its category, is the outcome.
   */
  private async readDocument(started: Batch, reservationId: string | null, readerOverride?: DocumentReader): Promise<ReadOutcome> {
    const batchId = started.id;
    const { extractor } = this.deps;
    /** This reading's claim (D-115); absent on a document claimed before D-115. */
    const claimId = started.extraction?.claimId;
    let providerCalled = false;
    let callId: string | null = null;
    /** Every request this reading sent or was refused (D-114), for the audit trail. Readers that do not report them leave it empty. */
    let attempts: ProviderAttemptRecord[] = [];
    const t0 = this.now().getTime();
    const seconds = () => Math.round((this.now().getTime() - t0) / 10) / 100;
    let rejected: "structure" | "evidence" | null = null;
    /** One atomic permission per real request: the hard cap (D-085). Nothing is sent without it. */
    const beforeRequest = async (attempt: number) => {
      if (!reservationId) return;
      const id = this.newId();
      let decision: ReservationDecision;
      try {
        decision = await this.deps.repo.reserveProviderCall({ id, reservationId, attempt, now: this.now(), limits: this.readingLimits.provider });
      } catch (error) {
        console.error("provider call not reserved", error instanceof Error ? error.name : "unknown");
        throw new ProviderCallRefused("Automatic reading is temporarily unavailable, so this document was not read. Try again in a few minutes.", "limits_unavailable");
      }
      if (!decision.ok) throw new ProviderCallRefused((await this.quotaRefused(decision, false)).message);
      providerCalled = true;
      callId = id;
      // The request is about to be sent: from here the reader is working (D-109). Only the first attempt is a new step.
      if (attempt === 1) await this.recordReadingStage(batchId, "reading", claimId);
    };
    const onUsage = (usage: ProviderTokens) => {
      if (callId) return this.deps.repo.recordProviderUsage(callId, usage).catch((e) => console.error("usage not recorded", e instanceof Error ? e.name : "unknown"));
    };
    try {
      // Unreachable by the routes above; it keeps this the one place a paid provider is called, and only with a reservation.
      if (this.extractionInfo().external && !reservationId) throw new Error("paid reading without a reservation");
      const bytes = await this.deps.storage.get(started.document.storageKey);
      // D-138/D-146: for test organisations only, a file name may ask the PRIMARY reader to fail on purpose (never the fallback).
      const injected = !readerOverride && this.testFaultsFor(orgOf(started)) ? testFaultFor(started.document.originalName) : null;
      const reader = readerOverride ?? this.reader(injected, orgOf(started));
      if (!reader.gatesRequests) await beforeRequest(1);
      // A reader that needs no permission (offline, synthetic) is sent the document here.
      if (!reservationId) await this.recordReadingStage(batchId, "reading", claimId);
      // Every reader answers with the same versioned result (D-116); today's extractor is wrapped without changing it.
      const result = await reader.read({ bytes, mimeType: started.document.mimeType, beforeRequest, onUsage, onAttempts: (a) => (attempts = a) });
      // The same rules for every reader (D-114): whatever a provider returned is checked here again before anything is
      // placed or saved, so no reader, fallback or future adapter can hand the domain data that skipped validation.
      const checked = checkExtractionResult(result);
      if (!checked.ok) {
        rejected = checked.problem;
        // Named after the reader that answered: the backup reader, when it did (D-119).
        const who = (result as { source?: { provider?: unknown } } | null)?.source?.provider;
        throw new ExtractionError(`The ${typeof who === "string" ? who : extractor.provider} reading did not match the expected structure. Nothing was saved. Please retry or enter the order manually.`, "malformed_output");
      }
      // The answer arrived and passed validation (the extractor rejects anything else): the information is extracted.
      await this.recordReadingStage(batchId, "read", claimId);
      return { result: checked.result, failure: null, attempts, providerCalled, reservationId, validation: { outcome: "accepted", problem: null }, durationSeconds: seconds() };
    } catch (error) {
      const failed = unexpectedReadFailure(error, reservationId);
      // An answer the adapter itself could not accept (not JSON, wrong structure) was also rejected by validation.
      const problem = rejected ?? (failed.failure?.category === "malformed_output" ? "structure" : null);
      return { ...failed, attempts, providerCalled, validation: problem ? { outcome: "rejected", problem } : { outcome: "not_reached", problem: null }, durationSeconds: seconds() };
    }
  }

  /**
   * Places, checks and stores a reading's outcome (or its failure) on the document, fenced by the reading's claim id
   * (D-115), then settles the reservation. `context` is the organisation's records to place the retailers against.
   */
  private async saveReadOutcome(batchId: string, orgId: string, claimId: string | undefined, read: ReadOutcome, context: IntegrationContext | null): Promise<Batch> {
    const system = { userId: SYSTEM_USER, via: "system" as const };
    const { extractor } = this.deps;
    let outcome: (b: Batch) => Batch;
    let record: ExtractionRecord | undefined;
    let failure = read.failure;
    /** Who answered: the primary, or the backup reader after a provider-side failure (D-119). */
    const answeredBy = read.result ? { provider: read.result.source.provider, model: read.result.source.model } : (read.reader ?? { provider: extractor.provider, model: extractor.model });
    let understood: ReviewState | null = null;
    if (!failure && read.result && context) {
      try {
        const output = read.result.output;
        const review = understandDocument(toReviewState(output, this.newId), output, context);
        understood = review;
        record = { id: this.newId(), batchId, orgId, provider: answeredBy.provider, model: answeredBy.model, demo: extractor.demo, createdAt: this.now().toISOString(), output };
      } catch (error) {
        failure = unexpectedReadFailure(error, read.reservationId).failure;
      }
    } else if (!failure) failure = { message: "Extraction failed unexpectedly. Please retry or enter the order manually.", category: "unknown" };
    // D-137/D-139: a configuration fault is said at once, in a line a monitor can match — on the job path and the inline
    // path alike, once per save of the reading (a job's save step that is retried writes it again). No key, no document:
    // provider and category only.
    if (failure && CONFIGURATION_FAULTS.has(failure.category)) console.error(`ALERT document-jobs provider_config ${answeredBy.provider} ${failure.category}`);
    if (failure === null && understood) {
      const review = understood;
      const fallbackFrom = read.result?.source.fallbackFrom;
      outcome = (b) => completeExtraction(b, review, { provider: answeredBy.provider, model: answeredBy.model, demo: extractor.demo, ...(claimId ? { claimId } : {}), ...(fallbackFrom ? { fallbackFrom } : {}) }, this.now());
    } else {
      const message = failure!.message;
      outcome = (b) => failExtraction(b, message, { provider: answeredBy.provider, model: answeredBy.model, ...(claimId ? { claimId } : {}) }, this.now());
    }
    const attempts = read.attempts;
    const servedModel = attempts.find((a) => a.servedModel)?.servedModel ?? null;
    /**
     * How the reading went, request by request (D-114, D-119): who read it, the model asked for and the one that answered,
     * each attempt, how long it took, what validation decided, and an estimated cost at list price (null when the model's
     * price is not known; never guessed).
     */
    const reading = {
      provider: answeredBy.provider,
      model: answeredBy.model,
      ...(read.result?.source.fallbackFrom ? { fallbackFrom: read.result.source.fallbackFrom } : {}),
      ...(read.consolidation ? { consolidation: read.consolidation } : {}),
      servedModel,
      attempts,
      durationSeconds: read.durationSeconds ?? null,
      validation: read.validation ?? { outcome: failure === null ? "accepted" : "not_reached", problem: null },
      // Priced per reader: requests to the primary and to a backup are each priced at their own model.
      cost: readingCost(attempts, servedModel ?? answeredBy.model, extractor, this.deps.fallbackExtractor, this.now()),
    };
    // Reached the provider: counted, succeeded or not, because it may be billed. Never reached it: given back. Settled only
    // after the save (D-115): until then the reservation keeps the document's one reading slot, so no second reading can
    // start while this one's result is still being stored.
    const settlement: ReservationOutcome = !read.providerCalled ? "released" : failure === null ? "succeeded" : "failed";
    try {
      return await this.saveReading(batchId, outcome, system, {
        extraction: record,
        extraEvents: (b) =>
          failure === null
            ? understood ? [this.understoodEvent(b, system, understood, reading)] : []
            : [this.event(b, system, "extraction_failed", `Extraction failed: ${failure.message}`, { after: { ...reading, error: failure.message, category: failure.category } })],
        discarded: { provider: extractor.provider, model: extractor.model, outcome: failure === null ? "read" : "failed", reading },
      });
    } finally {
      await this.settleReading(read.reservationId, settlement);
    }
  }

  /**
   * Stores a reading's outcome (D-115). A save that does not go through (the database briefly unavailable, or another
   * write between loading and saving the document) is tried again, so a reading that was paid for is not thrown away for
   * a moment's trouble. A document that is no longer this reading's (cancelled, or claimed again by a newer reading) keeps
   * what it has: the outcome is not saved, and the audit trail says so.
   */
  private async saveReading(
    batchId: string,
    outcome: (b: Batch) => Batch,
    system: { userId: string; via: ChangeVia },
    opts: { extraction?: ExtractionRecord; extraEvents: (next: Batch) => AuditEvent[]; discarded: { provider: string; model: string | null; outcome: "read" | "failed"; reading: unknown } },
  ): Promise<Batch> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.mutate(null, batchId, outcome, system, { extraction: opts.extraction, extraEvents: opts.extraEvents });
      } catch (error) {
        if (error instanceof ServiceError && error.code === "INVALID_STATE") {
          const current = (await this.deps.repo.getBatch(batchId))!;
          const why = current.status === "cancelled" ? "the document was cancelled while it was read" : current.status === "extracting" ? "a newer reading of the document had started" : `the document is now "${current.status}"`;
          await this.deps.repo
            .appendAuditEvents([this.event(current, system, "reading_discarded", `A reading's ${opts.discarded.outcome === "read" ? "result" : "failure"} was not saved: ${why}`, { after: { reason: why, ...opts.discarded } })])
            .catch((e) => console.error("discarded reading not audited", e instanceof Error ? e.name : "unknown"));
          return current;
        }
        if (attempt >= READING_SAVE_ATTEMPTS) {
          console.error("reading not saved", attempt, error instanceof Error ? error.name : "unknown");
          throw error;
        }
        console.error("reading save failed, retrying", attempt, error instanceof Error ? error.name : "unknown");
        await this.sleep(READING_SAVE_BACKOFF_MS[attempt - 1] ?? READING_SAVE_BACKOFF_MS.at(-1)!);
      }
    }
  }

  /** What every other document of this organisation holds, for placing a new one (D-083). */
  private async integrationContextFor(batch: Batch): Promise<IntegrationContext> {
    const orgId = orgOf(batch);
    const batches = await this.deps.repo.listBatches(orgId);
    return integrationContext(await this.orgOrders({ orgId }, batches), batches, batch.id);
  }

  /** The audit record of what was understood and where each retailer was placed. */
  private understoodEvent(batch: Batch, who: { userId: string; via: ChangeVia }, review: ReviewState, reading?: { model: string | null; servedModel: string | null; attempts: ProviderAttemptRecord[] } & Record<string, unknown>): AuditEvent {
    const u = review.understanding!;
    const name = (groupId: string) => review.groups.find((g) => g.id === groupId)?.retailerName;
    const kinds = Object.values(u.comparisons).map((c) => c.kind);
    return this.event(batch, who, "document_understood", `Understood the document: ${u.placements.length} retailer section(s), ${review.rows.length} line(s)`, {
      after: {
        documentType: u.documentType,
        documentDate: u.documentDate,
        retailers: u.placements.map((p) => ({ groupId: p.groupId, read: name(p.groupId)?.value ?? name(p.groupId)?.raw ?? null, decision: p.decision, reason: p.reason, candidates: p.candidates })),
        lines: { total: review.rows.length, new: kinds.filter((k) => k === "new").length, changed: kinds.filter((k) => k === "differs").length, same: kinds.filter((k) => k === "same").length, similar: kinds.filter((k) => k === "similar").length, unassigned: review.rows.filter((r) => r.groupId === null).length },
        duplicateOf: u.duplicateOf,
        ...(reading ? { reading } : {}),
      },
    });
  }

  /**
   * The employee answers the question about where part of a document belongs (D-083). `target` is a retailer section,
   * or null for lines tied to no retailer. The answer is the person's decision, so moved lines need no second
   * confirmation; nothing is approved. Answering twice changes nothing, so a retried click is harmless.
   */
  async answerPlacement(actor: Actor, batchId: string, input: { target: string | null; choice: PlacementChoice; expectedRevision: number }): Promise<BatchView> {
    const batch = await this.requireBatch(actor, batchId);
    const review = batch.review;
    if (batch.status !== "in_review" || !review?.understanding) throw new ServiceError("INVALID_STATE", "This document has no retailer question to answer.");
    const u = review.understanding;
    const { target, choice } = input;
    const placement = target === null ? null : u.placements.find((p) => p.groupId === target);
    if (target !== null && !placement) throw new ServiceError("NOT_FOUND", "This retailer is not on the document.");
    const open = target === null ? review.rows.some((r) => r.groupId === null) : unplacedGroupIds(review).has(target);
    if (!open) return this.viewOf(batch);
    if (input.expectedRevision !== batch.revision) throw new ServiceError("STALE_REVISION", "This document changed since you loaded it. Reload to see the latest values.");

    const known = choice.kind === "known" ? [...u.knownRetailers, ...(placement?.candidates ?? [])].find((k) => k === choice.name) : undefined;
    if (choice.kind === "known" && !known) throw new ServiceError("VALIDATION_FAILED", "Choose one of the stores offered.");
    const name = known ?? (choice.kind === "new" ? choice.name?.trim().slice(0, 200) : undefined);
    const keepsName = target !== null && choice.kind === "new" && !name && placement?.reason === "similar";
    if (!name && !keepsName && choice.kind !== "document") throw new ServiceError("VALIDATION_FAILED", "Enter the store's name.");
    if (choice.kind === "document" && (target !== null || !review.groups.some((g) => g.id === choice.groupId))) throw new ServiceError("VALIDATION_FAILED", "Choose one of the stores offered.");

    const context = await this.integrationContextFor(batch);
    const answer = (b: Batch): Batch => {
      let next = b;
      const apply = (op: AnyOp) => (next = applyEdit(next, op, next.revision, this.now(), this.newId));
      const naming = (groupId: string, value: string): AnyOp => ({ op: "set_group_field", groupId, field: "retailerName", status: "present", value });
      let groupId: string;
      if (target !== null) {
        groupId = target;
        apply(keepsName ? { op: "confirm_retailer", groupId } : naming(groupId, name!));
      } else if (choice.kind === "document") {
        groupId = choice.groupId;
      } else {
        const same = next.review!.groups.find((g) => g.retailerName.value && retailerKey(g.retailerName.value) === retailerKey(name!));
        if (!same) apply({ op: "add_group" });
        groupId = same?.id ?? next.review!.groups.at(-1)!.id;
        if (!same) apply(naming(groupId, name!));
      }
      if (target === null) for (const row of next.review!.rows.filter((r) => r.groupId === null)) apply({ op: "move_row", rowId: row.id, toGroupId: groupId });
      return { ...next, review: compareAfterAnswer(next.review!, groupId, context) };
    };
    const who = { userId: actor.userId, via: "manual" as const };
    const next = await this.mutate(actor, batchId, answer, who, {
      extraEvents: (b) => [this.event(b, who, "retailer_question_answered", "Answered which store this belongs to", { target: target === null ? null : { kind: "group", id: target }, after: { choice, retailer: name ?? null } })],
    });
    return this.viewOf(next);
  }

  async extraction(actor: Actor, batchId: string): Promise<ExtractionRecord | null> {
    await this.requireBatch(actor, batchId);
    return this.deps.repo.getExtraction(batchId);
  }

  startManualEntry(actor: Actor, batchId: string) {
    return this.mutate(actor, batchId, (b) => startManualReview(b, this.now()), { userId: actor.userId, via: "manual" });
  }

  /**
   * Notes shown on the document review screen. Used when Claude has already read the invoice
   * and the confirmed fields are stored here; the notes keep the invoice number, date and totals
   * that the retailer table itself does not have a column for.
   */
  /**
   * Places a Claude invoice the same way a normal reading does: match the retailer to one already
   * on record, or keep it as a new retailer, and record the invoice date. No reader is called.
   */
  async placeConfirmedInvoice(actor: Actor, batchId: string, invoiceDate: string | null): Promise<Batch> {
    const current = await this.requireBatch(actor, batchId);
    if (current.status !== "in_review" || !current.review) {
      throw new ServiceError("INVALID_STATE", "Cannot link the retailer until the invoice is in review.");
    }
    if (current.review.understanding) return current;
    const context = await this.integrationContextFor(current);
    return this.mutate(
      actor,
      batchId,
      (batch) => {
        if (batch.status !== "in_review" || !batch.review) {
          throw new BatchError("INVALID_STATE", "Cannot link the retailer until the invoice is in review.");
        }
        if (batch.review.understanding) return batch;
        const groups = batch.review.groups.map((group) => {
          const name = group.retailerName.value?.trim();
          if (!name) return group;
          const canonical = canonicalRetailerName(name, context.knownRetailers);
          if (canonical === name) return group;
          return { ...group, retailerName: { ...group.retailerName, value: canonical, raw: canonical, status: "present" as const } };
        });
        const understood = understandDocument({ ...batch.review, groups }, mcpExtractionOutput(batch.review, invoiceDate), context);
        const settled = keepConfirmedRetailers(understood);
        let review = settled.review;
        for (const groupId of settled.groupIds) review = compareAfterAnswer(review, groupId, context);
        const at = this.now().toISOString();
        const revision = batch.revision + 1;
        return {
          ...batch,
          review,
          revision,
          updatedAt: at,
          edits: [...batch.edits, { at, revision, kind: "system", action: "retailer_placed", summary: "Linked the invoice to its retailer" }],
        };
      },
      { userId: actor.userId, via: "system" },
    );
  }

  /** Documents Claude added before placement was saved are linked the first time they are opened. */
  private async ensureMcpPlacement(actor: Actor, batch: Batch): Promise<Batch> {
    if (batch.status !== "in_review" || !batch.review || batch.review.understanding || !isMcpReview(batch.review)) return batch;
    try {
      return await this.placeConfirmedInvoice(actor, batch.id, mcpInvoiceDate(batch.review));
    } catch (error) {
      if (error instanceof ServiceError && error.code === "CONFLICT") return this.requireBatch(actor, batch.id);
      throw error;
    }
  }

  async setDocumentNotes(actor: Actor, batchId: string, notes: string[]): Promise<Batch> {
    const cleaned = notes.map((n) => n.trim()).filter(Boolean).slice(0, 20).map((n) => n.slice(0, 300));
    return this.mutate(
      actor,
      batchId,
      (batch) => {
        if (batch.status !== "in_review" || !batch.review) {
          throw new BatchError("INVALID_STATE", `Cannot record document notes while the batch is "${batch.status}".`);
        }
        const at = this.now().toISOString();
        const revision = batch.revision + 1;
        return {
          ...batch,
          review: { ...batch.review, documentNotes: cleaned },
          revision,
          updatedAt: at,
          edits: [...batch.edits, { at, revision, kind: "system", action: "document_notes", summary: "Recorded invoice notes" }],
        };
      },
      { userId: actor.userId, via: "system" },
    );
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
      if (this.jobsEnabledFor(actor.orgId)) await this.endActiveJobs(actor.orgId, batchId, "cancelled");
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
          // A request id belongs to the user who used it first (another user's key is never replayed).
          if (existing.requestFingerprint !== fp || existing.createdBy !== actor.userId) throw this.keyReused();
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
        if ((prior.requestFingerprint ?? fp) !== fp || prior.actor.userId !== actor.userId) throw this.keyReused();
        return { status: "applied", batch, replayed: true };
      }
    }
    const next = await this.mutate(actor, batchId, (b) => applyEdit(b, op, expectedRevision, this.now(), this.newId), { userId: actor.userId, via: "manual" }, { requestId, requestFingerprint: fp });
    return { status: "applied", batch: next, replayed: false };
  }

  /**
   * A new proposal is refused only when a racing request with the same requestId stored
   * its own first (unique per document and key): answer with that one.
   */
  private async proposalStoredByRace(batchId: string, requestId: string | null, userId: string): Promise<Proposal> {
    const stored = requestId ? await this.deps.repo.findProposalByRequestId(batchId, requestId) : null;
    if (!stored) throw new ServiceError("CONFLICT", "The proposed change could not be saved. Please try again.");
    if (stored.createdBy !== userId) throw this.keyReused();
    return stored;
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
    if (!(await this.deps.repo.saveProposal(proposal, undefined, [this.proposalEvent(batch, actor.userId, proposal, "proposal_created")]))) {
      return this.proposalStoredByRace(batch.id, requestId, actor.userId);
    }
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
    extra: { requestId?: string; transcript?: string | null; transcriptionId?: string | null; requestFingerprint?: string; notes?: string[]; alternatives?: string[]; corrected?: boolean; prefill?: boolean; batch?: Batch; unsure?: boolean },
  ): Promise<ActionOutcome> {
    const parsed = ActionSchema.safeParse(rawAction);
    if (!parsed.success) {
      throw new ServiceError("VALIDATION_FAILED", "This change is not permitted or is incomplete.", { fieldErrors: fieldErrorsOf(parsed.error) });
    }
    // The caller may pass the batch it has just loaded for this actor: one load per operation (OPEN-Q54).
    const batch = extra.batch?.id === batchId ? extra.batch : await this.requireBatch(actor, batchId);
    if (batch.status !== "in_review" || !batch.review) {
      throw new ServiceError("INVALID_STATE", `Changes are only possible while the document is in review (it is "${batch.status}").`);
    }
    const action = parsed.data;
    if (extra.requestId) {
      // A retried request (same key) returns the proposal it already made instead of a second one.
      const existing = await this.deps.repo.findProposalByRequestId(batchId, extra.requestId);
      if (existing) {
        // Same fingerprint as stored below: a command's (text + selected line), else the action's (P-052).
        if (existing.createdBy !== actor.userId || existing.requestFingerprint !== (extra.requestFingerprint ?? fingerprint(action))) throw this.keyReused();
        return { status: "proposal_created", proposal: existing };
      }
    }
    const plan = action.action === "revert_change" ? await this.planRevert(batch, action.audit_event_id) : planAction(batch.review, action as DataAction, via, this.newId);
    const transcript = extra.transcript ?? null;
    if (plan.kind === "invalid") throw new ServiceError("VALIDATION_FAILED", plan.message, { fieldErrors: plan.fieldErrors });
    if (plan.kind === "clarification_required") {
      const dataAction = action as DataAction;
      // A part of the command that was not saved (D-051) stays visible while the person is asked, and after they answer.
      const message = [plan.message, ...(extra.notes ?? []).filter((n) => n.startsWith(NOT_SAVED))].join("\n");
      const base = { status: "clarification_required" as const, slot: plan.slot, query: plan.query, reason: plan.reason, candidates: plan.candidates, message, transcript, understood: describeAction(dataAction, batch.review), action: dataAction };
      // Nothing to choose from (not found): the employee has to rephrase; no context is kept.
      // Choices are kept for ambiguous names and for suggestions from a known misheard spelling (D-051).
      if ((plan.reason !== "ambiguous" && !plan.suggested) || plan.candidates.length === 0) return { ...base, clarificationId: null, expiresAt: null };
      const now = this.now();
      const clarification: Clarification = {
        id: this.newId(),
        orgId: orgOf(batch),
        batchId,
        createdBy: actor.userId,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + CLARIFICATION_TTL_MS).toISOString(),
        via,
        status: "pending",
        baseRevision: batch.revision,
        action: dataAction,
        slot: plan.slot,
        query: plan.query,
        candidates: plan.candidates,
        message: extra.unsure ? `${message}\n${UNSURE}` : message,
        understood: base.understood,
        transcript,
        transcriptionId: extra.transcriptionId ?? null,
        resolution: null,
        decidedAt: null,
      };
      await this.deps.repo.saveClarification(clarification, undefined, [this.clarificationEvent(batch, actor.userId, clarification, "clarification_requested")]);
      return { ...base, clarificationId: clarification.id, expiresAt: clarification.expiresAt };
    }
    // A number the employee typed as a correction is theirs, and on the voice-first screen a number already checked for
    // doubt is shown filled in (D-079): neither is asked for again.
    const valueCheck = extra.corrected || extra.prefill ? valueCheckOf(batch, plan.ops, "text_command", false) : valueCheckOf(batch, plan.ops, via, Boolean(extra.notes?.length));
    // A spoken number that sounds like another ("34" / "30 for", "fourteen" / "forty") names both (D-068).
    if (valueCheck && via === "voice" && !extra.corrected && !extra.prefill) {
      const alternatives = mergeAlternatives(valueCheck.value, extra.alternatives, soundAlikeNumbers(valueCheck.value));
      if (alternatives.length) valueCheck.alternatives = alternatives;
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
      valueCheck,
      // A sound-alike question, then interpreter notes (e.g. a possibly misheard number), so the employee reads them before confirming.
      reasons: [
        ...(valueCheck?.alternatives?.length ? [doubtQuestion(valueCheck.field, valueCheck.value, valueCheck.alternatives)] : []),
        ...(extra.notes ?? []),
        ...(action.action === "revert_change" ? [...plan.reasons, "Reverting restores an earlier value."] : plan.reasons),
      ],
      transcriptionId: extra.transcriptionId ?? null,
      transcript,
      requestId: extra.requestId ?? null,
      requestFingerprint: extra.requestId ? (extra.requestFingerprint ?? fingerprint(action)) : null,
      appliedRevision: null,
      decidedAt: null,
      decidedBy: null,
    };
    if (!(await this.deps.repo.saveProposal(proposal, undefined, [this.proposalEvent(batch, actor.userId, proposal, "proposal_created")]))) {
      return { status: "proposal_created", proposal: await this.proposalStoredByRace(batchId, extra.requestId ?? null, actor.userId) };
    }
    await this.housekeeping();
    return { status: "proposal_created", proposal };
  }

  /**
   * Applies a pending proposal exactly once. Re-confirming an applied proposal is a no-op that returns the same result.
   * Spoken/typed quantity or rate changes also need `confirmedValue` equal to the proposed value (D-033).
   */
  async confirmProposal(actor: Actor, batchId: string, proposalId: string, opts: { confirmedValue?: string; onLoad?: (b: Batch) => void } = {}): Promise<ProposalDecision> {
    const batch = await this.requireBatch(actor, batchId);
    opts.onLoad?.(batch);
    const proposal = await this.requireProposal(actor, batchId, proposalId);
    if (proposal.status === "applied") return { status: "applied", alreadyDecided: true, proposal, view: await this.viewOf(batch) };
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
    const decided: Proposal = { ...proposal, preview: withSavedRowIds(proposal, batch, next), status: "applied", appliedRevision: next.revision, decidedAt: this.now().toISOString(), decidedBy: actor.userId };
    const events = this.eventsFromEdits(batch, next, { userId: actor.userId, via: proposal.via }, { proposalId, requestId: proposal.requestId, requestFingerprint: proposal.requestFingerprint });
    // Atomic: refused if the proposal was rejected/expired meanwhile, or the batch changed (P-015).
    const live = await this.liveDraftExtras(batch, next, { userId: actor.userId, via: proposal.via });
    const saved = await this.deps.repo.saveBatch(next, batch, { events: [...events, ...live.events], proposal: decided, proposalExpectedStatus: "pending", ...(live.plan ? { liveDrafts: live.plan } : {}) });
    if (!saved) {
      const latest = await this.deps.repo.getProposal(proposalId);
      if (latest?.status === "applied") return { status: "applied", alreadyDecided: true, proposal: latest, view: await this.view(actor, batchId) };
      if (latest && latest.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${latest.status}; it was not applied.`);
      throw new ServiceError("CONFLICT", "The document changed while this change was being applied. Preview it again.");
    }
    return { status: "applied", alreadyDecided: false, proposal: decided, view: await this.viewOf(next) };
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
    if (!check || !op || (op.op !== "set_row_field" && !(op.op === "add_row" && op.values && op.groupId))) {
      throw new ServiceError("VALIDATION_FAILED", "Only a spoken or typed quantity or rate change can be corrected here.");
    }
    const corrected = value.trim();
    if (Number(corrected) === Number(check.value)) throw new ServiceError("VALIDATION_FAILED", `The ${check.field} is already ${check.value}.`, { fieldErrors: { value: "Unchanged" } });
    const action: DataAction =
      op.op === "add_row"
        ? { action: "add_order_line", retailer: { id: op.groupId! }, product_name: op.values!.productName, quantity: corrected, unit: op.values!.unit }
        : { action: "update_order_line", product: { id: op.rowId }, field: check.field === "quantity" ? "quantity" : "selling_rate", new_value: corrected, new_status: "present" };
    const outcome = await this.previewAction(
      actor,
      batchId,
      action,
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

  async rejectProposal(actor: Actor, batchId: string, proposalId: string, onLoad?: (b: Batch) => void): Promise<ProposalDecision> {
    // Loaded once: rejecting does not change the document, so the same batch serves the event and the view.
    const batch = await this.requireBatch(actor, batchId);
    onLoad?.(batch);
    const proposal = await this.requireProposal(actor, batchId, proposalId);
    if (proposal.status === "rejected") return { status: "rejected", alreadyDecided: true, proposal, view: await this.viewOf(batch) };
    if (proposal.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${proposal.status}.`);
    const decided: Proposal = { ...proposal, status: "rejected", decidedAt: this.now().toISOString(), decidedBy: actor.userId };
    if (!(await this.deps.repo.saveProposal(decided, "pending", [this.proposalEvent(batch, actor.userId, decided, "proposal_rejected")]))) {
      const latest = await this.deps.repo.getProposal(proposalId);
      if (latest?.status === "rejected") return { status: "rejected", alreadyDecided: true, proposal: latest, view: await this.view(actor, batchId) };
      throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${latest?.status ?? "decided"}; it cannot be rejected.`);
    }
    return { status: "rejected", alreadyDecided: false, proposal: decided, view: await this.viewOf(batch) };
  }


  // -------------------------------------------------------------------------
  // Clarifications (OPEN-Q44)

  /**
   * Answers a clarification by choosing one of its candidates. The kept action is
   * re-planned with that target against the current document, giving a proposal
   * (which still needs confirmation) or a follow-up clarification. Refused when the
   * question expired, was cancelled or answered differently, or the document changed.
   * A retried identical answer returns the same result without creating anything new.
   */
  async resolveClarification(actor: Actor, batchId: string, clarificationId: string, candidateId: string, opts: { prefill?: boolean; applyResolved?: boolean } = {}): Promise<ActionOutcome> {
    const batch = await this.requireBatch(actor, batchId);
    const c = await this.requireClarification(actor, batchId, clarificationId);
    if (c.status === "resolved") return this.replayClarification(actor, batchId, c, candidateId, opts);
    if (c.status !== "pending") throw new ServiceError("CLARIFICATION_CLOSED", `This question was ${c.status}. Type the instruction again.`);
    if (!c.candidates.some((x) => x.id === candidateId)) {
      throw new ServiceError("VALIDATION_FAILED", "Choose one of the offered options.", { fieldErrors: { candidateId: "Not one of the offered options" } });
    }
    const at = this.now().toISOString();
    if (this.now().getTime() > Date.parse(c.expiresAt)) {
      const expired: Clarification = { ...c, status: "expired", decidedAt: at };
      await this.deps.repo.saveClarification(expired, "pending", [this.clarificationEvent(batch, SYSTEM_USER, expired, "clarification_expired")]);
      throw new ServiceError("CLARIFICATION_CLOSED", "This question expired. Type the instruction again.");
    }
    if (batch.revision !== c.baseRevision || batch.status !== "in_review") {
      const superseded: Clarification = { ...c, status: "superseded", decidedAt: at };
      await this.deps.repo.saveClarification(superseded, "pending", [this.clarificationEvent(batch, SYSTEM_USER, superseded, "clarification_superseded")]);
      throw new ServiceError("STALE_CLARIFICATION", "The document changed after this question was asked. Type the instruction again.");
    }
    // Claim the answer first, so concurrent answers cannot both create proposals.
    const claimed: Clarification = { ...c, status: "resolved", decidedAt: at, resolution: { candidateId, proposalId: null, clarificationId: null } };
    if (!(await this.deps.repo.saveClarification(claimed, "pending", [this.clarificationEvent(batch, actor.userId, claimed, "clarification_answered")]))) {
      const latest = await this.deps.repo.getClarification(clarificationId);
      if (latest?.status === "resolved") return this.replayClarification(actor, batchId, latest, candidateId, opts);
      throw new ServiceError("CLARIFICATION_CLOSED", `This question was ${latest?.status ?? "closed"}. Type the instruction again.`);
    }
    // A line chosen from a misheard-spelling suggestion (D-051) keeps the doubt: the number must be typed again.
    const chosen = c.candidates.find((x) => x.id === candidateId)!;
    const suggested = c.slot === "product" && suggestByVariant(c.query, [{ id: chosen.id, name: chosen.label }]).length > 0;
    const carried = c.message.split("\n").filter((l) => l.startsWith(NOT_SAVED));
    const all = [...(suggested ? [`You chose "${chosen.label}" for the heard "${c.query}". Check the number before applying.`] : []), ...carried];
    const notes = all.length ? all : undefined;
    // Voice-first (D-079): the number already heard is shown filled in — except after a misheard-name suggestion (D-051).
    const outcome = await this.previewAction(actor, batchId, withChosenTarget(c.action, c.slot, candidateId), c.via, { transcript: c.transcript, transcriptionId: c.transcriptionId, notes, prefill: opts.prefill && !suggested, batch });
    const resolution = {
      candidateId,
      proposalId: outcome.status === "proposal_created" ? outcome.proposal.id : null,
      clarificationId: outcome.status === "clarification_required" ? outcome.clarificationId : null,
    };
    await this.deps.repo.saveClarification({ ...claimed, resolution }, "resolved");
    return opts.applyResolved ? this.applySettled(actor, batchId, claimed, outcome) : outcome;
  }

  /**
   * On Retailers an answer that leaves nothing in doubt saves the change (D-099), through the same confirmation as a
   * tap, so its validation, audit and undo are the same. Anything still uncertain stays waiting for the employee.
   */
  private async applySettled(actor: Actor, batchId: string, c: Clarification, outcome: ActionOutcome): Promise<ActionOutcome> {
    if (outcome.status !== "proposal_created" || outcome.proposal.status !== "pending") return outcome;
    const { proposal } = outcome;
    if (c.message.split("\n").includes(UNSURE) || !isSettledQuantity(proposal) || proposal.reasons.some((r) => r.startsWith(NOT_SAVED))) return outcome;
    try {
      const decision = await this.confirmProposal(actor, batchId, proposal.id, { confirmedValue: proposal.valueCheck?.value });
      return { status: "applied", proposal: decision.proposal, view: decision.view, transcript: c.transcript ?? "" };
    } catch (error) {
      // The document changed in between: the change stays waiting for the employee, as for a command applied at once.
      if (error instanceof ServiceError && (error.code === "CONFLICT" || error.code === "STALE_REVISION")) return outcome;
      throw error;
    }
  }

  /** Cancels an open clarification; repeating it is an idempotent success. Nothing else changes. */
  async cancelClarification(actor: Actor, batchId: string, clarificationId: string): Promise<{ status: "cancelled"; alreadyCancelled: boolean }> {
    const batch = await this.requireBatch(actor, batchId);
    const c = await this.requireClarification(actor, batchId, clarificationId);
    if (c.status === "cancelled") return { status: "cancelled", alreadyCancelled: true };
    if (c.status !== "pending") throw new ServiceError("CLARIFICATION_CLOSED", `This question was already ${c.status}.`);
    const cancelled: Clarification = { ...c, status: "cancelled", decidedAt: this.now().toISOString() };
    if (!(await this.deps.repo.saveClarification(cancelled, "pending", [this.clarificationEvent(batch, actor.userId, cancelled, "clarification_cancelled")]))) {
      const latest = await this.deps.repo.getClarification(clarificationId);
      if (latest?.status === "cancelled") return { status: "cancelled", alreadyCancelled: true };
      throw new ServiceError("CLARIFICATION_CLOSED", `This question was already ${latest?.status ?? "closed"}.`);
    }
    return { status: "cancelled", alreadyCancelled: false };
  }

  /** Returns what an earlier identical answer produced; a different answer is refused. */
  private async replayClarification(actor: Actor, batchId: string, c: Clarification, candidateId: string, opts: { applyResolved?: boolean } = {}): Promise<ActionOutcome> {
    const r = c.resolution;
    if (!r || r.candidateId !== candidateId) throw new ServiceError("CLARIFICATION_CLOSED", "This question was already answered. Type the instruction again to change it.");
    if (r.proposalId) {
      const proposal = await this.deps.repo.getProposal(r.proposalId);
      if (proposal && !opts.applyResolved) return { status: "proposal_created", proposal };
      if (proposal?.status === "applied") return { status: "applied", proposal, view: await this.viewOf(await this.requireBatch(actor, batchId)), transcript: c.transcript ?? "" };
      if (proposal) return this.applySettled(actor, batchId, c, { status: "proposal_created", proposal }); // a save that failed is tried again
    }
    if (r.clarificationId) {
      const next = await this.deps.repo.getClarification(r.clarificationId);
      if (next) {
        return {
          status: "clarification_required", slot: next.slot, query: next.query, reason: "ambiguous", candidates: next.candidates, message: next.message,
          transcript: next.transcript, understood: next.understood, action: next.action, clarificationId: next.id, expiresAt: next.expiresAt,
        };
      }
    }
    throw new ServiceError("CLARIFICATION_CLOSED", "This question was already answered. Type the instruction again.");
  }

  private async requireClarification(actor: Actor, batchId: string, clarificationId: string): Promise<Clarification> {
    const c = await this.deps.repo.getClarification(clarificationId);
    if (!c || c.batchId !== batchId || c.orgId !== actor.orgId) throw new ServiceError("NOT_FOUND", "Question not found.");
    if (c.createdBy !== actor.userId) throw new ServiceError("FORBIDDEN", "Only the person who gave this instruction can answer this question.");
    return c;
  }

  private clarificationEvent(batch: Batch, userId: string, c: Clarification, action: string): AuditEvent {
    return this.event(batch, { userId, via: userId === SYSTEM_USER ? "system" : c.via }, action, `${action.replace("_", " ")}: ${c.understood} (${c.message})`, {
      after: { clarificationId: c.id, status: c.status, slot: c.slot, candidateId: c.resolution?.candidateId ?? null, transcript: c.transcript },
    });
  }

  /** Plans restoring the value recorded before an audited field change (rollback strategy). */
  private async planRevert(batch: Batch, eventId: string) {
    const event = (await this.deps.repo.listAuditEvents({ batchId: batch.id })).find((e) => e.id === eventId);
    if (!event) throw new ServiceError("NOT_FOUND", "Audit event not found.");
    const target = event.target;
    if (event.action === "delete_row") return this.planRestoreRow(batch, event);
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

  /** Undo of a deleted line (D-077): put the exact line back where it was, after confirmation. */
  private planRestoreRow(batch: Batch, event: AuditEvent) {
    const saved = event.before as { row?: ProductRow; index?: number } | null;
    if (!saved?.row) throw new ServiceError("REVERT_NOT_POSSIBLE", "This line was deleted before deletions could be undone; add it again instead.");
    const review = batch.review!;
    if (review.rows.some((r) => r.id === saved.row!.id)) throw new ServiceError("REVERT_NOT_POSSIBLE", "This line is already back on the document.");
    if (saved.row.groupId !== null && !review.groups.some((g) => g.id === saved.row!.groupId)) {
      throw new ServiceError("REVERT_NOT_POSSIBLE", "The retailer of this line is no longer on the document; add the line again instead.");
    }
    const op: AnyOp = { op: "restore_row", row: saved.row, index: saved.index ?? review.rows.length };
    const name = saved.row.productName.value ?? "unnamed product";
    return {
      kind: "plan" as const,
      ops: [op],
      preview: {
        summary: `Revert: ${event.summary}`,
        ...describeConfirmation(review, op),
        changes: [{ target: { kind: "row" as const, id: saved.row.id }, label: `${name} — line`, before: "removed", after: "restored" }],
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
        if (existing.audioSha256 !== audioSha256 || existing.createdBy !== actor.userId) throw this.keyReused();
        return existing; // retried upload: no second (billable) transcription
      }
      // Concurrent retries share one provider call (P-021).
      const key = `${actor.orgId}:${input.requestId}`;
      const inflight = this.inflightTranscriptions.get(key);
      if (inflight) {
        const t = await inflight;
        if (t.audioSha256 !== audioSha256 || t.createdBy !== actor.userId) throw this.keyReused();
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
    // Only WAV's length can be checked here, and it is all the app records: the demo takes nothing it cannot measure (D-086).
    if (actor.demoWorkspace && speech.provider !== "mock" && kind && kind !== "audio/wav") throw new ServiceError("UNSUPPORTED_AUDIO", "Only the app's own recordings can be used in the demo.");
    if (kind === "webm") throw new ServiceError("UNSUPPORTED_AUDIO", "WebM recordings are not supported by the speech service. Record as OGG, M4A, MP3 or WAV.");
    if (!kind) throw new ServiceError("UNSUPPORTED_AUDIO", "Unsupported audio format. Use WAV, MP3, OGG, FLAC, AAC or M4A.");
    if (kind === "audio/wav") {
      const seconds = wavDurationSeconds(input.audio);
      if (seconds === null) throw new ServiceError("UNSUPPORTED_AUDIO", "The WAV recording is damaged or not plain PCM audio. Record again.");
      // A header with no samples would reach (and may be billed by) the provider for nothing.
      if (seconds === 0) throw new ServiceError("EMPTY_FILE", "The recording contains no sound. Record again, or type the command.");
      if (seconds > MAX_AUDIO_SECONDS) throw new ServiceError("AUDIO_TOO_LONG", `The recording is ${Math.round(seconds)} seconds; keep voice commands under ${MAX_AUDIO_SECONDS} seconds.`);
    }
    const language = (input.language ?? this.deps.defaultLanguage ?? "en-IN") as SpeechLanguage;
    // Names on the open document help recognition; the batch must belong to this organisation.
    let docNames: string[] = [];
    if (input.batchId) {
      const batch = await this.requireBatch(actor, input.batchId);
      const review = batch.review;
      if (review) docNames = [...review.groups.map((g) => g.retailerName.value ?? ""), ...review.rows.map((r) => r.productName.value ?? "")];
    }
    // D-157: the organisation's own retailer names, and the invoice words, help recognition everywhere — a spoken
    // "Sharma General Store ka invoice upload karo" was heard as "retail ka invoice" with no names to boost (live, 2026-11-27).
    const hints = await this.retailerHints(actor).catch(() => [] as string[]);
    const vocabulary = biasVocabulary([...docNames.slice(0, 20), ...hints, "invoice", "retailer", "upload", ...docNames.slice(20)]);
    if (!SPEECH_LANGUAGES.includes(language)) {
      throw new ServiceError("VALIDATION_FAILED", "Unsupported language.", { fieldErrors: { language: `Use one of ${SPEECH_LANGUAGES.join(", ")}` } });
    }
    const requestId = input.requestId ?? this.newId();
    const gate = await this.beginVoice(actor, "transcribe", speech, input.requestId);
    let result;
    try {
      if (!speech.gatesRequests) await gate.beforeRequest();
      result = await speech.transcribe({ audio: input.audio, mimeType: kind, language, requestId, vocabulary, beforeRequest: gate.beforeRequest });
      await gate.settle(true);
    } catch (error) {
      await gate.settle(false);
      if (error instanceof ServiceError) throw error;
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
  /** The command's words: typed text, or a transcription recorded by this same user (D-037). */
  private async commandText(actor: Actor, input: { text?: string; transcriptionId?: string; transcriptionIds?: string[] }): Promise<{ text: string; via: ChangeVia; transcriptionId: string | null }> {
    let text = input.text?.trim() ?? "";
    let via: ChangeVia = "text_command";
    let transcriptionId: string | null = null;
    const ids = input.transcriptionIds?.length ? input.transcriptionIds : input.transcriptionId ? [input.transcriptionId] : [];
    if (ids.length) {
      const parts: string[] = [];
      for (const id of ids) {
        const t = await this.deps.repo.getTranscription(id);
        if (!t || t.orgId !== actor.orgId) throw new ServiceError("NOT_FOUND", "Transcription not found.");
        // Only the person who recorded it can turn it into a change (D-037).
        if (t.createdBy !== actor.userId) throw new ServiceError("FORBIDDEN", "Only the person who recorded this instruction can use it.");
        parts.push(t.transcript.trim());
      }
      // A command spoken with pauses arrives in parts (D-081): read as the one sentence it is.
      text = parts.filter(Boolean).join(" ");
      via = "voice";
      transcriptionId = ids[0];
    }
    if (!text) throw new ServiceError("VALIDATION_FAILED", "Provide a command text or a transcription.", { fieldErrors: { text: "Required" } });
    if (text.length > 500) throw new ServiceError("VALIDATION_FAILED", "The command is too long.", { fieldErrors: { text: "At most 500 characters" } });
    return { text, via, transcriptionId };
  }

  /**
   * A command given outside a document under review (D-046): Upload, Documents, or a document
   * that is not read yet. Never changes data itself. A document in review is handed to
   * `interpretCommand` (same proposals, confirmations and audit). Otherwise: navigation, an
   * OFFER to read the current document, a hand-off to the agent task, or a request to open the
   * document first — a command that needs a target never guesses one.
   */
  async interpretWorkspaceCommand(actor: Actor, input: WorkspaceCommandInput): Promise<WorkspaceOutcome> {
    const interpreter = this.deps.interpreter;
    if (!interpreter) throw new ServiceError("FEATURE_DISABLED", "Command interpretation is turned off on this installation.");
    const batchId = input.context?.batchId;
    const batch = batchId ? await this.requireBatch(actor, batchId) : null;
    if (batch && batch.status === "in_review" && batch.review) {
      // D-156: the document flow checks for a voice upload or search first (strict words), like every assistant.
      return this.interpretCommandOrUpload(actor, batch.id, { text: input.text, transcriptionId: input.transcriptionId, requestId: input.requestId, context: { focusedRowId: input.context?.focusedRowId, conversationId: input.context?.conversationId, timeZone: input.context?.timeZone } });
    }
    const { text, transcriptionId } = await this.commandText(actor, input);
    if (!this.limiter.take(`interpret:${actor.orgId}:${actor.userId}`)) {
      throw new ServiceError("RATE_LIMITED", "Too many commands. Wait a minute and try again.");
    }
    // D-152: an upload-from-my-computer command is decided by deterministic rules, before (and whatever) the interpreter.
    const upload = await this.uploadCommand(actor, text, input);
    if (upload) return upload;
    let interpretation;
    try {
      interpretation = await interpreter.interpret(text, { retailers: [], products: [] });
    } catch (error) {
      if (error instanceof InterpreterError) throw new ServiceError("INTERPRETER_FAILED", error.message);
      throw error;
    }
    const openFirst = (what: string): WorkspaceOutcome => ({ status: "needs_document", message: `${what} Open the document first (Documents → choose it), then say it again.`, transcript: text });
    switch (interpretation.kind) {
      case "navigate":
        return { status: "navigate", to: interpretation.to, ...(interpretation.retailer ? { retailer: interpretation.retailer } : {}), transcript: text };
      case "query":
        // Outside a document, "what needs review" means the list of documents needing review.
        return interpretation.query === "needs_review" ? { status: "navigate", to: "needs_review", transcript: text } : openFirst("Which document?");
      case "task":
        return { status: "agent_task", transcript: text, transcriptionId };
      case "read_document": {
        if (!batch) return openFirst("Which document should be read?");
        if (batch.status === "uploaded" || canRetryExtraction(batch, this.now())) {
          return { status: "read_offered", batchId: batch.id, documentName: batch.document.originalName, transcript: text };
        }
        const info: Record<string, string> = {
          extracting: "This document is being read right now.",
          populated: "This document was already read, reviewed and approved.",
          cancelled: "This upload was cancelled; it will not be read.",
        };
        return { status: "info", message: info[batch.status] ?? "This document has already been read.", transcript: text };
      }
      case "action":
      case "ask":
      case "undo":
      case "approve":
        return batch
          ? { status: "info", message: `Changes are only possible while the document is in review (it is "${batch.status}").`, transcript: text }
          : openFirst("Which document is this about?");
      case "unsupported":
        return { status: "unsupported", reason: interpretation.reason, transcript: text };
    }
  }

  /**
   * D-152 / D-153 (retailer invoices, 2026-11-27): the upload-from-computer command, or null when the words are not one.
   * Retailer invoices are searched for in the person's shared folders (browser side); a retailer order slip, which the
   * reading workflow also reads, is chosen with the ordinary file picker (no search); payment receipts, supplier and
   * product invoices are refused: only retailer sales invoices are supported in this workflow. A missing or
   * contradictory type, or a future "kal", is asked about. The action's id comes from the request (the transcription,
   * else the request id), so a repeated command is the same action; it is scoped to this user and organisation and
   * expires (UPLOAD_ACTION_TTL_MS).
   */
  private async uploadCommand(actor: Actor, text: string, input: WorkspaceCommandInput, opts: { strict?: boolean } = {}): Promise<WorkspaceOutcome | null> {
    const intent = parseUploadIntent(text, { strict: opts.strict });
    if (!intent) return null;
    // The command's language as said: Hindi in Latin letters is Hinglish, and is answered in Hinglish (Latin letters).
    const heard = detectLanguage(text);
    const lang = voiceUploadLang(heard.language === "hi" && heard.script === "roman" ? "hinglish" : heard.language);
    const reply = (e: Parameters<typeof voiceUploadText>[0]) => ({ text: voiceUploadText(e, lang), lang });
    if (intent.kind === "unsupported_source") return { status: "unsupported", reason: reply({ kind: "source_not_supported", source: intent.source }).text, transcript: text };
    if (intent.kind === "clarify") {
      // Only a retailer's sales invoice or order slip can be meant here.
      const options = intent.options.filter((o) => UPLOADABLE_TYPES.has(o));
      return { status: "upload_clarification", about: "type", options, reply: reply({ kind: "clarify", options }), transcript: text };
    }
    if (!UPLOADABLE_TYPES.has(intent.documentType)) return { status: "unsupported", reason: reply({ kind: "type_not_supported", documentType: intent.documentType }).text, transcript: text };
    const invoice = intent.documentType === "retailer_invoice";
    // Searching is for retailer invoices only: "order slip dhoondo" is answered, not searched.
    if (!invoice && intent.mode === "find") return { status: "unsupported", reason: reply({ kind: "search_invoices_only" }).text, transcript: text };
    // The day asked for, in the person's own timezone (the browser's, else the app's default).
    const timeZone = safeTimeZone(input.context?.timeZone);
    const day = parseDocumentDate(text, this.now(), timeZone);
    if (day.kind === "unclear") return { status: "upload_clarification", about: "date", options: [], reply: reply({ kind: "date_unclear", phrase: day.phrase }), transcript: text };
    const hints = await this.retailerHints(actor);
    // The retailer named, matched to this organisation's records when possible (deterministic word match), else as said.
    const said = intent.retailer ?? null;
    const resolved = said ? resolveRetailerName(said, hints) : null;
    const known = resolved?.name ?? null;
    const requestId = input.transcriptionId ?? input.requestId ?? this.newId();
    const conversationId = input.context?.conversationId ?? null;
    const criteria = { mode: intent.mode, date: invoice && day.kind === "range" ? day.range : null, retailer: invoice ? (known ?? said) : null, retailerKnown: Boolean(invoice && known), ...(invoice && resolved?.how === "similar" && said ? { retailerHeardAs: said } : {}), folder: invoice ? (intent.folder ?? null) : null, discover: invoice, showOptions: Boolean(invoice && intent.showOptions) };
    const { claims, token } = issueUploadAction({ orgId: actor.orgId, userId: actor.userId, documentType: intent.documentType, requestId, conversationId, language: lang, criteria }, this.now());
    const first = invoice ? reply({ kind: "search_started", documentType: intent.documentType, date: criteria.date, mode: intent.mode, retailer: criteria.retailer, folder: criteria.folder, heardAs: resolved?.how === "similar" ? said : null }) : reply({ kind: "slip_picker" });
    return { status: "upload_requested", action: { ...claims, token }, reply: first, retailerHints: invoice ? hints : [], transcript: text };
  }

  /** D-153: this organisation's own retailer names (its records, else the names on its documents), at most 50. */
  private async retailerHints(actor: Actor): Promise<string[]> {
    const records = await this.deps.repo.listRetailerRecords(actor.orgId).then((r) => r.map((x) => x.name), () => [] as string[]);
    const read = records.length ? [] : await this.retailers(actor).then((r) => r.map((x) => x.name), () => [] as string[]);
    return [...new Set([...records, ...read].map((n) => n.trim()).filter(Boolean))].slice(0, 50);
  }

  /** D-152: the page's report on a voice upload action (see /api/voice/upload-actions). Changes nothing. */
  acknowledgeUploadAction(actor: Actor, input: { token: string; event: UploadActionEvent; summary?: UploadSearchSummary }): { actionId: string; event: UploadActionEvent; state: "open" | "ended" } {
    const ending = input.event === "cancelled" || input.event === "timed_out";
    const check = verifyUploadAction(input.token, actor, ending ? new Date(0) : this.now());
    if (!check.ok) throw uploadActionRefusal(check.code);
    console.info("voice upload action", JSON.stringify({ action: check.claims.id, event: input.event, documentType: check.claims.documentType, ...(input.summary ? { summary: input.summary } : {}) }));
    return { actionId: check.claims.id, event: input.event, state: ending ? "ended" : "open" };
  }

  /** D-153: the audit entry on the existing document when a voice upload turned out to be a duplicate (nothing stored). */
  private async recordVoiceDuplicate(actor: Actor, existing: Batch, input: { originalName: string; voiceAction?: UploadActionClaims; discovery?: string[]; selected?: VoiceSelectedFile }): Promise<void> {
    const voice = input.voiceAction!;
    const event = this.event(existing, { userId: actor.userId, via: "voice" }, "voice_upload_duplicate", `Voice upload of ${input.originalName.slice(0, 200)}: already uploaded, opened instead`, {
      after: {
        voiceAction: voice.id,
        documentType: voice.documentType,
        voiceSearch: voiceSearchOf(voice),
        outcome: "duplicate",
        ...(input.discovery?.length ? { discovery: input.discovery.filter((l) => (DISCOVERY_LABELS as readonly string[]).includes(l)).slice(0, 10) } : {}),
        ...(input.selected ? { selected: { ...input.selected, name: input.originalName.slice(0, 200) } } : {}),
      },
    });
    await this.deps.repo.appendAuditEvents([event]);
  }

  /** D-152: the upload route's check of a voice upload action: this caller's, genuine and unexpired, or refused. */
  checkUploadAction(actor: Actor, token: string): UploadActionClaims {
    const check = verifyUploadAction(token, actor, this.now());
    if (!check.ok) throw uploadActionRefusal(check.code);
    // D-153: an action for finding a document that is not processed here (a payment invoice) never uploads one.
    if (!check.claims.uploadable || !UPLOADABLE_TYPES.has(check.claims.documentType)) {
      throw new ServiceError("DOCUMENT_TYPE_NOT_PROCESSED", "This document type is not processed here yet. Only retailer invoices and retailer order slips are read. Nothing was uploaded.");
    }
    return check.claims;
  }

  /**
   * Interprets one typed or spoken command (below) and answers in the language it was given in (D-082): the language is
   * read from the command's own words (stored transcript or text), and the reply is worded from the result. Language
   * never changes what is done: the result is computed first, exactly as before, and only described afterwards.
   */
  async interpretCommandOrUpload(actor: Actor, batchId: string, input: CommandInput): Promise<DocumentCommandOutcome> {
    // D-156: a voice upload or search is the same from every assistant, a document's included (the Voice Assistant
    // and Retailer pages): checked first, only for strong upload or search words, so an edit is never taken for one.
    if (!input.context?.tapped && (input.text || input.transcriptionId || input.transcriptionIds?.length)) {
      await this.requireBatch(actor, batchId); // the document must be this organisation's, as for any command
      const said = await this.commandText(actor, input).catch(() => null);
      if (said) {
        const upload = await this.uploadCommand(actor, said.text, { transcriptionId: said.transcriptionId ?? undefined, requestId: input.requestId, context: { conversationId: input.context?.conversationId, timeZone: input.context?.timeZone } }, { strict: true });
        if (upload) return upload as DocumentCommandOutcome;
      }
    }
    return this.interpretCommand(actor, batchId, input);
  }

  /** A document's command (a change, a question …), without the voice upload check (internal and agent callers). */
  async interpretCommand(actor: Actor, batchId: string, input: CommandInput): Promise<ActionOutcome> {
    let before: Batch | undefined; // the document as it was, loaded once by the command: names lines moved or removed
    const outcome = await this.interpretCommandCore(actor, batchId, input, (b) => (before = b));
    if (!before) return outcome;
    return this.withReply(outcome, before, { lastLanguage: input.context?.lastLanguage, tapped: input.context?.tapped });
  }

  /** The language of a command's words, given the names on its document (D-082). */
  private languageOf(text: string | null | undefined, review: Batch["review"], opts: { lastLanguage?: ReplyLanguage }): LanguageContext {
    const names = review ? [...review.groups.map((g) => g.retailerName.value ?? ""), ...review.rows.map((r) => r.productName.value ?? "")] : [];
    return detectLanguage(text ?? "", { names, previous: opts.lastLanguage ?? null });
  }

  /** Adds the language and the reply in it to a command's result; the result itself is unchanged (D-082). */
  private withReply(outcome: ActionOutcome, before: Batch, opts: { lastLanguage?: ReplyLanguage; tapped?: boolean }): ActionOutcome {
    const said = "transcript" in outcome && outcome.transcript ? outcome.transcript : "proposal" in outcome ? outcome.proposal.transcript : null;
    // Nothing was spoken on a tap: the conversation keeps its language.
    const ctx = this.languageOf(opts.tapped ? null : said, before.review, opts);
    const l = ctx.reply;
    const review = before.review ?? null;
    let text: string;
    let working: string | undefined;
    let spoken: string | undefined;
    switch (outcome.status) {
      case "applied": {
        const facts = factsOf(outcome.proposal, review);
        text = appliedText(l, facts);
        working = workingText(l, facts);
        spoken = completionSpoken(l, facts);
        break;
      }
      case "proposal_created":
        text = confirmText(l, factsOf(outcome.proposal, review));
        spoken = readySpoken(l);
        break;
      case "ask":
        text = askText(l, { missing: outcome.missing, product: outcome.carry.product, retailer: outcome.carry.retailer, field: outcome.carry.field, value: outcome.carry.value, options: outcome.options, soundAlike: /^Did you mean/.test(outcome.message) });
        if (asksWhichQuantity(outcome.missing, outcome.carry, outcome.options)) {
          const options = outcome.options!;
          const quantityFor = review ? storedLine(review, outcome.carry) : null;
          if (outcome.notOffered) text = notOfferedText(l, options);
          return { ...outcome, chooseQuantity: true, ...(quantityFor ? { quantityFor } : {}), language: ctx, reply: replyIn(ctx, text, undefined, outcome.notOffered ? text : whichQuantitySpoken(l, options)) };
        }
        break;
      case "clarification_required":
        text = clarifyText(l, { query: outcome.query, slot: outcome.slot, reason: outcome.reason, choose: Boolean(outcome.clarificationId && outcome.candidates.length) });
        break;
      case "unsupported":
        text = refusalText(l, outcome.reason);
        break;
      case "answer":
        text = answerText(l, outcome.query, outcome.items.length, (outcome.table ?? []).filter((t) => t.lines.length > 0 && !/needs review/i.test(t.retailer)).map((t) => `${t.retailer} (${t.lines.length})`).join(", "));
        break;
      case "approval_requested":
        text = approvalText(l);
        break;
      case "navigate":
        text = navigateText(l);
        break;
      default:
        return { ...outcome, language: ctx };
    }
    return { ...outcome, language: ctx, reply: replyIn(ctx, text, working, spoken) };
  }

  /** A confirmed or declined change, said in the language its command was given in (D-082). */
  private decisionWithReply(decision: ProposalDecision, before: Batch, opts: { lastLanguage?: ReplyLanguage }): ProposalDecision {
    if (decision.proposal.via !== "voice" && decision.proposal.via !== "text_command") return decision;
    // Words sent by a button ("undo") are not speech: the conversation keeps its language, as when they were sent (D-094).
    const tapped = decision.proposal.via === "text_command" && opts.lastLanguage;
    const ctx = this.languageOf(tapped ? null : decision.proposal.transcript, before.review, opts);
    if (decision.status !== "applied") return { ...decision, language: ctx, reply: replyIn(ctx, declinedText(ctx.reply)) };
    const facts = factsOf(decision.proposal, before.review ?? null);
    return { ...decision, language: ctx, reply: replyIn(ctx, appliedText(ctx.reply, facts), undefined, completionSpoken(ctx.reply, facts)) };
  }

  private async interpretCommandCore(actor: Actor, batchId: string, input: CommandInput, onLoad?: (b: Batch) => void): Promise<ActionOutcome> {
    const interpreter = this.deps.interpreter;
    if (!interpreter) throw new ServiceError("FEATURE_DISABLED", "Command interpretation is turned off on this installation.");
    const { text, via, transcriptionId } = await this.commandText(actor, input);

    const batch = await this.requireBatch(actor, batchId);
    onLoad?.(batch);
    // A retried command returns the proposal it already produced (no second interpretation).
    const fp = fingerprint({
      text: input.transcriptionId || input.transcriptionIds?.length ? null : text,
      transcriptionId: input.transcriptionIds && input.transcriptionIds.length > 1 ? input.transcriptionIds.join(",") : transcriptionId,
      focusedRowId: input.context?.focusedRowId ?? null,
      ...(input.context?.carry ? { carry: input.context.carry } : {}),
      ...(input.context?.chosenValue ? { chosenValue: input.context.chosenValue } : {}),
      ...(input.context?.offered ? { offered: input.context.offered } : {}),
    });
    if (input.requestId) {
      const existing = await this.deps.repo.findProposalByRequestId(batchId, input.requestId);
      if (existing) {
        if (existing.createdBy !== actor.userId || existing.requestFingerprint !== fp) throw this.keyReused();
        // A retried direct change returns what it did; it is never applied twice.
        if (existing.status === "applied") return { status: "applied", proposal: existing, view: await this.viewOf(batch), transcript: existing.transcript, replayed: true };
        return { status: "proposal_created", proposal: existing, replayed: true };
      }
    }
    if (batch.status !== "in_review" || !batch.review) {
      throw new ServiceError("INVALID_STATE", `Changes are only possible while the document is in review (it is "${batch.status}").`);
    }
    const review = batch.review;
    const focusedRow = review.rows.find((r) => r.id === input.context?.focusedRowId);
    const carry = input.context?.carry;
    const context = {
      retailers: review.groups.map((g) => g.retailerName.value ?? g.retailerName.raw ?? "").filter(Boolean),
      products: review.rows.map((r) => ({
        name: r.productName.value ?? r.productName.raw ?? "",
        retailer: review.groups.find((g) => g.id === r.groupId)?.retailerName.value ?? null,
        quantity: r.quantity.value === null ? null : String(r.quantity.value),
        unit: r.unit.value === null ? null : String(r.unit.value),
      })),
      // "Is retailer": the selected line's retailer, else the one the conversation was about (only if it is on this document).
      focusedRetailer:
        (focusedRow ? review.groups.find((g) => g.id === focusedRow.groupId)?.retailerName.value : null) ??
        (carry?.retailer && review.groups.some((g) => g.retailerName.value === carry.retailer) ? carry.retailer : null),
      focusedProduct: Boolean(focusedRow),
      ...(carry ? { carry } : {}),
    };
    if (!this.limiter.take(`interpret:${actor.orgId}:${actor.userId}`)) {
      throw new ServiceError("RATE_LIMITED", "Too many commands. Wait a minute and try again.");
    }
    // A spoken answer to the two choices is matched here, with no model: it can only ever be one of them (D-096).
    const offered = input.context?.offered;
    const chosen = input.context?.chosenValue ?? (offered ? (matchOffered(text, offered) ?? undefined) : undefined);
    const refuseAnswer = async (): Promise<ActionOutcome> => {
      const message = "That answer was not one of the numbers offered.";
      await this.auditRejection(batch, actor, via, text, transcriptionId, input.requestId, "needs_info", message);
      return { status: "ask", missing: "which_number", message, options: offered, carry: carry ?? {}, transcript: text, notOffered: true };
    };
    let interpretation;
    try {
      // A number chosen on screen completes the previous command; it is what the employee picked, not a recognition.
      if (chosen && carry) interpretation = fromChosenValue(chosen, carry);
      else if (!input.context?.offered) interpretation = await interpreter.interpret(text, context);
      else return await refuseAnswer();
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
      case "ask":
        await reject("needs_info", interpretation.reason);
        return { status: "ask", missing: interpretation.missing, message: interpretation.reason, ...(interpretation.options ? { options: interpretation.options } : {}), carry: interpretation.carry, transcript: text };
      case "query":
        return { ...this.answer(review, interpretation.query), transcript: text };
      case "navigate":
        return { status: "navigate", to: interpretation.to, ...(interpretation.retailer ? { retailer: interpretation.retailer } : {}), transcript: text };
      case "read_document": {
        const reason = "This document has already been read. Correct a value in the table, or say which value to change.";
        await reject("unsupported", reason);
        return { status: "unsupported", reason, transcript: text };
      }
      case "task":
        // "Prepare the draft orders" on one document means: approve this document (asked, never done).
        if (/\b(?:today|slips?|documents?|uploads?|each retailer)\b/i.test(text)) {
          const reason = "That is a task for all of today's documents. Start it from the assistant on the documents page.";
          await reject("unsupported", reason);
          return { status: "unsupported", reason, transcript: text };
        }
      // falls through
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
        let alternatives: string[] | undefined;
        let certain = false;
        let nextCarry: Carry | undefined;
        if (interpretation.kind === "undo") {
          certain = true; // undo names its own target; it is applied like any change and can itself be undone
          const undo = await this.planUndo(actor, batch);
          if ("reason" in undo) {
            await reject("undo_not_possible", undo.reason);
            return { status: "unsupported", reason: undo.reason, transcript: text };
          }
          action = undo.action;
        } else {
          action = interpretation.action;
          notes = interpretation.notes ?? [];
          alternatives = interpretation.alternatives;
          nextCarry = interpretation.carry ?? carryOf(interpretation.action);
          // Older rules say nothing about certainty: only a number read without doubt counts (D-079).
          certain = interpretation.certain ?? (!alternatives?.length && notes.every((n) => /^Understood from|was read as/.test(n)));
          if (chosen) certain = true;
          if ("product" in action && typeof action.product === "object" && action.product.id === FOCUSED_LINE.id) {
            const focused = input.context?.focusedRowId;
            if (!focused || !review.rows.some((r) => r.id === focused)) {
              const message = "Which product do you mean? Select the line first, or say the product name.";
              await reject("clarification_required", message);
              const understood = describeAction({ ...action, product: "this product" } as DataAction, review);
              return { status: "clarification_required", slot: "product", query: "this product", reason: "not_found", candidates: [], message, transcript: text, understood, action: action as DataAction, clarificationId: null, expiresAt: null };
            }
            action = { ...action, product: { id: focused } };
          }
        }
        // Voice-first (D-079): a number that may have been misheard is asked about with the choices, never applied.
        if (input.directApply && !chosen && interpretation.kind === "action") {
          const value = spokenValue(action);
          // The structure-free reader already judged the number by how it was said ("tees" is clear, "30" may be 13);
          // the older rules did not, so every 13–19 / 30–90 they read is treated as a sound-alike (D-068).
          const judged = interpretation.certain !== undefined || notes.some((n) => /^"[^"]+" was read as \d/.test(n));
          const options = value ? mergeAlternatives(value, alternatives, judged ? [] : soundAlikeNumbers(value)) : [];
          if (value && options.length) {
            const message = `Did you mean ${[value, ...options].join(" or ")}? Choose the number, or say it again.`;
            await reject("needs_info", message);
            return { status: "ask", missing: "which_number", message, options: [value, ...options], carry: { ...(nextCarry ?? {}), value: undefined }, transcript: text };
          }
        }
        let outcome: ActionOutcome;
        try {
          outcome = await this.previewAction(actor, batchId, action, via, { requestId: input.requestId, transcript: text, transcriptionId, requestFingerprint: fp, notes, alternatives, prefill: input.directApply, batch, unsure: input.confirmFirst && !certain });
        } catch (error) {
          if (error instanceof ServiceError && (error.code === "VALIDATION_FAILED" || error.code === "REVERT_NOT_POSSIBLE")) await reject("invalid", error.message);
          throw error;
        }
        if (outcome.status === "clarification_required") {
          await reject("clarification_required", outcome.message);
          return nextCarry ? { ...outcome, carry: nextCarry } : outcome;
        }
        if (outcome.status !== "proposal_created") return outcome;
        const resolvedCarry = carryFromProposal(outcome.proposal, review) ?? nextCarry;
        // Applied at once only when the whole command was clear: a value change, an addition or an undo. Removing or
        // moving a line still asks once (one tap); nothing is ever approved or populated here.
        // On Retailers only a settled quantity change is (D-099).
        const direct = input.directApply && certain && ["update_order_line", "add_order_line", "revert_change"].includes(outcome.proposal.action.action) && (!input.confirmFirst || isSettledQuantity(outcome.proposal));
        if (!direct || outcome.proposal.status !== "pending") return { ...outcome, ...(resolvedCarry ? { carry: resolvedCarry } : {}) };
        try {
          const decision = await this.confirmProposal(actor, batchId, outcome.proposal.id, { confirmedValue: outcome.proposal.valueCheck?.value });
          return { status: "applied", proposal: decision.proposal, view: decision.view, transcript: text, ...(resolvedCarry ? { carry: resolvedCarry } : {}) };
        } catch (error) {
          // The document changed in between: the change stays waiting for the employee, as before.
          if (error instanceof ServiceError && (error.code === "CONFLICT" || error.code === "STALE_REVISION")) return { ...outcome, ...(resolvedCarry ? { carry: resolvedCarry } : {}) };
          throw error;
        }
      }
    }
  }


  /**
   * Whether the words heard so far form a complete command (D-081), so the voice screen can send it as soon as the
   * person stops — and keep listening when they only paused mid-sentence. Read-only: nothing is stored, audited or
   * changed, and nothing is interpreted for real. Incomplete: a sentence that ends on a joining word ("… mein", "… se",
   * "… ki quantity", "aur"), or one that names a change but leaves a part out (no number, product, retailer or unit),
   * or that cannot be read yet. Complete: a full change, an undo, a question, navigation or an approval request.
   */
  async commandComplete(actor: Actor, batchId: string, text: string): Promise<boolean> {
    const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    if (!words) return false;
    if (danglingEnd(words)) return false;
    const batch = await this.requireBatch(actor, batchId);
    // D-161 (measured 2026-11-28: 8 of 10 upload commands waited the full 6 s end-of-sentence pause): an upload command
    // is complete as said — the same parser routes it (D-152 … D-158), and a missing type or day is asked about after.
    // The edit interpreter below does not know uploads, and called them incomplete.
    if (parseUploadIntent(text, { strict: true })) return true;
    const interpreter = this.deps.interpreter;
    if (!interpreter || !batch.review) return true;
    const review = batch.review;
    let r: Interpretation;
    try {
      r = await interpreter.interpret(text, {
        retailers: review.groups.map((g) => g.retailerName.value ?? g.retailerName.raw ?? "").filter(Boolean),
        products: review.rows.map((row) => ({
          name: row.productName.value ?? row.productName.raw ?? "",
          retailer: review.groups.find((g) => g.id === row.groupId)?.retailerName.value ?? null,
          quantity: row.quantity.value === null ? null : String(row.quantity.value),
          unit: row.unit.value === null ? null : String(row.unit.value),
        })),
      });
    } catch {
      return true; // cannot tell: do not keep the person waiting; the real interpretation reports the problem
    }
    if (r.kind === "ask") return r.missing === "which_number" && SAID_VERB.test(words);
    // A change needs its verb ("kar do", "karni hai", "chahiye", "hata do", "add" …): "Colgate ki quantity chaalis hai"
    // is how Gnani heard the unfinished "… chaalis se" (live test 2026-11-05) — a statement, not yet an instruction.
    if (r.kind === "action") return SAID_VERB.test(words);
    return r.kind !== "unsupported";
  }

  /** Read-only answers built from the same validation the review screen shows. */
  private answer(review: NonNullable<Batch["review"]>, query: CommandQuery): Omit<Extract<ActionOutcome, { status: "answer" }>, "transcript"> {
    if (query === "summary" || query === "quantities_by_retailer") return this.tableAnswer(review, query);
    if (query === "populate") return this.placementAnswer(review);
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
   * "Show all the data" / "who ordered how much" (D-067): read-only, straight from the stored review. A missing
   * or unclear value is shown as such ("?"), never filled in; lines without a retailer are listed separately.
   */
  private tableAnswer(review: NonNullable<Batch["review"]>, query: "summary" | "quantities_by_retailer"): Omit<Extract<ActionOutcome, { status: "answer" }>, "transcript"> {
    const shown = (f: { status: string; value: unknown }) => (f.status === "present" && f.value !== null && f.value !== undefined ? String(f.value) : "?");
    const groups = [...review.groups.map((g) => ({ id: g.id as string | null, name: shown(g.retailerName) })), ...(review.rows.some((r) => r.groupId === null) ? [{ id: null, name: "No retailer (needs review)" }] : [])];
    const table: AnswerTable = groups.map((g) => {
      const rows = review.rows.filter((r) => r.groupId === g.id);
      if (query === "summary") return { retailer: g.name, lines: rows.map((r) => ({ product: shown(r.productName), quantity: shown(r.quantity), unit: shown(r.unit) })) };
      // Totals per unit; a line with an unclear quantity or unit is not added into a total.
      const totals = new Map<string, { quantity: number; lines: number }>();
      let unclear = 0;
      for (const r of rows) {
        if (r.quantity.status !== "present" || typeof r.quantity.value !== "number" || r.unit.status !== "present" || !r.unit.value) unclear++;
        else {
          const t = totals.get(r.unit.value) ?? { quantity: 0, lines: 0 };
          totals.set(r.unit.value, { quantity: t.quantity + r.quantity.value, lines: t.lines + 1 });
        }
      }
      // Each total says how many lines it adds up (per unit), not the retailer's total line count.
      const lines = [...totals].map(([unit, t]) => ({ product: `${t.lines} line${t.lines === 1 ? "" : "s"}`, quantity: String(t.quantity), unit }));
      if (unclear) lines.push({ product: `${unclear} line${unclear === 1 ? "" : "s"} with unclear quantity or unit`, quantity: "?", unit: "?" });
      return { retailer: g.name, lines };
    });
    const r = review.groups.length;
    const n = review.rows.length;
    const message =
      n === 0
        ? "This document has no product lines yet."
        : query === "summary"
          ? `${r} retailer${r === 1 ? "" : "s"}, ${n} product line${n === 1 ? "" : "s"}:`
          : "Quantity ordered by each retailer:";
    return { status: "answer", query, message, items: [], table };
  }

  /**
   * "Put every product in its retailer's table" (D-076). Reading already placed each line under the retailer the
   * document names, so nothing is added, moved or merged: the answer shows each retailer's own table and lists the
   * lines the document did not tie to a retailer, which the employee assigns one at a time (never guessed).
   */
  private placementAnswer(review: NonNullable<Batch["review"]>): Omit<Extract<ActionOutcome, { status: "answer" }>, "transcript"> {
    const { table } = this.tableAnswer(review, "summary");
    const placed = review.rows.filter((r) => r.groupId !== null).length;
    const loose = review.rows.filter((r) => r.groupId === null);
    const r = review.groups.length;
    const message =
      review.rows.length === 0
        ? "This document has no product lines yet."
        : `${placed} product line${placed === 1 ? " is" : "s are"} already in ${r} separate retailer table${r === 1 ? "" : "s"}; nothing was added or merged.` +
          (loose.length ? ` ${loose.length} line${loose.length === 1 ? " is" : "s are"} not tied to a retailer.` : "");
    const items = loose.map((row) => ({
      message: `${row.productName.status === "present" ? row.productName.value : "A product"} is not linked to a retailer.`,
      severity: "blocking" as const,
      rowId: row.id,
      field: "productName" as const,
    }));
    return { status: "answer", query: "populate", message, items, table };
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
      case "restore_row":
        return { action: { action: "remove_order_line", product: { id: last.target!.id } } };
      case "delete_row":
        // Lines deleted since D-077 keep their full contents, so the deletion can be reverted exactly.
        if ((last.before as { row?: unknown } | null)?.row) return { action: { action: "revert_change", audit_event_id: last.id } };
        return { reason: `Your last change ("${last.summary}") removed data and cannot be undone automatically. Add the line or retailer again instead.` };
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
    if (!result.alreadyPopulated && this.deps.liveDrafts) {
      // D-120: approval locks the drafts saved at validation (same ids), instead of creating new ones.
      const who = { userId: actor.userId, via: "manual" as const };
      const live = await this.liveDraftExtras(batch, result.batch, who, { approve: true });
      const approved = { ...result.batch, population: { ...result.batch.population!, orderIds: live.plan!.drafts.map((d) => d.id) } };
      const events = [...this.eventsFromEdits(batch, approved, who, {}), ...live.events];
      const saved = await this.deps.repo.saveBatch(approved, batch, { events, liveDrafts: live.plan! });
      if (!saved) return this.confirmAfterConflict(actor, batchId, expectedRevision);
      return this.view(actor, batchId);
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
    return this.viewOf(await this.ensureMcpPlacement(actor, await this.requireBatch(actor, batchId)));
  }

  /** The view of a batch this operation has already loaded or just saved (no second load, OPEN-Q54). */
  private async viewOf(batch: Batch): Promise<BatchView> {
    const { issues, proposed } = reviewSummary(batch);
    const orders = batch.population ? await this.deps.repo.getOrders(batch.population.orderIds) : [];
    const progress = await this.progressOf(batch, issues);
    return { batch, issues, proposed, orders, metrics: batchMetrics(batch), canRetryExtraction: canRetryExtraction(batch, this.now()), ...progress };
  }

  /**
   * D-124: the reading's progress events, built from stored state only. 2026-11-23: the job's recorded steps are loaded
   * whenever the reading has a claim, not only while it is recent, so a reload, an older document or a duplicate upload
   * shows what the agents really did (one indexed read). The saved drafts are still counted only while the reading is
   * under way or just ended (PROGRESS_WINDOW_MS). A lookup that fails leaves its part out, never the view. Read-only.
   */
  private async progressOf(batch: Batch, issues: Issue[]): Promise<Pick<BatchView, "progress" | "workflow" | "progressLive">> {
    const ended = Date.parse(batch.extraction?.completedAt ?? batch.updatedAt);
    const live = batch.status === "extracting" || (["in_review", "extraction_failed", "populated", "cancelled"].includes(batch.status) && this.now().getTime() - ended <= PROGRESS_WINDOW_MS);
    const org = orgOf(batch);
    const claimId = batch.extraction?.claimId;
    let job: { job: DocumentJob; steps: JobStep[] } | null = null;
    let lookupFailed = false;
    let draftsSaved: number | null = null;
    // The job tables exist wherever document jobs are on (D-117); an organisation outside DOCUMENT_JOBS_ORGS simply has none.
    if (claimId && this.deps.documentJobs === true) {
      job = await this.deps.repo
        .listJobs(org, batch.id)
        .then((jobs) => jobs.find((j) => j.job.batchClaimId === claimId) ?? null)
        .catch((e) => ((lookupFailed = true), console.error("progress: job not loaded", e instanceof Error ? e.name : "unknown"), null));
    }
    if (live && this.deps.liveDrafts && batch.status === "in_review") {
      draftsSaved = await this.deps.repo
        .listLiveDrafts(org, { batchId: batch.id })
        .then((d) => d.length)
        .catch((e) => (console.error("progress: drafts not loaded", e instanceof Error ? e.name : "unknown"), null));
    }
    const progress = progressEvents({ batch, job, issues, draftsSaved });
    // "legacy" only when it is certain no job ran this reading: it was read (or is being read) and no job holds its claim.
    // A job organisation's reading under way whose job was not found yet is not called legacy (null: unknown).
    const read = Boolean(batch.extraction) && batch.status !== "uploaded";
    const workflow: BatchView["workflow"] = job ? "agents" : !read || lookupFailed || (batch.status === "extracting" && this.jobsEnabledFor(org)) ? null : "legacy";
    return { progress, workflow, progressLive: live };
  }

  /**
   * The gate to paid voice (D-086): the same atomic reservation as reading, then one permission per request really
   * sent. Free speech services need neither. Nothing reaches Gnani without both, and if they cannot be checked, nothing does.
   */
  private async beginVoice(actor: Actor, kind: VoiceKind, provider: { provider: string; gatesRequests?: boolean }, requestId?: string): Promise<VoiceGate> {
    if (["disabled", "mock"].includes(provider.provider)) return { beforeRequest: async () => {}, settle: async () => {} };
    const demo = actor.demoWorkspace === true;
    if (demo && !actor.clientKey) throw new ServiceError("DEMO_PASS_REQUIRED", "A demo pass is needed before voice can be used.");
    const l = this.voiceLimits[kind];
    const id = this.newId();
    const limits: ReadingLimits = {
      global: l.global,
      provider: l.calls,
      // Only the whole service has a daily cap (D-108); every narrower level keeps its per-minute and concurrent limits.
      network: demo ? { ...l.demoNetwork, perDay: NO_DAILY_LIMIT } : null,
      organisation: { ...(demo ? l.demo : l.organisation), perDay: NO_DAILY_LIMIT },
      client: { ...(demo ? l.demoVisitor : l.user), perDay: NO_DAILY_LIMIT },
      document: { perDay: NO_DAILY_LIMIT },
    };
    const clientKey = demo ? actor.clientKey! : `user:${actor.userId}`;
    // A retry of one request shares a key, across instances too; anything else is its own request.
    const dedupe = requestId ? `${actor.orgId}:${kind}:${requestId}` : id;
    const request = { id, kind, orgId: actor.orgId, userId: actor.userId, clientKey, networkKey: demo ? (actor.networkKey ?? "network:unknown") : null, demo, batchId: dedupe, now: this.now(), leaseMs: VOICE_LEASE_MS, limits };
    let decision: ReservationDecision;
    try {
      decision = await this.deps.repo.reserveVoice(request);
    } catch (error) {
      throw this.voiceUnavailable(error);
    }
    if (!decision.ok) throw await this.voiceRefused(decision, kind, demo);
    let sent = false;
    return {
      beforeRequest: async () => {
        let call: ReservationDecision;
        try {
          call = await this.deps.repo.reserveVoiceCall({ id: this.newId(), reservationId: id, kind, now: this.now(), limits: l.calls });
        } catch (error) {
          throw this.voiceUnavailable(error);
        }
        if (!call.ok) throw await this.voiceRefused(call, kind, demo);
        sent = true;
      },
      settle: async (succeeded) => {
        await this.deps.repo.settleVoice(id, !sent ? "released" : succeeded ? "succeeded" : "failed", this.now().toISOString()).catch((e) => console.error("voice not settled", e instanceof Error ? e.name : "unknown"));
      },
    };
  }

  private voiceUnavailable(error: unknown): ServiceError {
    console.error("voice quota unavailable", error instanceof Error ? error.name : "unknown");
    return new ServiceError("SERVICE_UNAVAILABLE", "Voice is temporarily unavailable, so nothing was sent. Try again in a few minutes.", { retryAfterSeconds: 120 });
  }

  /** Limits are never named: a client learns only when it can try again. */
  private async voiceRefused(decision: Extract<ReservationDecision, { ok: false }>, kind: VoiceKind, demo: boolean): Promise<ServiceError> {
    if (decision.scope === "document") return new ServiceError("CONFLICT", "This recording is already being processed.");
    await this.countBlock(`voice_${kind}:${decision.scope}`, decision.window, demo);
    const seconds = decision.retryAt ? Math.max(1, Math.ceil((Date.parse(decision.retryAt) - this.now().getTime()) / 1000)) : null;
    const wait = seconds === null ? "" : ` Try again ${tryAgainIn(seconds)}.`;
    const message = decision.window === "minute" || decision.window === "concurrent" ? `Voice is busy right now, so nothing was sent.${wait}` : `${demo ? "The demo voice limit has been reached" : "The voice limit has been reached"}, so nothing was sent.${wait}${demo ? " You can sign in, or use the tables directly." : " You can use the tables directly."}`;
    return new ServiceError("RATE_LIMITED", message, seconds === null ? {} : { retryAt: decision.retryAt, retryAfterSeconds: seconds });
  }

  /** Whether spoken commands can be transcribed here, and by what (no key or other detail is returned). */
  voiceInfo(): { provider: string; enabled: boolean; offlineTest: boolean; speechOutput: string } {
    const provider = this.deps.speech?.provider ?? "disabled";
    return { provider, enabled: provider !== "disabled", offlineTest: provider === "mock", speechOutput: this.deps.speechOutput?.provider ?? "browser" };
  }

  /**
   * Reads one of the assistant's replies aloud with the configured speech service (D-076). Only short reply text is
   * accepted; nothing is stored. Rate-limited per user like voice input. FEATURE_DISABLED → the page uses the browser.
   */
  private async speak(actor: Actor, text: string, language?: ReplyLanguage): Promise<{ audio: Uint8Array; mimeType: string; spokenAs?: { language: string; voice: string }; fallback?: boolean; timings?: { quotaMs: number; providerMs: number; settleMs: number } }> {
    const tts = this.deps.speechOutput;
    if (!tts) throw new ServiceError("FEATURE_DISABLED", "Spoken replies use the browser's voice on this installation.");
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) throw new ServiceError("VALIDATION_FAILED", "Nothing to read aloud.");
    if (clean.length > MAX_SPEECH_TEXT) throw new ServiceError("VALIDATION_FAILED", `Replies read aloud are limited to ${MAX_SPEECH_TEXT} characters.`);
    if (!this.limiter.take(`tts:${actor.orgId}:${actor.userId}`)) throw new ServiceError("RATE_LIMITED", "Too many spoken replies. Wait a minute and try again.");
    // Where the time goes (Production voice test 2026-11-15: some replies took 11.5 s): the quota reservation, the
    // provider, and settling the reservation, each measured; sent back as a Server-Timing header (numbers only).
    const clock = () => performance.now();
    const t0 = clock();
    const gate = await this.beginVoice(actor, "speak", tts);
    try {
      if (!tts.gatesRequests) await gate.beforeRequest();
      const t1 = clock();
      const spoken = await tts.synthesize({ text: clean, ...(language ? { language } : {}), beforeRequest: gate.beforeRequest });
      const t2 = clock();
      await gate.settle(true);
      return { ...spoken, timings: { quotaMs: Math.round(t1 - t0), providerMs: Math.round(t2 - t1), settleMs: Math.round(clock() - t2) } };
    } catch (error) {
      await gate.settle(false);
      if (error instanceof ServiceError) throw error;
      if (error instanceof SpeechError) throw new ServiceError("SPEECH_FAILED", error.message, { reason: error.code });
      console.error("speech output error", error instanceof Error ? error.message : "unknown");
      throw new ServiceError("SPEECH_FAILED", "The reply could not be read aloud.", { reason: "FAILED" });
    }
  }

  /**
   * D-127: a question asked while the document is processed, answered from its stored progress events (D-124) or the
   * app's fixed rules, in the language it was asked in. Read-only: nothing is changed, nothing is sent to a provider.
   */
  private async askProgress(actor: Actor, batchId: string, input: { text: string; lastLanguage?: ReplyLanguage }): Promise<ProgressAnswer & { language: ReplyLanguage }> {
    const text = input.text.replace(/\s+/g, " ").trim();
    if (!text) throw new ServiceError("VALIDATION_FAILED", "Ask the question as 'text'.");
    if (!this.limiter.take(`progress-q:${actor.orgId}:${actor.userId}`)) throw new ServiceError("RATE_LIMITED", "Too many questions at once. Wait a moment and ask again.");
    const view = await this.view(actor, batchId);
    const heard = detectLanguage(text, { previous: input.lastLanguage ?? null });
    // Hindi heard in Roman letters is answered in Hinglish (Roman); Devanagari in Devanagari (D-082 scripts).
    const lang = heard.reply === "hi" && heard.script === "roman" ? "hinglish" : narrationLang(heard.reply);
    const answer = answerProgressQuestion(classifyQuestion(text), view.progress, lang, this.now());
    return { ...answer, language: lang };
  }

  /**
   * D-126: a reply read aloud as a stream, under the same limits and reservation as `speak`. The reservation is settled
   * when the stream ends: used (it reached the provider) when it finished or the listener stopped it, failed otherwise.
   */
  private async speakStream(actor: Actor, text: string, language?: ReplyLanguage): Promise<{ stream: ReadableStream<Uint8Array>; mimeType: "audio/mpeg"; spokenAs: { language: string; voice: string } }> {
    const tts = this.deps.speechOutput;
    if (!tts?.synthesizeStream || !this.deps.speechStreaming) throw new ServiceError("FEATURE_DISABLED", "Streamed spoken replies are not switched on for this installation.");
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) throw new ServiceError("VALIDATION_FAILED", "Nothing to read aloud.");
    if (clean.length > MAX_SPEECH_TEXT) throw new ServiceError("VALIDATION_FAILED", `Replies read aloud are limited to ${MAX_SPEECH_TEXT} characters.`);
    if (!this.limiter.take(`tts:${actor.orgId}:${actor.userId}`)) throw new ServiceError("RATE_LIMITED", "Too many spoken replies. Wait a minute and try again.");
    const gate = await this.beginVoice(actor, "speak", tts);
    let answer: Awaited<ReturnType<NonNullable<TextToSpeech["synthesizeStream"]>>>;
    try {
      if (!tts.gatesRequests) await gate.beforeRequest();
      answer = await tts.synthesizeStream({ text: clean, ...(language ? { language } : {}), beforeRequest: gate.beforeRequest });
    } catch (error) {
      await gate.settle(false);
      if (error instanceof ServiceError) throw error;
      if (error instanceof SpeechError) throw new ServiceError("SPEECH_FAILED", error.message, { reason: error.code });
      console.error("speech stream error", error instanceof Error ? error.name : "unknown");
      throw new ServiceError("SPEECH_FAILED", "The reply could not be read aloud.", { reason: "FAILED" });
    }
    const reader = answer.stream.getReader();
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      void gate.settle(ok);
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            settle(true);
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          settle(false);
          controller.error(error);
        }
      },
      async cancel() {
        settle(true); // the listener stopped it; the request was made
        await reader.cancel().catch(() => {});
      },
    });
    return { stream, mimeType: answer.mimeType, spokenAs: answer.spokenAs };
  }

  extractionInfo(): { provider: string; enabled: boolean; external: boolean } {
    const provider = this.deps.extractor.provider;
    // Only known offline extractors count as free; anything else is treated as external and paid. A paid backup reader
    // makes reading paid too (D-119): it may be called for the same document.
    // D-163: "pdf-text" reads a PDF's own text on this server (no network, no cost) — free like the test readers.
    const paid = (p: string) => !["disabled", "fixture", "synthetic", "pdf-text"].includes(p);
    const backup = this.deps.fallbackExtractor?.provider ?? this.deps.fallbackDocumentReader?.provider;
    return { provider, enabled: provider !== "disabled", external: paid(provider) || (backup !== undefined && paid(backup)) };
  }

  /**
   * The reader of every reading: the primary alone, or with a backup reader (D-119). D-139: without document jobs, the
   * fallback document reader (Cloud Vision, FALLBACK_READER) is that backup — read at once after an eligible failure,
   * within the same reading — so the immediate fallback works on the inline path too (before D-139 it was silently
   * unused there). With document jobs the fallback is the job's own `fallback_read` step instead, never both.
   * `injected` (D-138, Preview only) makes the PRIMARY fail on purpose; the backup still reads for real.
   */
  private reader(injected: ExtractionFailureCategory | null | undefined, orgId: string): DocumentReader {
    const real = readerFromExtractor(this.deps.extractor);
    const primary = injected ? injectedFaultReader(real, injected) : real;
    // D-146: an organisation reading inline gets the inline fallback even while other organisations use jobs.
    const backup = this.deps.fallbackExtractor ? readerFromExtractor(this.deps.fallbackExtractor) : !this.jobsEnabledFor(orgId) ? this.deps.fallbackDocumentReader : undefined;
    return backup ? fallbackReader(primary, backup) : primary;
  }

  /** D-138/D-146: whether test-fault markers may act on this organisation's documents. */
  private testFaultsFor(orgId: string): boolean {
    if (this.deps.readerTestFaults !== true) return false;
    const orgs = this.deps.readerTestFaultOrgs;
    return !orgs || orgs.has(orgId);
  }

  list(actor: Actor) {
    return this.deps.repo.listBatches(actor.orgId);
  }

  async document(actor: Actor, batchId: string): Promise<{ bytes: Uint8Array; mimeType: AllowedMimeType }> {
    const batch = await this.requireBatch(actor, batchId);
    return { bytes: await this.deps.storage.get(batch.document.storageKey), mimeType: batch.document.mimeType };
  }

  /**
   * Everything one document's screen opens with, in one request (D-087): the same three reads the screen made one after
   * the other, now together. Access is checked once, on the document, exactly as each of them did.
   */
  async workspace(actor: Actor, batchId: string): Promise<WorkspaceData> {
    const batch = await this.ensureMcpPlacement(actor, await this.requireBatch(actor, batchId));
    const [view, open, events] = await Promise.all([this.viewOf(batch), this.openProposals(actor, batchId, batch), this.deps.repo.listAuditEvents({ batchId })]);
    return { view, ...open, events };
  }

  /** The list and the latest document together, so Retailers and the Voice Assistant open in one request (D-087). */
  async latestWorkspace(actor: Actor): Promise<{ batches: ReturnType<typeof documentSummary>[]; workspace: WorkspaceData | null }> {
    const batches = (await this.deps.repo.listBatches(actor.orgId, { edits: false })).map(documentSummary);
    const latest = latestRetailerDocument(batches);
    return { batches, workspace: latest ? await this.workspace(actor, latest) : null };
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

  /**
   * The Order list (D-062): every draft order this organisation approved (one per retailer per
   * document, never merged), newest first, and the documents still in review, which have no
   * order yet. Read-only: approval stays on the document's own page.
   */
  async orders(actor: Actor): Promise<{ orders: OrderDraft[]; awaitingReview: AwaitingReview[] }> {
    const batches = await this.deps.repo.listBatches(actor.orgId);
    const orders = await this.orgOrders(actor, batches);
    const awaitingReview = batches
      .filter((b) => b.status === "in_review" && b.review)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((b) => ({
        batchId: b.id,
        documentName: b.document.originalName,
        uploadedAt: b.createdAt,
        demo: b.extraction?.demo ?? false,
        retailers: b.review!.groups.map((g) => ({ name: g.retailerName.value, lineCount: b.review!.rows.filter((r) => r.groupId === g.id).length })),
        unassignedLines: b.review!.rows.filter((r) => r.groupId === null).length,
      }));
    return { orders, awaitingReview };
  }

  /** Retailers named in this organisation's orders and documents in review (no master data exists, D-062). */
  /**
   * D-120: the saved drafts of every state and the retailer records, read from the tables the Persistence Service writes
   * (only with LIVE_DRAFTS on; otherwise null, and the pages keep working from the documents as before).
   */
  async persisted(actor: Actor): Promise<{ drafts: LiveDraft[]; retailers: Awaited<ReturnType<BatchRepository["listRetailerRecords"]>> } | null> {
    if (!this.deps.liveDrafts) return null;
    const [drafts, retailers] = await Promise.all([this.deps.repo.listLiveDrafts(actor.orgId), this.deps.repo.listRetailerRecords(actor.orgId)]);
    return { drafts, retailers };
  }

  async retailers(actor: Actor): Promise<RetailerSummary[]> {
    const listed = await this.deps.repo.listBatches(actor.orgId, { edits: false });
    const batches = [];
    for (const batch of listed) batches.push(await this.ensureMcpPlacement(actor, batch));
    return summariseRetailers(await this.orgOrders(actor, batches), batches);
  }

  private async orgOrders(actor: Pick<Actor, "orgId">, batches: Batch[]): Promise<OrderDraft[]> {
    const ids = batches.flatMap((b) => (b.status === "populated" && b.population ? b.population.orderIds : []));
    if (ids.length === 0) return [];
    const orders = (await this.deps.repo.getOrders(ids)).filter((o) => orgOf(o) === actor.orgId); // defence in depth
    return orders.sort((a, b) => b.source.approvedAt.localeCompare(a.source.approvedAt) || a.header.partyName.localeCompare(b.header.partyName));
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
    // Only the person who asked for a change may apply or discard it (D-037).
    if (proposal.createdBy !== actor.userId) throw new ServiceError("FORBIDDEN", "Only the person who proposed this change can apply or discard it.");
    return proposal;
  }

  private async assertOpen(proposal: Proposal, batch: Batch): Promise<void> {
    if (proposal.status !== "pending") throw new ServiceError("PROPOSAL_CLOSED", `This proposed change is already ${proposal.status}.`);
    const closed = await this.closeIfInvalid(proposal, batch);
    if (closed?.status === "expired") throw new ServiceError("PROPOSAL_CLOSED", "This proposed change expired. Preview it again.");
    if (closed) throw new ServiceError("STALE_PROPOSAL", "The document changed after this change was proposed. Preview it again.");
  }

  /**
   * Closes a pending proposal that can no longer be applied: past its expiry, or
   * computed against an older revision / a document no longer in review. Recorded
   * once (conditional on "pending") with a system audit event. Returns the closed
   * proposal, or null when it is still open.
   */
  private async closeIfInvalid(proposal: Proposal, batch: Batch): Promise<Proposal | null> {
    const at = this.now().toISOString();
    let closed: Proposal | null = null;
    if (this.now().getTime() > Date.parse(proposal.expiresAt)) closed = { ...proposal, status: "expired", decidedAt: at };
    else if (batch.revision !== proposal.baseRevision || batch.status !== "in_review") closed = { ...proposal, status: "superseded", decidedAt: at };
    if (!closed) return null;
    const action = closed.status === "expired" ? "proposal_expired" : "proposal_superseded";
    await this.deps.repo.saveProposal(closed, "pending", [this.proposalEvent(batch, SYSTEM_USER, closed, action)]);
    return closed;
  }

  /**
   * The caller's undecided proposals for a document, so they survive a page reload
   * (OPEN-Q45). Proposals that expired or went stale are closed here (audited) and
   * returned separately as `closed`, so the employee is told they were not applied.
   * Nothing is ever applied by this call.
   */
  async openProposals(actor: Actor, batchId: string, loaded?: Batch): Promise<{ proposals: Proposal[]; closed: Proposal[] }> {
    const batch = loaded ?? (await this.requireBatch(actor, batchId));
    const mine = (await this.deps.repo.listProposals(batchId)).filter((p) => p.orgId === actor.orgId && p.createdBy === actor.userId && p.status === "pending");
    const proposals: Proposal[] = [];
    const closed: Proposal[] = [];
    for (const p of mine) {
      const c = await this.closeIfInvalid(p, batch);
      if (c) closed.push(c);
      else proposals.push(p);
    }
    return { proposals, closed };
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
    const live = await this.liveDraftExtras(batch, next, who);
    const events = [...this.eventsFromEdits(batch, next, who, { requestId: opts.requestId, requestFingerprint: opts.requestFingerprint }), ...(opts.extraEvents?.(next) ?? []), ...live.events];
    const extras: BatchWriteExtras = { events, ...(opts.extraction ? { extraction: opts.extraction } : {}), ...(live.plan ? { liveDrafts: live.plan } : {}) };
    if (!(await this.deps.repo.saveBatch(next, batch, extras))) {
      throw new ServiceError("CONFLICT", "This batch was changed by another action. Reload and try again.");
    }
    return next;
  }

  /**
   * The Persistence Service's plan for one document write (D-120): the drafts its review now implies, with the retailer
   * and product records they use, written in the SAME transaction as the document — so the drafts never say anything the
   * document does not. Only this write path saves drafts; agents and readers return data and never write.
   *   * in review: one draft per retailer section, `ready` or `needs_clarification` (approval stays a person's);
   *   * approval: the same drafts locked as `approved`, their unconfirmed records made active;
   *   * leaving review any other way (cancelled, manual entry restarted): its unapproved drafts are removed.
   */
  private async liveDraftExtras(prev: Batch, next: Batch, who: { userId: string; via: ChangeVia }, opts: { approve?: boolean } = {}): Promise<{ plan: LivePlan | null; events: AuditEvent[] }> {
    if (!this.deps.liveDrafts) return { plan: null, events: [] };
    const orgId = orgOf(next);
    const inReview = next.status === "in_review" && next.review !== null;
    if (!inReview && !opts.approve) {
      if (prev.status !== "in_review") return { plan: null, events: [] };
      return { plan: clearedPlan(next, orgId), events: [this.event(next, who, "drafts_removed", "Drafts of this document removed: it is no longer being reviewed", { after: { status: next.status } })] };
    }
    const catalogue = await this.deps.repo.getCatalogue(orgId);
    const source = {
      documentName: next.document.originalName,
      documentSha256: next.document.sha256,
      extractionProvider: next.extraction?.provider ?? null,
      extractionModel: next.extraction?.model ?? null,
      demo: next.extraction?.demo ?? false,
      correctionCount: countCorrections(next),
    };
    const plan = planLiveDrafts(next, next.review!, catalogue, { orgId, now: this.now(), source, approve: opts.approve });
    const count = (state: string) => plan.drafts.filter((d) => d.reviewState === state).length;
    const created = (list: { action: string }[]) => list.filter((r) => r.action === "create").length;
    const summary = opts.approve
      ? `Approved ${plan.drafts.length} draft order(s), one per retailer`
      : `Saved ${plan.drafts.length} draft order(s): ${count("ready")} ready, ${count("needs_clarification")} need clarification`;
    return {
      plan,
      events: [
        this.event(next, who, opts.approve ? "drafts_approved" : "drafts_saved", summary, {
          after: {
            revision: next.revision,
            drafts: plan.drafts.map((d) => ({ id: d.id, retailerGroupId: d.retailerGroupId, retailerId: d.retailerId, reviewState: d.reviewState, lines: d.lines.length, linesNeedingClarification: d.lines.filter((l) => l.matchState === "needs_clarification").length })),
            retailerRecordsCreated: created(plan.retailers),
            productRecordsCreated: created(plan.products),
          },
        }),
      ],
    };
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

/**
 * The estimated cost of one reading (D-119): each reader's requests at its own model's list price. Null when no price is
 * known for a reader that used tokens (never guessed).
 */
function readingCost(attempts: ProviderAttemptRecord[], answeredModel: string | null, primary: Extractor, backup: Extractor | undefined, at: Date) {
  const byReader = new Map<string, ProviderAttemptRecord[]>();
  for (const a of attempts) byReader.set(a.provider ?? primary.provider, [...(byReader.get(a.provider ?? primary.provider) ?? []), a]);
  const perUnit = attempts.some((a) => a.units);
  if (byReader.size <= 1 && !perUnit) return estimateCost(answeredModel, attempts.map((a) => a.tokens), at);
  let usd = 0;
  for (const [provider, list] of byReader) {
    // D-137: a per-unit reader (Cloud Vision) by its billed units; a token reader by its tokens.
    const units = list.reduce((n, a) => n + (a.units ?? 0), 0);
    if (units > 0) {
      const part = estimateUnitCost(provider, units, at);
      if (part === null) return null;
      usd += part;
      continue;
    }
    if (!list.some((a) => a.tokens)) continue;
    const model = list.find((a) => a.servedModel)?.servedModel ?? (provider === backup?.provider ? backup.model : primary.model);
    const part = estimateCost(model, list.map((a) => a.tokens), at);
    if (!part) return null;
    usd += part.usd;
  }
  return { usd: Math.round(usd * 1_000_000) / 1_000_000, pricedAs: "per reader", inputTokens: 0, billedOutputTokens: 0, source: "list prices per reader" };
}

/** A reader's name as a person reads it (D-137 messages): never a key or a model setting. */
function readerName(provider: string): string {
  return provider === "gemini" ? "Gemini" : provider === "google-cloud-vision" ? "Cloud Vision" : provider;
}

/** The reservation id of a restarted read attempt: derived, so the next attempt can settle it without storing it. */
function attemptReservationId(stepId: string, attempt: number): string {
  const h = createHash("sha256").update(`job-step-reservation:${stepId}:${attempt}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A reading's result before it is saved (D-117): stored as the read_document step's output, so it is never read twice. */
export interface ReadOutcome {
  result: ExtractionResult | null;
  failure: { message: string; category: ExtractionFailureCategory } | null;
  attempts: ProviderAttemptRecord[];
  providerCalled: boolean;
  reservationId: string | null;
  /** D-123: what consolidation changed (fallback path only). */
  consolidation?: ConsolidationSummary & { agents: number };
  /** D-122: the reader that made this read, when it was not the primary (the fallback path's reader). */
  reader?: { provider: string; model: string | null };
  /**
   * D-119: whether an answer reached the shared check and what it decided. `not_reached`: no answer came back (the
   * provider failed, or nothing was sent); `rejected`: an answer came back and did not pass (`problem` says which part).
   */
  validation?: { outcome: "accepted" | "rejected" | "not_reached"; problem: "structure" | "evidence" | null };
  /** D-119: from the reservation to the checked answer (or the failure), in seconds. */
  durationSeconds?: number;
}

/** The failure a reading ended with, as people see it and with its category (D-116). */
function unexpectedReadFailure(error: unknown, reservationId: string | null): ReadOutcome {
  const expected = error instanceof ExtractionError || error instanceof ExtractionRejectedError;
  if (!expected) console.error("extraction error", error instanceof Error ? error.message : "unknown");
  return {
    result: null,
    failure: {
      message: expected ? (error as Error).message : "Extraction failed unexpectedly. Please retry or enter the order manually.",
      category: expected ? (error as ExtractionError | ExtractionRejectedError).category : "unknown",
    },
    attempts: [],
    providerCalled: false,
    reservationId,
  };
}

export type { Action };
