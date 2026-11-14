import type { ExtractionFailureCategory } from "./extraction-failure";

/**
 * Durable document jobs (D-117, harness Phase 2). A job is one attempt to turn an uploaded document into a reviewable
 * reading; its steps run one after another, each claimed by one worker at a time under a lease. Pure types and rules:
 * the repository stores them, the runner (src/server/jobs/runner.ts) moves them, BatchService does the business work.
 *
 * Phase 2 runs today's Gemini path only: read_document (the paid reading, its result stored as the step's output) then
 * save_reading (placement, validation and the one-transaction save, fenced by the document's D-115 claim id). OCR and
 * delayed provider retries come in later phases; nothing here routes on failure categories yet.
 */

export const JOB_STATUSES = ["queued", "running", "needs_review", "failed", "cancelled", "superseded"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
/** At most one job per document is active (unique in the database). */
export const ACTIVE_JOB_STATUSES: ReadonlySet<JobStatus> = new Set(["queued", "running"]);

export const STEP_STATUSES = ["pending", "running", "succeeded", "failed", "cancelled"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/**
 * Steps (D-117, extended by D-121): the primary path reads with Gemini (`read_document`), the fallback path reads with
 * the fallback reader (`fallback_read`, at once after an eligible Gemini failure, D-137 — the `delayed` Gemini retry of
 * D-121 is no longer created; the progress timeline still reads one from an older job), and both
 * end in `save_reading`. `identify_retailer`, `recognise_products` and `consolidate` are the fallback's per-section
 * agents (P5.4); the graph already supports them.
 */
export const JOB_STEPS = ["read_document", "fallback_read", "identify_retailer", "recognise_products", "consolidate", "save_reading"] as const;
export type JobStepName = (typeof JOB_STEPS)[number];

/** Bump when the steps or their rules change; stored on every job. */
export const JOB_POLICY_VERSION = 1;

/**
 * How often a step may be started. A paid read is restarted at most once after a crash (each start is a paid reading
 * under the existing limits); saving is cheap and is retried more often (e.g. the database briefly unavailable).
 */
export const STEP_MAX_ATTEMPTS: Record<JobStepName, number> = { read_document: 2, fallback_read: 2, identify_retailer: 3, recognise_products: 3, consolidate: 3, save_reading: 5 };

/** Which path a job is on (D-121). It changes once, from primary to fallback, never back. */
export type JobPath = "primary" | "fallback";
/** Waits before a step whose attempt failed for an infrastructure reason is tried again (by attempt number). */
export const STEP_RETRY_BACKOFF_MS = [5_000, 30_000, 120_000, 300_000] as const;

/** Server-derived context needed to reserve a paid reading again after a crash (never a raw address or a pass). */
export interface JobQuotaContext {
  demo: boolean;
  userId: string;
  /** Demo: the keyed hash of the visitor's pass; signed in: `user:<id>`. The same value reading_reservations stores. */
  clientKey: string;
  networkKey: string | null;
}

export interface DocumentJob {
  id: string;
  orgId: string;
  batchId: string;
  status: JobStatus;
  /** D-130 adds job_input_invalid / job_output_invalid: a worker's contract was broken (a defect; never retried). */
  failureCategory: ExtractionFailureCategory | "job_step_exhausted" | "job_input_invalid" | "job_output_invalid" | null;
  /** The document's D-115 claim id: only this job may save a reading on that claim. */
  batchClaimId: string;
  createdBy: string;
  /** Which deployment's runners may work on it (D-118): Preview and Production share one database. */
  runnerScope: string;
  createdAt: string;
  updatedAt: string;
  quotaContext: JobQuotaContext;
  policyVersion: number;
  /** D-121. */
  path: JobPath;
}

export interface StepAttempt {
  attempt: number;
  claimId: string;
  startedAt: string;
  endedAt: string | null;
  /**
   * succeeded / failed / retry / lease_expired (the worker stopped renewing; another took over) / exhausted /
   * deferred (D-128: waiting its turn under the reading limits; not an attempt, so it uses none up).
   */
  outcome: "succeeded" | "failed" | "retry" | "lease_expired" | "exhausted" | "deferred" | null;
  detail: string | null;
}

export interface JobStep {
  id: string;
  jobId: string;
  orgId: string;
  step: JobStepName;
  /** Distinguishes instances of one step in a job: a retailer section for per-section agents, `delayed` for the delayed read. */
  stepKey: string;
  /** Position in the job: 1, 2, … */
  seq: number;
  /** Ids of the steps that must have succeeded before this one may be claimed (D-121). */
  dependsOn: string[];
  status: StepStatus;
  attempt: number;
  maxAttempts: number;
  claimId: string | null;
  leaseUntil: string | null;
  nextRunAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  input: Record<string, unknown>;
  output: unknown;
  outputSchema: string | null;
  errorCategory: string | null;
  errorMessage: string | null;
  history: StepAttempt[];
}

/** What a worker gets when it claims a step. */
export interface ClaimedStep {
  job: DocumentJob;
  step: JobStep;
  claimId: string;
}

/** A step's end, written only while the worker still holds its claim. */
export type StepCompletion =
  | { status: "succeeded"; output: unknown; outputSchema: string; next?: JobStep | JobStep[]; job?: { status?: JobStatus; failureCategory?: DocumentJob["failureCategory"]; path?: JobPath } }
  | {
      status: "retry";
      nextRunAt: string;
      errorCategory: string;
      errorMessage: string;
      /** D-128: the step only waited its turn (queued under the limits): the attempt is given back, never used up. */
      deferred?: boolean;
    }
  | { status: "failed"; errorCategory: string; errorMessage: string; job: { status: JobStatus; failureCategory?: DocumentJob["failureCategory"] } };

export function newStep(jobId: string, orgId: string, step: JobStepName, seq: number, id: string, now: Date, input: Record<string, unknown> = {}, opts: { stepKey?: string; dependsOn?: string[]; nextRunAt?: Date } = {}): JobStep {
  return {
    id,
    jobId,
    orgId,
    step,
    stepKey: opts.stepKey ?? "",
    seq,
    dependsOn: opts.dependsOn ?? [],
    status: "pending",
    attempt: 0,
    maxAttempts: STEP_MAX_ATTEMPTS[step],
    claimId: null,
    leaseUntil: null,
    nextRunAt: (opts.nextRunAt ?? now).toISOString(),
    startedAt: null,
    finishedAt: null,
    input,
    output: null,
    outputSchema: null,
    errorCategory: null,
    errorMessage: null,
    history: [],
  };
}

/** The steps a completion adds to the job, as a list. */
export const nextSteps = (c: StepCompletion): JobStep[] => (c.status === "succeeded" && c.next ? (Array.isArray(c.next) ? c.next : [c.next]) : []);

/** Every step this one depends on has succeeded (D-121): only then may it be claimed. */
export function dependenciesMet(step: Pick<JobStep, "dependsOn">, steps: readonly Pick<JobStep, "id" | "status">[]): boolean {
  return step.dependsOn.every((id) => steps.find((s) => s.id === id)?.status === "succeeded");
}

/** A step a worker may take: due and pending, or running with a lease that has run out (its worker stopped). */
export function isClaimable(step: Pick<JobStep, "status" | "nextRunAt" | "leaseUntil">, now: Date): boolean {
  if (step.status === "pending") return Date.parse(step.nextRunAt) <= now.getTime();
  return step.status === "running" && step.leaseUntil !== null && Date.parse(step.leaseUntil) < now.getTime();
}

/** The claim itself, as both repositories apply it: a new claim id, a fresh lease, the next attempt number. */
export function claimed(step: JobStep, claimId: string, now: Date, leaseMs: number): JobStep {
  const at = now.toISOString();
  const history = step.history.map((h) => (h.endedAt === null ? { ...h, endedAt: at, outcome: "lease_expired" as const } : h));
  return {
    ...step,
    status: "running",
    attempt: step.attempt + 1,
    claimId,
    leaseUntil: new Date(now.getTime() + leaseMs).toISOString(),
    startedAt: step.startedAt ?? at,
    history: [...history, { attempt: step.attempt + 1, claimId, startedAt: at, endedAt: null, outcome: null, detail: null }],
  };
}

/** Applies a completion to the step (the repository checks the claim first). */
export function completed(step: JobStep, c: StepCompletion, now: Date): JobStep {
  const at = now.toISOString();
  const close = (outcome: StepAttempt["outcome"], detail: string | null) => step.history.map((h) => (h.claimId === step.claimId && h.endedAt === null ? { ...h, endedAt: at, outcome, detail } : h));
  if (c.status === "succeeded") return { ...step, status: "succeeded", claimId: null, leaseUntil: null, finishedAt: at, output: c.output, outputSchema: c.outputSchema, errorCategory: null, errorMessage: null, history: close("succeeded", null) };
  if (c.status === "retry") {
    return {
      ...step,
      status: "pending",
      claimId: null,
      leaseUntil: null,
      nextRunAt: c.nextRunAt,
      attempt: c.deferred ? Math.max(0, step.attempt - 1) : step.attempt,
      errorCategory: c.errorCategory,
      errorMessage: c.errorMessage.slice(0, 500),
      history: close(c.deferred ? "deferred" : "retry", c.errorCategory),
    };
  }
  return { ...step, status: "failed", claimId: null, leaseUntil: null, finishedAt: at, errorCategory: c.errorCategory, errorMessage: c.errorMessage.slice(0, 500), history: close("failed", c.errorCategory) };
}

/** Summary for the page and the API: no claim ids, no quota context. */
export interface JobSummary {
  id: string;
  status: JobStatus;
  failureCategory: DocumentJob["failureCategory"];
  createdAt: string;
  updatedAt: string;
  path: JobPath;
  steps: { step: JobStepName; stepKey: string; status: StepStatus; attempt: number; maxAttempts: number; errorCategory: string | null; startedAt: string | null; finishedAt: string | null; nextRunAt: string }[];
}

export function jobSummary(job: DocumentJob, steps: JobStep[]): JobSummary {
  return {
    id: job.id,
    status: job.status,
    failureCategory: job.failureCategory,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    path: job.path,
    steps: [...steps].sort((a, b) => a.seq - b.seq).map((s) => ({ step: s.step, stepKey: s.stepKey, status: s.status, attempt: s.attempt, maxAttempts: s.maxAttempts, errorCategory: s.errorCategory, startedAt: s.startedAt, finishedAt: s.finishedAt, nextRunAt: s.nextRunAt })),
  };
}

/** One scheduler run of the job runner (D-118): what woke it, how long, which steps it worked on and how they ended. */
export interface RunnerTick {
  id: string;
  trigger: "scheduler" | "manual";
  startedAt: string;
  finishedAt: string;
  claimed: number;
  /** ok: worked on steps; idle: nothing was due; error: the run itself failed (e.g. the database); disabled: jobs off. */
  outcome: "ok" | "idle" | "error" | "disabled";
  errorCategory: string | null;
  steps: { jobId: string; step: JobStepName; attempt: number; outcome: string }[];
}
