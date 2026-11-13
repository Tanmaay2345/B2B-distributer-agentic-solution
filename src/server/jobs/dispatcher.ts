import type { RunnerTick } from "@/domain/jobs";
import type { BatchRepository } from "../ports";
import type { JobRunner } from "./runner";

/**
 * The scheduler's side of the document job runner (D-118, harness Phase 3):
 *
 *   scheduler (pg_cron, every minute) → POST /api/internal/jobs/tick → JobDispatcher.tick → JobRunner.dispatch → steps
 *
 * The dispatcher only decides how much work one tick may take on and keeps a record of it. Finding due work, claiming it,
 * leases, retries, fencing and completion stay with the D-117 runner and repository, so a tick can never do anything an
 * upload, a Retry or a status check could not, and any number of ticks may overlap safely (every step is claimed
 * atomically, one worker at a time).
 */

export interface DispatchLimits {
  /** Steps one tick claims at most. */
  maxSteps: number;
  /** No new step is claimed after this long; a step already started runs to its own end (Gemini stops at 120 s). */
  claimBudgetMs: number;
  /** The record of runs is kept this long. */
  historyDays: number;
}

export const DEFAULT_DISPATCH_LIMITS: DispatchLimits = { maxSteps: 4, claimBudgetMs: 20_000, historyDays: 14 };

export class JobDispatcher {
  private limits: DispatchLimits;

  constructor(
    private repo: BatchRepository,
    private runner: JobRunner,
    private clock: { now: () => Date; newId: () => string },
    private enabled: () => boolean,
    limits: Partial<DispatchLimits> = {},
  ) {
    this.limits = { ...DEFAULT_DISPATCH_LIMITS, ...limits };
  }

  /** One scheduler run. Never throws: a failed run is reported (and recorded when the database allows). */
  async tick(trigger: RunnerTick["trigger"]): Promise<RunnerTick> {
    const started = this.clock.now();
    const base = { id: this.clock.newId(), trigger, startedAt: started.toISOString() };
    // Jobs off: nothing to do and nothing recorded (the table may not even exist where the migration is not applied).
    if (!this.enabled()) return { ...base, finishedAt: started.toISOString(), claimed: 0, outcome: "disabled", errorCategory: null, steps: [] };
    let tick: RunnerTick;
    try {
      const steps = await this.runner.dispatch({ maxSteps: this.limits.maxSteps, claimUntil: started.getTime() + this.limits.claimBudgetMs });
      tick = { ...base, finishedAt: this.clock.now().toISOString(), claimed: steps.length, outcome: steps.length ? "ok" : "idle", errorCategory: null, steps };
    } catch (error) {
      // The run itself failed (e.g. the database): the next tick simply tries again; nothing is retried here.
      const code = (error as { code?: unknown })?.code;
      const category = `${error instanceof Error ? error.name : "unknown"}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `:${code}` : ""}`;
      console.error("job dispatch failed", category);
      tick = { ...base, finishedAt: this.clock.now().toISOString(), claimed: 0, outcome: "error", errorCategory: category.slice(0, 80), steps: [] };
    }
    await this.repo.recordRunnerTick(tick).catch((e) => console.error("job dispatch not recorded", e instanceof Error ? e.name : "unknown"));
    // Once an hour (the first tick of the hour), drop the record of runs older than the history window.
    if (started.getUTCMinutes() === 0) {
      const before = new Date(started.getTime() - this.limits.historyDays * 24 * 60 * 60 * 1000).toISOString();
      await this.repo.purgeRunnerTicks(before).catch((e) => console.error("job dispatch history not purged", e instanceof Error ? e.name : "unknown"));
    }
    return tick;
  }
}
