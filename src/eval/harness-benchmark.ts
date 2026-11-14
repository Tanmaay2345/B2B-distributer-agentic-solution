import { createHash } from "node:crypto";
import type { ExtractionOutput } from "@/domain/extraction";
import type { JobMetrics } from "@/domain/job-metrics";
import type { BatchStatus } from "@/domain/types";
import type { Extractor, ExtractorInput } from "@/server/ports";
import type { BatchService } from "@/server/service";
import { computeBenchmark, type Benchmark } from "./benchmark";
import { fieldLevelReport, type FieldReport } from "./report";

/**
 * D-136 (orchestration harness, M8): a benchmark of the WHOLE harness, not only the reader. Documents with answer keys
 * go in through the same path a person uses (upload → reading job → scheduler ticks → saved review state); what comes
 * out is scored against the keys, and the harness's own records give time, retries, failures and cost (D-133).
 *
 * Offline (the default) the reader is a keyed fake that returns each document's answer key, optionally with injected
 * faults: that measures the harness — duplicates, recovery, stuck jobs, queueing — never a provider's accuracy. A paid
 * run passes a real reader; it is refused unless the caller says `paid: true` (the script asks for --allow-paid and a
 * cost ceiling).
 */

export interface HarnessDoc {
  id: string;
  bytes: Uint8Array;
  originalName: string;
  expected: ExtractionOutput;
  /** The organisation that uploads it (several distributors at once). Default "org-bench-a". */
  orgId?: string;
}

/** Providers that bill per request. Anything else here is an offline fake. */
export const PAID_PROVIDERS: ReadonlySet<string> = new Set(["gemini", "claude", "google-cloud-vision"]);
const TERMINAL: ReadonlySet<BatchStatus> = new Set(["in_review", "extraction_failed", "cancelled", "populated"]);
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Counts every request a reader receives, per document (by content hash): a document read twice is a duplicate. */
export function countingExtractor(inner: Extractor): Extractor & { readsOf(bytes: Uint8Array): number } {
  const reads = new Map<string, number>();
  return {
    provider: inner.provider,
    model: inner.model,
    demo: inner.demo,
    gatesRequests: inner.gatesRequests,
    readsOf: (bytes) => reads.get(sha256(bytes)) ?? 0,
    extract: (input: ExtractorInput) => {
      const k = sha256(input.bytes);
      reads.set(k, (reads.get(k) ?? 0) + 1);
      return inner.extract(input);
    },
  } as Extractor & { readsOf(bytes: Uint8Array): number };
}

export type Fault = "provider_unavailable" | "rate_limited" | "provider_timeout" | "malformed_output";
/**
 * The offline reader: each document's answer key, found by content hash. `faults[docId]` lists failures to raise on
 * that document's first requests, in order (then it answers). Unknown files are refused.
 */
export function keyedExtractor(docs: readonly HarnessDoc[], faults: Record<string, Fault[]> = {}, make: (category: Fault) => Error): Extractor {
  const byHash = new Map(docs.map((d) => [sha256(d.bytes), d]));
  const served = new Map<string, number>();
  return {
    provider: "bench-keyed",
    model: null,
    demo: false,
    extract: async ({ bytes }) => {
      const d = byHash.get(sha256(bytes));
      if (!d) throw make("malformed_output");
      const n = served.get(d.id) ?? 0;
      served.set(d.id, n + 1);
      const fault = faults[d.id]?.[n];
      if (fault) throw make(fault);
      return structuredClone(d.expected);
    },
  };
}

export interface HarnessDocResult {
  id: string;
  status: BatchStatus | "not_ended";
  report?: FieldReport;
  error?: string;
  /** Requests the primary reader received for this document. */
  reads: number;
  /** `document_understood` audit events: exactly 1 for a saved reading, 0 otherwise. */
  saves: number;
  /** Saved review rows whose retailer is not the one the answer key puts them under (by retailer name). */
  savedUnderWrongRetailer: number;
}

export interface HarnessBenchmark {
  documents: number;
  ended: number;
  /** Documents still not finished after the tick limit: a stuck job is a harness failure. */
  stuck: string[];
  inReview: number;
  failed: number;
  /** Field accuracy, association and failure rate of what was SAVED (reuses the reader benchmark, D-119). */
  accuracy: Benchmark;
  duplicates: { extraSaves: number; documentsSavedTwice: string[]; extraReadsBeyondFaults: number };
  /** The harness's own measurements of this run (D-133): times, retries, provider failures, estimated cost. */
  metrics: Pick<JobMetrics, "jobs" | "steps" | "queueWait" | "jobTime" | "reads" | "providers" | "cost" | "alerts">;
  ticks: number;
  results: HarnessDocResult[];
}

