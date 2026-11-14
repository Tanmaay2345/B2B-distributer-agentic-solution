import { z } from "zod";
import { STEP_MAX_ATTEMPTS, STEP_RETRY_BACKOFF_MS, type JobStepName } from "./jobs";

/**
 * The document job's workers (D-130, orchestration harness M3): one contract per job step — what it is responsible
 * for, the input it accepts, the outputs it may produce, what it depends on, which tools it may use, how long it may
 * take, how it is retried and when it counts as complete. The runner enforces the contract around every step: an input
 * that breaks it is refused before the step runs, an output that breaks it is never recorded, and a step that takes
 * longer than its time limit is abandoned (its late result is fenced off) and tried again within its attempts.
 *
 * AI is used only where it is needed: reading the document (Gemini; OCR on the fallback path). Everything else —
 * matching, quantities and units, validation, consolidation, persistence — is deterministic code, so it is exact,
 * repeatable and free. Where the requested responsibilities map to code that is not a step of its own, that is stated:
 *
 *   * Quantity and unit extraction: the reader returns quantities and units as written; `toReviewState` with
 *     `numberField` / `unitField` (src/domain/extraction.ts, fields.ts) turns them into numbers and canonical units, and
 *     marks anything ambiguous `unclear`. It runs inside the persistence step, on the exact values being saved.
 *   * Validation: `checkExtractionResult` (structure and evidence) inside the reader steps, before a result is stored;
 *     `validateReview` (completeness, consistency, ambiguity → blocking issues) inside the persistence step and on
 *     every review view. A separate step would validate something other than what is saved.
 *   * Retailer placement on Gemini's path: `understandDocument` inside the persistence step (one atomic save, D-109).
 */

export type WorkerTool = "gemini" | "cloud_vision_ocr" | "documents_storage" | "reading_reservations" | "organisation_records:read" | "document:write" | "job_graph:append";

