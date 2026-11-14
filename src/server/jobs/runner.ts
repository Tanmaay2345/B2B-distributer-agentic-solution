import { STEP_RETRY_BACKOFF_MS, type ClaimedStep, type JobStepName, type StepCompletion } from "@/domain/jobs";
import { WORKERS, checkInput, checkOutput } from "@/domain/workers";
import type { BatchRepository } from "../ports";

/**
 * The durable document job runner (D-117, harness Phase 2). A library, not a process: whoever calls `runJob` or
 * `recover` (the upload's `after()`, or a script) works through the steps that are due, and the scheduler's `dispatch` (D-118,
 * D-144: the only trigger once a request has ended) does the same for every job; one claim
 * at a time, and stops. Nothing assumes the caller lives longer than one request.
 *
 *   * claim      — the repository hands out a due step with a new claim id and a lease (atomic; two callers never get
 *                  the same step). A running step whose lease ran out (its worker stopped) is due again.
 *   * heartbeat  — while a step runs, its lease is renewed; a renewal that fails means another worker took over.
 *   * fencing    — the step's end is written only while the worker still holds the claim; the business write itself is
 *                  fenced by the document's D-115 claim id, so a stale worker can change neither the job nor the document.
 *   * retries    — a step that throws (infrastructure trouble) is tried again later, at most `maxAttempts` starts in all,
 *                  counting starts that crashed; then the job fails and the document says so.
 *
 * What a step does is the executor's business (BatchService): the runner never reads documents or saves readings itself.
 */

export interface JobStepExecutor {
  /** Runs the claimed step. Throws only for trouble that a later attempt may not have (database, storage). */
  executeStep(claimed: ClaimedStep): Promise<StepCompletion>;
  /** The step will not be tried again: record on the document why the reading stopped (best effort). */
  abandon(claimed: ClaimedStep, reason: string): Promise<void>;
}

/** One step a dispatch worked on, for the scheduler's run history (ids and outcomes only). */
export interface StepRun {
  jobId: string;
  step: ClaimedStep["step"]["step"];
  attempt: number;
  outcome: "succeeded" | "retry" | "failed" | "exhausted" | "claim_lost";
}

export interface JobRunnerTimings {
  /** How long a claim holds without a heartbeat. Longer than one paid reading (Gemini stops at 120 s). */
  leaseMs: number;
  heartbeatMs: number;
  /** Steps one call works through at most (a fallback job with several retailer sections has a few dozen at most). */
  maxStepsPerRun: number;
  /** Steps of one call running at the same time (D-121): independent steps, e.g. one per retailer section. */
  parallelSteps: number;
  /** D-130: replaces a step's own time limit (WORKERS[step].timeoutMs); tests use short ones. */
  stepTimeoutMs?: Partial<Record<JobStepName, number>>;
  /**
   * D-140: a run started by a request (`runJob`, `recover`) claims no new step after this long. A step already claimed
   * runs to its end within its own limit, so one request's work ends within budget + the longest step (125 s + 170 s =
   * 295 s), inside a 300 s function limit — never cut off mid-step. What is left waits for the scheduler's next tick (D-144:
   * a status check no longer resumes jobs). The scheduler's own runs (`dispatch`) have their own, shorter claim window.
   */
  claimBudgetMs: number;
}

/** D-130: a step that ran past its time limit. Its work may still finish; nothing it returns is recorded. */
export class StepTimeoutError extends Error {
  constructor(readonly step: JobStepName, readonly ms: number) {
    super(`the ${step.replace("_", " ")} step did not finish within ${Math.round(ms / 1000)} s`);
    this.name = "StepTimeoutError";
  }
}

/**
 * D-132: one run can finish the largest job graph there is — reads (the first, the fallback), two
 * checks per section for up to MAX_SECTION_AGENTS (20) sections plus the lines without a retailer, consolidation and
 * the save: 3 + 2 × 20 + 1 + 2 = 46 (before: 40, so a 20-section slip stopped short of its save in the run that read it).
 */
export const MAX_STEPS_PER_RUN = 64;
/** D-140: see `JobRunnerTimings.claimBudgetMs`. Long enough that a fallback still starts after Gemini's 120 s limit. */
export const REQUEST_CLAIM_BUDGET_MS = 125_000;
export const DEFAULT_JOB_TIMINGS: JobRunnerTimings = { leaseMs: 3 * 60 * 1000, heartbeatMs: 30 * 1000, maxStepsPerRun: MAX_STEPS_PER_RUN, parallelSteps: 4, claimBudgetMs: REQUEST_CLAIM_BUDGET_MS };