export interface HarnessRunOptions {
  service: BatchService;
  docs: readonly HarnessDoc[];
  /** Counts the primary reader's requests (wrap the reader with countingExtractor). */
  reads: (bytes: Uint8Array) => number;
  /** Requests each document is expected to need (1 + its injected faults); more than that is a duplicate read. */
  expectedReads?: (doc: HarnessDoc) => number;
  /** Called after every scheduler tick: an offline run moves its clock on here (backoffs, minute windows). */
  afterTick?: () => void | Promise<void>;
  maxTicks?: number;
  /** Must be true when the service's reader is a paid provider. */
  paid?: boolean;
  /** Start every reading from a browser request too, at the same moment (as many people would). Default true. */
  inlineFinish?: boolean;
  pricedModel?: string | null;
  /** How far back the metrics look, on the service's clock. Default 24 h (an offline run's clock moves on fast). */
  metricsWindowMs?: number;
}

export async function runHarnessBenchmark(o: HarnessRunOptions): Promise<HarnessBenchmark> {
  const maxTicks = o.maxTicks ?? 200;
  // A real provider costs money: refused unless the caller (the script, after --allow-paid and a cost ceiling) says so.
  const provider = o.service.forActor({ userId: "bench", orgId: "org-bench-a" }).extractionInfo().provider;
  if (PAID_PROVIDERS.has(provider) && o.paid !== true) throw new Error(`The harness benchmark refuses to send documents to "${provider}" (a paid provider) without paid: true.`);
  const actor = (d: HarnessDoc) => o.service.forActor({ userId: `bench-${d.orgId ?? "org-bench-a"}`, orgId: d.orgId ?? "org-bench-a" });
  // Upload everything at once, then start every reading at once: the queue and the reading limits decide the order.
  const batches = await Promise.all(o.docs.map(async (d) => ({ d, batch: await actor(d).upload({ bytes: d.bytes, originalName: d.originalName }) })));
  const readings = await Promise.all(batches.map(async ({ d, batch }) => ({ d, id: batch.id, reading: await actor(d).startReading(batch.id, { allowPaid: true } /* the person's per-document confirmation; the run itself is guarded above */) })));
  const inline = o.inlineFinish === false ? [] : readings.map((r) => r.reading.finish().catch(() => undefined));

  const status = async (d: HarnessDoc, id: string) => (await actor(d).view(id)).batch.status;
  let ticks = 0;
  const open = async () => (await Promise.all(readings.map(async (r) => ((TERMINAL.has(await status(r.d, r.id))) ? null : r)))).filter((r) => r !== null);
  await Promise.all(inline);
  while ((await open()).length > 0 && ticks < maxTicks) {
    await o.service.dispatchJobs("scheduler");
    ticks++;
    await o.afterTick?.();
  }

  const results: HarnessDocResult[] = [];
  for (const { d, id } of readings) {
    const s = actor(d);
    const view = await s.view(id);
    const record = await s.extraction(id);
    const saves = ((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood").length;
    const st = TERMINAL.has(view.batch.status) ? view.batch.status : "not_ended";
    const r: HarnessDocResult = { id: d.id, status: st, reads: o.reads(d.bytes), saves, savedUnderWrongRetailer: 0 };
    if (record && st === "in_review") {
      r.report = fieldLevelReport(record.output, d.expected);
      r.savedUnderWrongRetailer = wrongRetailerRows(view.batch.review, d.expected);
    } else {
      r.error = view.batch.status === "extraction_failed" ? "reading failed" : st === "not_ended" ? "not finished" : st;
    }
    results.push(r);
  }

  const expectedReads = o.expectedReads ?? (() => 1);
  const metrics = await o.service.jobMetrics(o.metricsWindowMs ?? 24 * 3_600_000);
  const accuracy = computeBenchmark(results.map((r) => ({ id: r.id, report: r.report, error: r.error })), o.pricedModel ?? null);
  return {
    documents: o.docs.length,
    ended: results.filter((r) => r.status !== "not_ended").length,
    stuck: results.filter((r) => r.status === "not_ended").map((r) => r.id),
    inReview: results.filter((r) => r.status === "in_review").length,
    failed: results.filter((r) => r.status === "extraction_failed").length,
    accuracy,
    duplicates: {
      extraSaves: results.reduce((n, r) => n + Math.max(0, r.saves - 1), 0),
      documentsSavedTwice: results.filter((r) => r.saves > 1).map((r) => r.id),
      extraReadsBeyondFaults: results.reduce((n, r) => n + Math.max(0, r.reads - expectedReads(o.docs.find((d) => d.id === r.id)!)), 0),
    },
    metrics: { jobs: metrics.jobs, steps: metrics.steps, queueWait: metrics.queueWait, jobTime: metrics.jobTime, reads: metrics.reads, providers: metrics.providers, cost: metrics.cost, alerts: metrics.alerts },
    ticks,
    results,
  };
}

/** Saved rows whose group's retailer name differs from the key's retailer for that product line (matched in order). */
function wrongRetailerRows(review: { groups: { id: string; retailerName: { value: string | null } }[]; rows: { groupId: string | null; productName: { value: string | null } }[] } | null | undefined, expected: ExtractionOutput): number {
  if (!review) return 0;
  const want = new Map<string, string[]>(); // product → retailer names, in order
  for (const g of expected.retailer_groups) for (const row of g.rows) {
    const k = String(row.product_name.value ?? "");
    want.set(k, [...(want.get(k) ?? []), String(g.retailer_name.value ?? "")]);
  }
  const groupName = new Map(review.groups.map((g) => [g.id, g.retailerName.value ?? ""]));
  let wrong = 0;
  for (const row of review.rows) {
    if (row.groupId === null) continue; // unassigned: blocked for review, not wrong
    const list = want.get(String(row.productName.value ?? ""));
    const got = groupName.get(row.groupId) ?? "";
    const i = list?.indexOf(got) ?? -1;
    if (i < 0) wrong++;
    else list!.splice(i, 1);
  }
  return wrong;
}

export function renderHarnessBenchmark(b: HarnessBenchmark, kind: "offline" | "real"): string {
  const pct = (r: { value: number | null; numerator: number; denominator: number }) => (r.value === null ? "n/a" : `${(r.value * 100).toFixed(1)}% (${r.numerator}/${r.denominator})`);
  const ms = (v: number | null) => (v === null ? "n/a" : `${(v / 1000).toFixed(1)} s`);
  const lines = [
    `## Harness benchmark (${kind === "offline" ? "OFFLINE: keyed fake reader — measures the harness, not a provider" : "REAL provider"})`,
    "",
    `- Documents: ${b.documents} · ended ${b.ended} · in review ${b.inReview} · failed ${b.failed} · stuck ${b.stuck.length}${b.stuck.length ? ` (${b.stuck.join(", ")})` : ""} · scheduler ticks ${b.ticks}`,
    `- Saved accuracy: retailer ${pct(b.accuracy.retailerAccuracy)} · product ${pct(b.accuracy.productAccuracy)} · quantity ${pct(b.accuracy.quantityAccuracy)} · unit ${pct(b.accuracy.unitAccuracy)}`,
    `- Lines under their own retailer: ${pct(b.accuracy.associationAccuracy)} · saved under a wrong retailer: ${b.results.reduce((n, r) => n + r.savedUnderWrongRetailer, 0)}`,
    `- Duplicates: extra saves ${b.duplicates.extraSaves} · extra reads beyond injected faults ${b.duplicates.extraReadsBeyondFaults}`,
    `- Job time p50 ${ms(b.metrics.jobTime.p50Ms)} · p95 ${ms(b.metrics.jobTime.p95Ms)} · queue wait p95 ${ms(b.metrics.queueWait.p95Ms)}`,
    `- Reads ${b.metrics.reads.total} · failed ${b.metrics.reads.failed} ${JSON.stringify(b.metrics.reads.byCategory)}`,
    `- Estimated cost: $${b.metrics.cost.usdTotal.toFixed(4)} (${b.metrics.cost.documentsPriced} priced, ${b.metrics.cost.documentsUnpriced} unpriced; list price)`,
    `- Alerts: ${b.metrics.alerts.length ? b.metrics.alerts.join("; ") : "none"}`,
  ];
  return lines.join("\n");
}
