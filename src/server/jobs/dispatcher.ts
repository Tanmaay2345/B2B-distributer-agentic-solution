import type { RunnerTick } from "@/domain/jobs";
import { jobMetrics, type JobMetrics } from "@/domain/job-metrics";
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
  /** D-129: steps one tick runs at the same time. Paid readings are still bounded by the reading limits (D-084). */
  parallel: number;
  /** No new step is claimed after this long; a step already started runs to its own end (Gemini stops at 120 s). */
  claimBudgetMs: number;
  /** The record of runs is kept this long. */
  historyDays: number;
}

export const DEFAULT_DISPATCH_LIMITS: DispatchLimits = { maxSteps: 8, parallel: 4, claimBudgetMs: 20_000, historyDays: 14 };

/** D-129: how the scheduler and the queue are doing, for monitoring (ids and counts only, no organisation data). */
export interface SchedulerHealth {
  ok: boolean;
  /** Why it is not ok: no recent run while work waits, a backlog older than allowed, runs failing, leases expired. */
  problems: ("no_recent_tick" | "backlog" | "ticks_failing" | "expired_leases")[];
  /** When the most recent run ended (runs are recorded at their end). */
  lastTickAt: string | null;
  lastOkTickAt: string | null;
  dueSteps: number;
  oldestDueAt: string | null;
  runningSteps: number;
  expiredLeases: number;
  queuedJobs: number;
  /** The oldest job still waiting its turn (D-128 queue). */
  oldestQueuedAt: string | null;
}

/** D-129: thresholds for SchedulerHealth (the scheduler runs every minute; a reading takes up to a few minutes). */
/** D-133: metrics are computed over this window, and their alert lines logged at most this often per server. */
export const METRICS_WINDOW_MS = 60 * 60_000;
export const METRICS_ALERT_EVERY_MS = 10 * 60_000;
/** At most this many jobs go into one metrics computation (the newest). */
export const METRICS_MAX_JOBS = 500;
export const HEALTH_LIMITS = { tickWithinMs: 3 * 60_000, backlogWithinMs: 10 * 60_000, failingTicks: 3 };
/** Runs looked at for the latest end: enough to cover overlapping runs of the last few minutes. */
const HEALTH_RECENT_TICKS = 20;

export class JobDispatcher {
  private limits: DispatchLimits;
  private lastMetricsAlert = 0;