export interface WorkerContract {
  step: JobStepName;
  name: string;
  responsibility: string;
  input: z.ZodType;
  /** The outputs the step may record, by schema name, each with its shape. */
  outputs: Record<string, z.ZodType>;
  /** What must have happened before the step runs (the graph makes it so; `depends_on` for parallel steps). */
  dependsOn: string;
  tools: readonly WorkerTool[];
  /** The step's own time limit. Longer than the provider's own limit inside it (Gemini: 120 s in all, D-114). */
  timeoutMs: number;
  retry: { maxAttempts: number; backoffMs: readonly number[]; note: string };
  errorHandling: string;
  completion: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Shapes. Loose where the producer's own type is the source (an `ExtractionResult` is checked by the reader step itself),
// strict on what the orchestrator relies on to route the work.

const id = z.string().min(1).max(80);
const failure = z.object({ message: z.string(), category: z.string() }).passthrough();
/** A read's result (`ReadOutcome`, service.ts): the reading or its failure, never both. */
export const ReadOutcomeShape = z
  .object({
    result: z.object({ schemaVersion: z.literal(1), source: z.object({ provider: z.string() }).passthrough(), output: z.object({}).passthrough() }).passthrough().nullable(),
    failure: failure.nullable(),
    attempts: z.array(z.object({ n: z.number() }).passthrough()),
    providerCalled: z.boolean(),
    reservationId: z.string().nullable(),
  })
  .passthrough()
  .refine((r) => (r.result === null) !== (r.failure === null), "A read has either a result or a failure.");
/** The job ended because the document says so (saved, failed, cancelled, superseded). */
const JobEndShape = z.object({ documentStatus: z.string() }).strict();
const section = z.union([z.number().int().min(0).max(1000), z.literal("unassigned")]);
const finding = z.object({ status: z.string() }).passthrough();
const RetailerFindingShape = z.object({ finding: z.object({ section: z.number().int().min(0), status: z.string(), read: z.string().nullable(), known: z.string().nullable(), candidates: z.array(z.string()) }).passthrough().nullable(), error: z.string().optional() }).strict();
const ProductFindingsShape = z.object({ finding: z.object({ section, rows: z.array(finding) }).passthrough().nullable(), error: z.string().optional() }).strict();
const SkippedShape = z.object({ finding: z.null(), error: z.string() }).strict();

const ends = { "job-end@1": JobEndShape };

export const WORKERS: Record<JobStepName, WorkerContract> = {
  read_document: {
    step: "read_document",
    name: "Document reader (primary)",
    responsibility: "Reads the uploaded slip with the primary reader (Gemini) under a paid-call reservation, checks the answer's structure and evidence, and stores the reading or its categorised failure.",
    input: z.object({ reservationId: z.string().nullable().optional(), queued: z.boolean().optional() }).strict(),
    outputs: { "read-outcome@1": ReadOutcomeShape, ...ends },
    dependsOn: "Nothing: it is the job's first step.",
    tools: ["gemini", "documents_storage", "reading_reservations", "job_graph:append"],
    timeoutMs: 170_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.read_document, backoffMs: STEP_RETRY_BACKOFF_MS, note: "Inside one attempt the reader retries the provider itself (at most 3 requests, 503 backoff with jitter, Retry-After up to 60 s, 120 s in all). A wait for a reading slot is not an attempt (D-128)." },
    errorHandling: "A provider failure is an outcome, not an error: stored with its category, then saved as the reading's failure, or retried later / sent to the fallback when the policy allows (D-121). Only infrastructure trouble throws and is retried.",
    completion: "A read-outcome is stored and the next step (save or fallback) is in the graph; or the document already ended (job-end).",
  },
  fallback_read: {
    step: "fallback_read",
    name: "Document reader (fallback: OCR + rules)",
    responsibility: "Reads the slip with OCR and turns the words into the same structure by fixed rules, with evidence for every value; only after Gemini failed in a way that allows it.",
    // D-137: `primaryStepId` names the failed primary read, so the saved audit can list its attempts too.
    input: z.object({ fallbackFrom: z.object({ provider: z.string(), model: z.string().nullable(), category: z.string() }).strict(), primaryStepId: z.string().min(1).optional() }).strict(),
    outputs: { "read-outcome@1": ReadOutcomeShape, ...ends },
    dependsOn: "The primary read ending with a fallback-eligible failure (D-137: at once, no delayed retry).",
    tools: ["cloud_vision_ocr", "documents_storage", "reading_reservations", "job_graph:append"],
    timeoutMs: 100_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.fallback_read, backoffMs: STEP_RETRY_BACKOFF_MS, note: "Inside one attempt: at most 2 OCR requests of 30 s." },
    errorHandling: "As the primary reader; its own failure is saved as the reading's failure (no third reader).",
    completion: "A read-outcome is stored and the section checks (or the save) are in the graph.",
  },
  identify_retailer: {
    step: "identify_retailer",
    name: "Retailer identification",
    responsibility: "For one retailer section of the fallback reading: is the name exactly a retailer on record, like one, new or unreadable. Never creates, merges or assigns a retailer.",
    input: z.object({ fromStepId: id, section: z.number().int().min(0).max(1000) }).strict(),
    outputs: { "retailer-finding@1": RetailerFindingShape, "agent-skipped@1": SkippedShape, ...ends },
    dependsOn: "The fallback read (its stored reading). Independent of every other section and of product recognition: runs side by side.",
    tools: ["organisation_records:read"],
    timeoutMs: 45_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.identify_retailer, backoffMs: STEP_RETRY_BACKOFF_MS, note: "On its last attempt a failure is recorded as skipped instead of failing the reading." },
    errorHandling: "Its finding is advice: a missing finding leaves the reading as read.",
    completion: "A finding (or a skip) is stored.",
  },
  recognise_products: {
    step: "recognise_products",
    name: "Product recognition",
    responsibility: "For one section (or the lines without a retailer): is each product exactly one on record, like one, new or unreadable, and the unit this retailer always used. Never fills in or changes a value.",
    input: z.object({ fromStepId: id, section }).strict(),
    outputs: { "product-findings@1": ProductFindingsShape, "agent-skipped@1": SkippedShape, ...ends },
    dependsOn: "The fallback read. Independent of every other section and of retailer identification: runs side by side.",
    tools: ["organisation_records:read"],
    timeoutMs: 45_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.recognise_products, backoffMs: STEP_RETRY_BACKOFF_MS, note: "On its last attempt a failure is recorded as skipped." },
    errorHandling: "As retailer identification.",
    completion: "Findings (or a skip) are stored.",
  },
  consolidate: {
    step: "consolidate",
    name: "Consolidation",
    responsibility: "Combines the section findings into the reading: exact matches take the record's spelling, look-alikes become notes; sections, lines, quantities and units never change; a finding that does not fit is ignored.",
    input: z.object({ fromStepId: id }).strict(),
    outputs: { "read-outcome@1": ReadOutcomeShape, ...ends },
    dependsOn: "Every section check of the reading (depends_on): it is claimed only when all of them succeeded.",
    tools: ["job_graph:append"],
    timeoutMs: 30_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.consolidate, backoffMs: STEP_RETRY_BACKOFF_MS, note: "Pure: a retry gives the same result." },
    errorHandling: "A combination that would change anything but names and notes is dropped; the reading is used as read.",
    completion: "The combined reading is stored and the save is in the graph.",
  },
  save_reading: {
    step: "save_reading",
    name: "Persistence",
    responsibility: "The only writer of the document: places the reading's sections (known / new / needs a choice), parses quantities and units, validates, and saves the review (and, with D-120, the draft records) in one transaction, fenced by the reading's claim; or saves the reading's failure.",
    input: z.object({ fromStepId: id.optional() }).strict(),
    outputs: { ...ends },
    dependsOn: "The read (or consolidation) whose stored outcome it saves.",
    tools: ["organisation_records:read", "document:write"],
    timeoutMs: 90_000,
    retry: { maxAttempts: STEP_MAX_ATTEMPTS.save_reading, backoffMs: STEP_RETRY_BACKOFF_MS, note: "Inside one attempt the save itself is tried 3 times (D-115); never reads again." },
    errorHandling: "A save that cannot be made is retried; the stored reading is never lost (the next attempt saves the same outcome).",
    completion: "The document is in review (or failed) with this job's claim: the job ends needs_review (or failed). Approval stays a person's.",
  },
};

export type ContractCheck = { ok: true } | { ok: false; problem: string };

/** The step's input against its contract. */
export function checkInput(step: JobStepName, input: unknown): ContractCheck {
  const parsed = WORKERS[step].input.safeParse(input);
  return parsed.success ? { ok: true } : { ok: false, problem: describe(parsed.error) };
}

/** A successful step's output against its contract: a schema it may produce, and the shape of that schema. */
export function checkOutput(step: JobStepName, outputSchema: string, output: unknown): ContractCheck {
  const shape = WORKERS[step].outputs[outputSchema];
  if (!shape) return { ok: false, problem: `"${outputSchema}" is not an output of ${step}` };
  const parsed = shape.safeParse(output);
  return parsed.success ? { ok: true } : { ok: false, problem: describe(parsed.error) };
}

function describe(error: z.ZodError): string {
  return error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ").slice(0, 300);
}
