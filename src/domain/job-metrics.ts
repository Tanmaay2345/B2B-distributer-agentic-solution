import type { DocumentJob, JobStep, JobStepName } from "./jobs";
import { estimateCost, estimateUnitCost } from "./provider-prices";

/**
 * Operational metrics of the document job harness (D-133, orchestration harness M6), computed from what the jobs
 * already store — every attempt's start, end and outcome, each read's provider attempts with their token counts, the
 * job's path and status. Pure: no I/O. Counts, durations and estimated costs only: no organisation, document or
 * reading content leaves here.
 *
 * Costs are ESTIMATES at list price (provider-prices.ts); a model without a listed price is counted as unpriced, never
 * guessed. Durations are wall-clock times between stored timestamps.
 */

export interface Quantiles {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface StepMetrics {
  /** Real attempts (a wait for a reading slot is not one). */
  attempts: number;
  succeeded: number;
  failed: number;
  /** Attempts that ended in a retry (infrastructure trouble or a timeout). */
  retries: number;
  timeouts: number;
  /** Waits for a reading slot (D-128). */
  waits: number;
  /** Attempts whose worker stopped renewing (another took over). */
  leaseExpired: number;
  duration: Quantiles;
}

export interface ProviderMetrics {
  requests: number;
  errors: number;
  timeouts: number;
  /** Requests the reading limits refused (never sent). */
  refused: number;
  /** errors + timeouts, over requests sent. */
  failureRate: number | null;
}

export interface JobMetrics {
  window: { from: string; to: string };
  jobs: { total: number; byStatus: Record<string, number>; fallbackPath: number };
  steps: Partial<Record<JobStepName, StepMetrics>>;
  /** Job created → its first read really started. */
  queueWait: Quantiles;
  /** Job created → job ended (needs review or failed). */
  jobTime: Quantiles;
  reads: { total: number; failed: number; byCategory: Record<string, number> };
  providers: Record<string, ProviderMetrics>;
  cost: { documentsPriced: number; documentsUnpriced: number; usdTotal: number; usdPerPricedDocument: number | null };
  alerts: string[];
}

/** D-133: when metrics are worth an alert line. Evaluated only with enough data to mean something. */
export const METRIC_ALERTS = {
  /** At least this many real requests to a provider before its failure rate is judged. */
  minRequests: 5,
  providerFailureRate: 0.5,
  /** At least this many jobs before job outcomes are judged. */
  minJobs: 5,
  jobFailureRate: 0.3,
  readP95Ms: 150_000,
  queueWaitP95Ms: 10 * 60_000,
};

interface ReadOutcomeLike {
  result?: { source?: { provider?: string; model?: string | null } } | null;
  failure?: { category?: string } | null;
  reader?: { provider?: string; model?: string | null };
  attempts?: { outcome?: string; provider?: string; servedModel?: string | null; units?: number | null; errorName?: string | null; tokens?: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null }[];
}

export function quantiles(values: readonly number[]): Quantiles {
  if (values.length === 0) return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: sorted[sorted.length - 1] };
}

const READS = new Set<JobStepName>(["read_document", "fallback_read"]);
const ENDED = new Set(["needs_review", "failed", "cancelled", "superseded"]);