  constructor(
    private repo: BatchRepository,
    private runner: JobRunner,
    private clock: { now: () => Date; newId: () => string },
    private enabled: () => boolean,
    limits: Partial<DispatchLimits> = {},
    /** This deployment's jobs (D-118): its health counts only them. */
    private scope: string = "default",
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
      const steps = await this.runner.dispatch({ maxSteps: this.limits.maxSteps, parallel: this.limits.parallel, claimUntil: started.getTime() + this.limits.claimBudgetMs });
      tick = { ...base, finishedAt: this.clock.now().toISOString(), claimed: steps.length, outcome: steps.length ? "ok" : "idle", errorCategory: null, steps };
    } catch (error) {
      // The run itself failed (e.g. the database): the next tick simply tries again; nothing is retried here.
      const code = (error as { code?: unknown })?.code;
      const category = `${error instanceof Error ? error.name : "unknown"}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `:${code}` : ""}`;
      console.error("job dispatch failed", category);
      tick = { ...base, finishedAt: this.clock.now().toISOString(), claimed: 0, outcome: "error", errorCategory: category.slice(0, 80), steps: [] };
    }
    await this.repo.recordRunnerTick(tick).catch((e) => console.error("job dispatch not recorded", e instanceof Error ? e.name : "unknown"));
    // D-129: each run also says when work is backing up (an alert line monitoring can match: "ALERT document-jobs").
    if (tick.outcome !== "error") {
      const health = await this.health().catch(() => null);
      if (health && !health.ok) console.error("ALERT document-jobs", JSON.stringify({ problems: health.problems, dueSteps: health.dueSteps, oldestDueAt: health.oldestDueAt, expiredLeases: health.expiredLeases }));
      // D-133: what the last hour's jobs say (failure rates, slow reads, queue waits, timeouts), at most every 10 min.
      if (started.getTime() - this.lastMetricsAlert >= METRICS_ALERT_EVERY_MS) {
        this.lastMetricsAlert = started.getTime();
        const metrics = await this.metrics(METRICS_WINDOW_MS).catch(() => null);
        for (const alert of metrics?.alerts ?? []) console.error("ALERT document-jobs metrics", alert);
      }
    }
    // Once an hour (the first tick of the hour), drop the record of runs older than the history window.
    if (started.getUTCMinutes() === 0) {
      const before = new Date(started.getTime() - this.limits.historyDays * 24 * 60 * 60 * 1000).toISOString();
      await this.repo.purgeRunnerTicks(before).catch((e) => console.error("job dispatch history not purged", e instanceof Error ? e.name : "unknown"));
    }
    return tick;
  }

  /** D-133: the harness's metrics over the last `windowMs`, this deployment's jobs only (counts, times, estimated cost). */
  async metrics(windowMs: number = METRICS_WINDOW_MS): Promise<JobMetrics> {
    const to = this.clock.now();
    const from = new Date(to.getTime() - windowMs);
    return jobMetrics(await this.repo.listRecentJobs(this.scope, from.toISOString(), METRICS_MAX_JOBS), { from, to });
  }

  /**
   * D-129: is the scheduler running and keeping up? Not ok when work is due but no run happened recently (the schedule
   * stopped), when the oldest due step has waited too long (a backlog), when the last runs all failed, or when leases
   * expired without being taken over (workers dying, nobody picking up).
   */
  async health(): Promise<SchedulerHealth> {
    const now = this.clock.now().getTime();
    const [stats, recent] = await Promise.all([this.repo.jobQueueStats(this.scope, this.clock.now()), this.repo.listRunnerTicks(HEALTH_RECENT_TICKS)]);
    // A run is recorded when it ENDS, minutes after its start when it read documents: what shows the scheduler is alive
    // is the most recent end (review fix: the newest start of a busy scheduler is always minutes old).
    const ended = (t: { finishedAt: string }) => Date.parse(t.finishedAt);
    const byEnd = [...recent].sort((a, b) => ended(b) - ended(a));
    const lastTickAt = byEnd[0]?.finishedAt ?? null;
    const lastOk = byEnd.find((t) => t.outcome === "ok" || t.outcome === "idle");
    const ticks = recent.slice(0, HEALTH_LIMITS.failingTicks); // the latest runs by start, for "keeps failing"
    const waiting = stats.dueSteps > 0 || stats.runningSteps > 0 || stats.queuedJobs > 0;
    const problems: SchedulerHealth["problems"] = [];
    if (waiting && (!lastTickAt || now - Date.parse(lastTickAt) > HEALTH_LIMITS.tickWithinMs)) problems.push("no_recent_tick");
    // A backlog: a due step not picked up for too long, or a reading waiting its turn in the queue for too long.
    const oldest = [stats.oldestDueAt, stats.oldestQueuedAt].filter((x): x is string => x !== null).map(Date.parse);
    if (oldest.length && now - Math.min(...oldest) > HEALTH_LIMITS.backlogWithinMs) problems.push("backlog");
    if (ticks.length >= HEALTH_LIMITS.failingTicks && ticks.every((t) => t.outcome === "error")) problems.push("ticks_failing");
    if (stats.expiredLeases > 0 && (!lastTickAt || now - Date.parse(lastTickAt) > HEALTH_LIMITS.tickWithinMs)) problems.push("expired_leases");
    return { ok: problems.length === 0, problems, lastTickAt, lastOkTickAt: lastOk?.finishedAt ?? null, ...stats };
  }
}