export class JobRunner {
  private timings: JobRunnerTimings;

  constructor(
    private repo: BatchRepository,
    private executor: JobStepExecutor,
    private clock: { now: () => Date; newId: () => string },
    timings: Partial<JobRunnerTimings> = {},
    /** This deployment's jobs only (D-118): a runner never claims a job another environment created. */
    private scope: string = "default",
  ) {
    this.timings = { ...DEFAULT_JOB_TIMINGS, ...timings };
  }

  /** Works through one job's due steps. Returns how many steps this call ran. */
  runJob(jobId: string): Promise<number> {
    return this.run({ jobId });
  }

  /** Picks up due or abandoned steps, of one document or of any (recovery after interrupted requests). */
  recover(filter: { batchId?: string } = {}): Promise<number> {
    return this.run(filter);
  }

  /**
   * Works through due steps of any job (the scheduler's entry point, D-118), bounded: at most `maxSteps` claims, and no
   * new claim once `claimUntil` has passed (a step already started runs to its end, within its own time limit).
   * Reports what each step ended with. Claims are atomic, so any number of dispatches may run at the same time.
   */
  async dispatch(limits: { maxSteps: number; claimUntil: number; parallel?: number }): Promise<StepRun[]> {
    // D-129: up to `parallel` steps at the same time (before: one after another, so one tick started about one paid
    // reading and a queue drained at about one document a minute); claims stop at `maxSteps` or once `claimUntil` passes.
    const parallel = Math.max(1, Math.floor(limits.parallel ?? 1));
    const runs: StepRun[] = [];
    const active = new Set<Promise<void>>();
    let more = true;
    let finished = 0; // D-134: steps that ended (each may have added new due steps)
    const fill = async () => {
      while (more && runs.length < limits.maxSteps && active.size < parallel && this.clock.now().getTime() < limits.claimUntil) {
        const claim = await this.repo.claimStep({ scope: this.scope }, this.clock.newId(), this.clock.now(), this.timings.leaseMs);
        if (!claim) {
          more = false; // nothing due now; a step that finishes may add one, so look again then
          return;
        }
        const run: StepRun = { jobId: claim.job.id, step: claim.step.step, attempt: claim.step.attempt, outcome: "claim_lost" };
        runs.push(run);
        const done: Promise<void> = this.execute(claim)
          .then((outcome) => void (run.outcome = outcome), () => undefined)
          .finally(() => {
            finished++;
            active.delete(done);
          });
        active.add(done);
      }
    };
    for (;;) {
      const before = finished;
      await fill();
      if (active.size === 0) {
        // D-134: a step that ended while the claim above was in flight may have added due work the claim could not see
        // yet; stop only when no step ended during this fill.
        if (finished === before) break;
        more = true;
        continue;
      }
      await Promise.race(active);
      more = true;
    }
    return runs;
  }

  /**
   * Claims and runs due steps, up to `parallelSteps` at the same time (D-121). Only steps whose dependencies have all
   * succeeded can be claimed, so this runs exactly the independent ones together; when one ends (and perhaps adds new
   * steps, e.g. one per retailer section), it looks again. Ends when nothing is running and nothing can be claimed.
   */
  private async run(filter: { jobId?: string; batchId?: string }): Promise<number> {
    const claimUntil = this.clock.now().getTime() + this.timings.claimBudgetMs; // D-140
    let ran = 0;
    let finished = 0; // D-134: steps that ended (each may have added new due steps)
    const active = new Set<Promise<void>>();
    const fill = async () => {
      while (ran < this.timings.maxStepsPerRun && active.size < this.timings.parallelSteps && this.clock.now().getTime() < claimUntil) {
        const claim = await this.repo.claimStep({ ...filter, scope: this.scope }, this.clock.newId(), this.clock.now(), this.timings.leaseMs);
        if (!claim) return;
        ran++;
        const done: Promise<void> = this.execute(claim).then(
          () => undefined,
          () => undefined,
        ).finally(() => {
          finished++;
          active.delete(done);
        });
        active.add(done);
      }
    };
    for (;;) {
      const before = finished;
      await fill();
      if (active.size === 0) {
        // D-134: a step that ended while the claim above was in flight (it looked before that step committed the next
        // ones) may have added due work: look again. Stop only when nothing is running and no step ended meanwhile.
        if (finished === before) break;
        continue;
      }
      await Promise.race(active);
    }
    return ran;
  }

