import { estimateCost } from "@/domain/provider-prices";
import type { FieldReport } from "./report";

/**
 * Headline reliability metrics of one evaluation run (D-119, Phase 4), from the per-case results the eval script already
 * collects. Pure: it only counts what the run recorded. An offline run (synthetic or fixture reader) measures the harness,
 * never a provider; the report says which kind of run it was.
 */

export interface BenchmarkCase {
  id: string;
  report?: FieldReport;
  error?: string;
  seconds?: number;
  /** The adapter's attempts for this case (one per request), when the reader reports them. */
  attempts?: { outcome: string }[];
  usage?: { inputTokens: number | null; outputTokens: number | null; thoughtTokens: number | null; totalTokens: number | null } | null;
}

export interface Rate {
  numerator: number;
  denominator: number;
  /** numerator / denominator, or null when there is nothing to divide by. */
  value: number | null;
}

export interface Benchmark {
  cases: number;
  answered: number;
  retailerAccuracy: Rate;
  productAccuracy: Rate;
  quantityAccuracy: Rate;
  unitAccuracy: Rate;
  /** Expected lines found under their own retailer. A line under another retailer is the costliest error. */
  associationAccuracy: Rate;
  linesUnderWrongRetailer: number;
  /** Answered on the first request. */
  firstAttemptSuccess: Rate;
  /** Of the cases whose first request failed, the share that was answered on a later one. */
  recoverySuccess: Rate;
  /** Cases with no usable answer at all. */
  failureRate: Rate;
  latencySeconds: { mean: number | null; median: number | null; max: number | null };
  /** Estimated at list price; null when the model's price is not known (never guessed). */
  costUsd: { total: number | null; perAnsweredDocument: number | null; pricedAs: string | null };
}

const rate = (numerator: number, denominator: number): Rate => ({ numerator, denominator, value: denominator === 0 ? null : numerator / denominator });

export function computeBenchmark(results: readonly BenchmarkCase[], pricedModel: string | null): Benchmark {
  const field = (k: "retailerName" | "productName" | "quantity" | "unit") =>
    results.reduce((acc, r) => (r.report ? { c: acc.c + r.report.fields[k].correct, t: acc.t + r.report.fields[k].total } : acc), { c: 0, t: 0 });
  const answered = results.filter((r) => r.report && !r.error);
  const requests = (r: BenchmarkCase) => r.attempts?.length ?? 1;
  const firstOutcome = (r: BenchmarkCase) => r.attempts?.[0]?.outcome ?? (r.error ? "error" : "answered");
  const firstFailed = results.filter((r) => firstOutcome(r) !== "answered");
  const lines = results.reduce(
    (acc, r) => (r.report ? { expected: acc.expected + r.report.lines.expected, own: acc.own + (r.report.lines.matched - r.report.lines.wrongStore), wrong: acc.wrong + r.report.lines.wrongStore } : acc),
    { expected: 0, own: 0, wrong: 0 },
  );
  const secs = results.map((r) => r.seconds).filter((s): s is number => typeof s === "number").sort((a, b) => a - b);
  // Thinking is billed as output: it is added to the answer's tokens here.
  const usages = results.map((r) => (r.usage ? { inputTokens: r.usage.inputTokens, outputTokens: (r.usage.outputTokens ?? 0) + (r.usage.thoughtTokens ?? 0), totalTokens: null } : null));
  const anyTokens = usages.some((u) => u && (u.inputTokens ?? 0) + (u.outputTokens ?? 0) > 0);
  const cost = anyTokens ? estimateCost(pricedModel, usages) : null;
  const f = { r: field("retailerName"), p: field("productName"), q: field("quantity"), u: field("unit") };
  return {
    cases: results.length,
    answered: answered.length,
    retailerAccuracy: rate(f.r.c, f.r.t),
    productAccuracy: rate(f.p.c, f.p.t),
    quantityAccuracy: rate(f.q.c, f.q.t),
    unitAccuracy: rate(f.u.c, f.u.t),
    associationAccuracy: rate(lines.own, lines.expected),
    linesUnderWrongRetailer: lines.wrong,
    firstAttemptSuccess: rate(answered.filter((r) => requests(r) === 1).length, results.length),
    recoverySuccess: rate(firstFailed.filter((r) => r.report && !r.error).length, firstFailed.length),
    failureRate: rate(results.length - answered.length, results.length),
    latencySeconds: {
      mean: secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null,
      median: secs.length ? (secs.length % 2 ? secs[(secs.length - 1) / 2] : (secs[secs.length / 2 - 1] + secs[secs.length / 2]) / 2) : null,
      max: secs.length ? secs[secs.length - 1] : null,
    },
    costUsd: {
      total: anyTokens ? (cost?.usd ?? null) : 0,
      perAnsweredDocument: anyTokens ? (cost && answered.length ? cost.usd / answered.length : null) : 0,
      pricedAs: cost?.pricedAs ?? null,
    },
  };
}

export function renderBenchmark(b: Benchmark, kind: "offline" | "real"): string {
  const p = (r: Rate) => (r.value === null ? "n/a" : `${(100 * r.value).toFixed(1)}% (${r.numerator}/${r.denominator})`);
  const s = (x: number | null) => (x === null ? "n/a" : `${x.toFixed(1)} s`);
  const usd = (x: number | null) => (x === null ? "unknown (no listed price)" : `$${x.toFixed(4)}`);
  return [
    `## Reliability benchmark (${kind === "real" ? "REAL provider run" : "OFFLINE run: no AI read the documents; this checks the harness, not a provider"})`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Documents | ${b.cases} (answered ${b.answered}) |`,
    `| Retailer accuracy | ${p(b.retailerAccuracy)} |`,
    `| Product accuracy | ${p(b.productAccuracy)} |`,
    `| Quantity accuracy | ${p(b.quantityAccuracy)} |`,
    `| Unit accuracy | ${p(b.unitAccuracy)} |`,
    `| Retailer–product association | ${p(b.associationAccuracy)}; lines under a wrong retailer: ${b.linesUnderWrongRetailer} |`,
    `| First-attempt success | ${p(b.firstAttemptSuccess)} |`,
    `| Recovery after a failed first request | ${p(b.recoverySuccess)} |`,
    `| Failure rate (no usable answer) | ${p(b.failureRate)} |`,
    `| Latency | mean ${s(b.latencySeconds.mean)} · median ${s(b.latencySeconds.median)} · max ${s(b.latencySeconds.max)} |`,
    `| Cost (list price, estimate) | total ${usd(b.costUsd.total)} · per answered document ${usd(b.costUsd.perAnsweredDocument)}${b.costUsd.pricedAs ? ` · priced as ${b.costUsd.pricedAs}` : ""} |`,
    "",
  ].join("\n");
}