export function jobMetrics(jobs: readonly { job: DocumentJob; steps: JobStep[] }[], window: { from: Date; to: Date }): JobMetrics {
  const byStatus: Record<string, number> = {};
  const steps: Partial<Record<JobStepName, StepMetrics & { durations: number[] }>> = {};
  const queueWaits: number[] = [];
  const jobTimes: number[] = [];
  const reads = { total: 0, failed: 0, byCategory: {} as Record<string, number> };
  const providers: Record<string, ProviderMetrics> = {};
  const cost = { documentsPriced: 0, documentsUnpriced: 0, usdTotal: 0 };
  let fallbackPath = 0;

  for (const { job, steps: list } of jobs) {
    byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
    if (job.path === "fallback") fallbackPath++;
    const created = Date.parse(job.createdAt);
    if (job.status === "needs_review" || job.status === "failed") jobTimes.push(Date.parse(job.updatedAt) - created);

    const firstRead = list.filter((s) => READS.has(s.step)).sort((a, b) => a.seq - b.seq)[0];
    const firstRealStart = firstRead?.history.find((h) => h.outcome !== "deferred")?.startedAt;
    if (firstRealStart) queueWaits.push(Math.max(0, Date.parse(firstRealStart) - created));

    let documentUsd = 0;
    let documentPriced = false;
    let documentUnpriced = false;
    for (const s of list) {
      const m = (steps[s.step] ??= { attempts: 0, succeeded: 0, failed: 0, retries: 0, timeouts: 0, waits: 0, leaseExpired: 0, duration: quantiles([]), durations: [] });
      for (const h of s.history) {
        if (h.outcome === "deferred") {
          m.waits++;
          continue;
        }
        m.attempts++;
        if (h.outcome === "succeeded") m.succeeded++;
        else if (h.outcome === "failed" || h.outcome === "exhausted") m.failed++;
        else if (h.outcome === "retry") {
          m.retries++;
          if (h.detail === "step_timeout") m.timeouts++;
        } else if (h.outcome === "lease_expired") m.leaseExpired++;
        if (h.endedAt && h.outcome !== "lease_expired") m.durations.push(Date.parse(h.endedAt) - Date.parse(h.startedAt));
      }

      if (!READS.has(s.step) || s.status !== "succeeded") continue;
      const out = s.output as ReadOutcomeLike | null;
      if (!out) continue;
      reads.total++;
      if (out.failure) {
        reads.failed++;
        const c = out.failure.category ?? "unknown";
        reads.byCategory[c] = (reads.byCategory[c] ?? 0) + 1;
      }
      const name = out.reader?.provider ?? out.result?.source?.provider ?? (s.step === "fallback_read" ? "fallback" : "primary");
      for (const a of out.attempts ?? []) {
        if (a.errorName === "InjectedTestFault") continue; // D-138: a Preview test failure sent nothing; not a provider's failure
        const p = (providers[a.provider ?? name] ??= { requests: 0, errors: 0, timeouts: 0, refused: 0, failureRate: null });
        if (a.outcome === "refused") {
          p.refused++;
          continue;
        }
        p.requests++;
        if (a.outcome === "error") p.errors++;
        if (a.outcome === "timed_out") p.timeouts++;
      }
      // D-137: a per-unit reader (Cloud Vision) is priced by its billed units, at list price.
      for (const a of out.attempts ?? []) {
        if (!a.units) continue;
        const usd = estimateUnitCost(a.provider ?? name, a.units, window.to);
        if (usd === null) documentUnpriced = true;
        else {
          documentUsd += usd;
          documentPriced = true;
        }
      }
      const tokens = (out.attempts ?? []).map((a) => a.tokens ?? null).filter((t) => t !== null);
      if (tokens.length) {
        const model = (out.attempts ?? []).find((a) => a.servedModel)?.servedModel ?? out.result?.source?.model ?? out.reader?.model ?? null;
        const priced = estimateCost(model, tokens, window.to);
        if (priced) {
          documentUsd += priced.usd;
          documentPriced = true;
        } else documentUnpriced = true;
      }
    }
    if (documentPriced) {
      cost.documentsPriced++;
      cost.usdTotal += documentUsd;
    } else if (documentUnpriced) cost.documentsUnpriced++;
  }

  for (const p of Object.values(providers)) p.failureRate = p.requests ? Math.round(((p.errors + p.timeouts) / p.requests) * 1000) / 1000 : null;
  const finalSteps: JobMetrics["steps"] = {};
  for (const [name, m] of Object.entries(steps) as [JobStepName, StepMetrics & { durations: number[] }][]) {
    const { durations, ...rest } = m;
    finalSteps[name] = { ...rest, duration: quantiles(durations) };
  }
  const queueWait = quantiles(queueWaits);
  const jobTime = quantiles(jobTimes);

  const alerts: string[] = [];
  for (const [name, p] of Object.entries(providers)) {
    if (p.requests >= METRIC_ALERTS.minRequests && (p.failureRate ?? 0) >= METRIC_ALERTS.providerFailureRate) alerts.push(`provider ${name}: ${Math.round((p.failureRate ?? 0) * 100)}% of ${p.requests} requests failed`);
  }
  const ended = jobs.filter((j) => ENDED.has(j.job.status) && j.job.status !== "superseded" && j.job.status !== "cancelled");
  const failedJobs = ended.filter((j) => j.job.status === "failed").length;
  if (ended.length >= METRIC_ALERTS.minJobs && failedJobs / ended.length >= METRIC_ALERTS.jobFailureRate) alerts.push(`jobs: ${failedJobs} of ${ended.length} failed`);
  const read = finalSteps.read_document?.duration;
  if (read && read.count >= METRIC_ALERTS.minJobs && (read.p95Ms ?? 0) > METRIC_ALERTS.readP95Ms) alerts.push(`reads: p95 ${Math.round((read.p95Ms ?? 0) / 1000)} s`);
  if (queueWait.count >= METRIC_ALERTS.minJobs && (queueWait.p95Ms ?? 0) > METRIC_ALERTS.queueWaitP95Ms) alerts.push(`queue: p95 wait ${Math.round((queueWait.p95Ms ?? 0) / 60000)} min`);
  const timeouts = Object.values(finalSteps).reduce((n, m) => n + (m?.timeouts ?? 0), 0);
  if (timeouts > 0) alerts.push(`steps: ${timeouts} timed out`);
  // D-137: a configuration fault (credentials, model, setting) is never a matter of waiting: one is enough to alert.
  const config = ["credentials", "model_unavailable", "not_configured"].reduce((n, c) => n + (reads.byCategory[c] ?? 0), 0);
  if (config > 0) alerts.push(`provider config: ${config} reading(s) failed on credentials, model or configuration`);

  return {
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    jobs: { total: jobs.length, byStatus, fallbackPath },
    steps: finalSteps,
    queueWait,
    jobTime,
    reads,
    providers,
    cost: { ...cost, usdTotal: Math.round(cost.usdTotal * 1_000_000) / 1_000_000, usdPerPricedDocument: cost.documentsPriced ? Math.round((cost.usdTotal / cost.documentsPriced) * 1_000_000) / 1_000_000 : null },
    alerts,
  };
}