  private async execute(claim: ClaimedStep): Promise<StepRun["outcome"]> {
    const { step, claimId } = claim;
    if (step.attempt > step.maxAttempts) {
      // Started too often without finishing (each start crashed or was cut off): stop here, say so on the document.
      await this.giveUp(claim, `the ${step.step.replace("_", " ")} step was interrupted ${step.attempt - 1} times`);
      return "exhausted";
    }
    // D-130: the worker's contract. An input it does not accept is a defect, not trouble a retry could fix: the job
    // stops here, the document says so, and nothing runs on the bad input.
    const input = checkInput(step.step, step.input);
    if (!input.ok) {
      console.error("job step input refused", step.step, input.problem);
      await this.giveUp(claim, `the ${step.step.replace("_", " ")} step was given input it does not accept`, "job_input_invalid");
      return "failed";
    }
    let lost = false;
    const heartbeat = setInterval(() => {
      const until = new Date(this.clock.now().getTime() + this.timings.leaseMs).toISOString();
      void this.repo
        .renewStepLease(step.id, claimId, until)
        .then((ok) => {
          if (!ok) lost = true;
        })
        .catch(() => undefined); // a missed renewal is not fatal: the next one or the end will tell
    }, this.timings.heartbeatMs);
    let completion: StepCompletion;
    const limit = this.timings.stepTimeoutMs?.[step.step] ?? WORKERS[step.step].timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      completion = await Promise.race([
        this.executor.executeStep(claim),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new StepTimeoutError(step.step, limit)), limit))),
      ]);
    } catch (error) {
      // Only the error's class and code are stored (members of the organisation can read job steps): a database or
      // storage message can carry values, never the provider's text, which readings already reduce to categories.
      const code = (error as { code?: unknown })?.code;
      const message = `${error instanceof Error ? error.name : "unknown error"}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}`;
      console.error("job step failed", step.step, step.attempt, error instanceof Error ? error.name : "unknown");
      if (step.attempt >= step.maxAttempts) {
        clearInterval(heartbeat);
        await this.giveUp(claim, `the ${step.step.replace("_", " ")} step failed ${step.attempt} times`);
        return "exhausted";
      }
      const wait = STEP_RETRY_BACKOFF_MS[Math.min(step.attempt - 1, STEP_RETRY_BACKOFF_MS.length - 1)];
      // A timed-out step is abandoned: this completion releases its claim, so whatever it returns later is refused.
      const timedOut = error instanceof StepTimeoutError;
      completion = { status: "retry", nextRunAt: new Date(this.clock.now().getTime() + wait).toISOString(), errorCategory: timedOut ? "step_timeout" : "step_error", errorMessage: (timedOut ? error.message : message).slice(0, 500) };
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timer);
    }
    // D-130: an output outside the worker's contract is never recorded or passed on.
    if (completion.status === "succeeded") {
      const out = checkOutput(step.step, completion.outputSchema, completion.output);
      if (!out.ok) {
        console.error("job step output refused", step.step, out.problem);
        await this.giveUp(claim, `the ${step.step.replace("_", " ")} step produced a result it may not produce`, "job_output_invalid");
        return "failed";
      }
    }
    const saved = await this.repo.completeStep(step.id, claimId, completion, this.clock.now());
    if (!saved || lost) {
      // Another worker holds the step now (this one was too slow, or the job was cancelled or replaced): nothing of ours
      // was written to the job, and the document is protected by its own claim id.
      console.error("job step result not recorded: claim lost", step.step, step.attempt);
      return "claim_lost";
    }
    return completion.status === "succeeded" ? "succeeded" : completion.status === "retry" ? "retry" : "failed";
  }

  private async giveUp(claim: ClaimedStep, reason: string, category: "job_step_exhausted" | "job_input_invalid" | "job_output_invalid" = "job_step_exhausted"): Promise<void> {
    await this.executor.abandon(claim, reason).catch((e) => console.error("abandoned job not recorded on the document", e instanceof Error ? e.name : "unknown"));
    await this.repo.completeStep(claim.step.id, claim.claimId, { status: "failed", errorCategory: category, errorMessage: reason, job: { status: "failed", failureCategory: category } }, this.clock.now());
  }
}
