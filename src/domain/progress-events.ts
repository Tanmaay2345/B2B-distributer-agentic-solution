import type { DocumentJob, JobStep } from "./jobs";
import type { Batch, Issue } from "./types";

/**
 * Progress events (D-124, voice agent V1): what is happening to a document, as an ordered list built ONLY from what the
 * database holds — the document's state and its reading job's steps (D-117 … D-123). The same list drives the visual
 * processing timeline and, from V2, the spoken narration. Pure: no I/O.
 *
 * Rules:
 *   * Nothing is reported that is not stored. A step that has not started has no event; a document is "saved" only once
 *     its stored status says the reading's save was committed (`in_review` or later). Saving drafts is never approval:
 *     there is no approval event here at all.
 *   * Every event has a stable id made of the reading's claim and the job step (and attempt) it comes from, never of
 *     the time it was looked at, so the same fact always has the same id and a listener can announce each id once.
 *     A list never holds an id twice; a new reading of the same document (a retry) has new ids.
 *   * Where placing the sections, checking the products and saving happen in one atomic save (D-109: Gemini's path by
 *     default), one `saving` event with `combined: true` says so; separate check events exist only where the job has
 *     the real per-section steps (the fallback path, D-123; every path with JOB_SECTION_CHECKS=all, D-131).
 *   * Without document jobs (DOCUMENT_JOBS off), the events come from the reading's recorded stages alone.
 */

export const PROGRESS_EVENTS_VERSION = 1;

export type ProgressEvent =
  | Base<"received">
  | (Base<"reading_queued"> & { since: string })
  | (Base<"reading_started"> & { reader: Reader; retry: boolean; provider?: string })
  | (Base<"reading_waiting"> & { retryAt: string; reason: FailureReason })
  | (Base<"fallback_started"> & { reason: FailureReason })
  | (Base<"document_read"> & { reader: Reader; sections: number | null; lines: number | null; found?: ReadFound; provider?: string })
  | (Base<"checks_started"> & { sections: number })
  | (Base<"retailer_checked"> & { section: number; name: string | null; outcome: CheckOutcome })
  | (Base<"products_checked"> & { section: number | "unassigned"; lines: number; matched: number; lookAlike: number; outcome: "done" | "skipped" })
  | Base<"consolidation_started">
  | (Base<"consolidated"> & { adopted: number; notes: number })
  | (Base<"saving"> & { combined: boolean })
  | (Base<"step_retrying"> & { what: "reading" | "checks" | "saving"; attempt: number })
  | (Base<"saved"> & { retailers: number; lines: number; needsAttention: number; draftsSaved: number | null; reader: Reader })
  | (Base<"failed"> & { reason: FailureReason; canRetry: boolean })
  | Base<"cancelled">;

export type ProgressEventKind = ProgressEvent["kind"];

/**
 * What the reading found, by name, so the voice agent can say it as soon as the read is done (Release Step 4,
 * 2026-11-15: "I found Sharma General Store … Parle-G, Tata Salt and Maggi"): the first retailer names and product
 * names as read (with the quantity and unit when both were read), before any check. The organisation's own document, shown only to its own users; never a guess.
 */
export interface ReadFound {
  retailers: string[];
  products: string[];
}
const FOUND_RETAILERS = 3;
const FOUND_PRODUCTS = 5;

function foundIn(groups: { retailer_name?: { value?: string | null }; rows?: unknown[] }[]): ReadFound {
  const named = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 60) : null);
  // "Parle-G Biscuits 10 packet": the name with the quantity and unit as read, when both are there (never a guess).
  const productOf = (r: unknown) => {
    const row = r as { product_name?: { value?: unknown }; quantity?: { status?: string; value?: unknown }; unit?: { status?: string; value?: unknown } } | null;
    const name = named(row?.product_name?.value);
    if (!name) return null;
    const qty = row?.quantity?.status === "present" && (typeof row.quantity.value === "string" || typeof row.quantity.value === "number") ? String(row.quantity.value).trim() : "";
    const unit = row?.unit?.status === "present" && typeof row.unit.value === "string" ? row.unit.value.trim() : "";
    return qty ? `${name} ${qty}${unit ? ` ${unit}` : ""}`.slice(0, 80) : name;
  };
  return {
    retailers: groups.map((g) => named(g.retailer_name?.value)).filter((n): n is string => n !== null).slice(0, FOUND_RETAILERS),
    products: groups.flatMap((g) => (g.rows ?? []).map(productOf)).filter((n): n is string => n !== null).slice(0, FOUND_PRODUCTS),
  };
}
interface Base<K extends string> {
  id: string;
  kind: K;
  /** When it happened, as stored. */
  at: string;
}
/** Who read the document: the primary reader (Gemini) or the fallback path's reader (D-121, D-122). */
export type Reader = "primary" | "fallback";
export type CheckOutcome = "known" | "look_alike" | "new" | "unclear" | "skipped";
/** A failure in plain categories (never a provider message). */
export type FailureReason = "busy" | "quota" | "not_readable" | "not_a_sales_document" | "limits" | "interrupted" | "other";

export interface ProgressInput {
  batch: Batch;
  /** The document's reading job and its steps (with outputs), when document jobs are on. */
  job?: { job: DocumentJob; steps: JobStep[] } | null;
  /** Blocking issues of the saved review. */
  issues?: Issue[];
  /** Drafts the database holds for this document (D-120), when drafts are saved at validation; null otherwise. */
  draftsSaved?: number | null;
}


export function progressEvents(input: ProgressInput): ProgressEvent[] {
  const { batch } = input;
  const extraction = batch.extraction;
  if (batch.status === "uploaded" && !extraction?.progress) return [];
  // Without jobs, the recorded stages are the only source; a completed reading no longer keeps them (D-109), so a
  // document opened after its save shows received, saving and saved only.
  // One reading of the document: its claim (D-115), or, for a reading claimed before D-115, the time it began.
  const reading = extraction?.claimId ?? `since:${extraction?.progress?.since ?? batch.createdAt}`;
  const id = (...parts: (string | number)[]) => [batch.id, reading, ...parts].join(":");
  const events: ProgressEvent[] = [];
  // D-163: the primary reader is named by the provider this reading was claimed with (Gemini, or the offline PDF reader),
  // never assumed to be Gemini.
  const primary = extraction?.fallbackFrom ? extraction.fallbackFrom.provider : extraction?.provider;
  const add = (e: ProgressEvent) => {
    if (events.some((x) => x.id === e.id)) return;
    events.push((e.kind === "reading_started" || e.kind === "document_read") && e.reader === "primary" && primary ? { ...e, provider: primary } : e);
  };
  const job = input.job && input.job.job.batchClaimId === extraction?.claimId ? input.job : null;

  add({ id: id("received"), kind: "received", at: extraction?.progress?.since ?? batch.createdAt });
  if (job) jobEvents(job, id, add);
  else stageEvents(batch, id, add);

  const found = endEvent(batch, input, id, job);
  // An ending is never placed before what led to it, whatever the stored times say (clocks of different servers).
  const latest = events.reduce((m, e) => (e.at > m ? e.at : m), "");
  const end = found && found.at < latest ? { ...found, at: latest } : found;
  if (end) {
    // A save happens only after the reading; without jobs, its stage says it was read.
    if (end.kind === "saved" && !events.some((e) => e.kind === "saving")) add({ id: id("saving"), kind: "saving", at: end.at, combined: !job || !job.steps.some((x) => x.step === "consolidate") });
    add(end);
  }
  // By time; at the same time, in the order the steps happened (steps by position, each step's facts in order).
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i)
    .map(({ e }) => e);
}

/** The events whose ids have not been seen yet, in order: what a listener has not announced. */
export function unseenEvents(events: readonly ProgressEvent[], seen: ReadonlySet<string>): ProgressEvent[] {
  return events.filter((e) => !seen.has(e.id));
}

function stageEvents(batch: Batch, id: (...p: (string | number)[]) => string, add: (e: ProgressEvent) => void) {
  const p = batch.extraction?.progress;
  if (!p) return;
  if (p.stage === "reading" || p.stage === "read") add({ id: id("read", "started"), kind: "reading_started", at: p.stage === "reading" ? p.at : p.since, reader: "primary", retry: false });
  if (p.stage === "read") {
    add({ id: id("read", "done"), kind: "document_read", at: p.at, reader: batch.extraction?.fallbackFrom ? "fallback" : "primary", sections: null, lines: null });
    if (batch.status === "extracting") add({ id: id("saving"), kind: "saving", at: p.at, combined: true });
  }
}

interface ReadOutcomeLike {
  result?: { output?: { retailer_groups?: { retailer_name?: { raw?: string | null; value?: string | null }; rows?: unknown[] }[]; unassigned_rows?: unknown[] } } | null;
  failure?: { category?: string } | null;
  providerCalled?: boolean;
  consolidation?: { adopted?: number; notes?: number };
}

function jobEvents(job: { job: DocumentJob; steps: JobStep[] }, id: (...p: (string | number)[]) => string, add: (e: ProgressEvent) => void) {
  const steps = [...job.steps].sort((a, b) => a.seq - b.seq);
  // D-128: a wait for a reading slot is not a start and not a retry; only real attempts count.
  const real = (s: JobStep) => s.history.filter((h) => h.outcome !== "deferred");
  const started = (s: JobStep) => real(s)[0]?.startedAt ?? (s.history.length ? null : s.startedAt);
  const retries = (s: JobStep, what: "reading" | "checks" | "saving") => {
    for (const h of real(s).slice(1)) add({ id: id(s.id, "attempt", h.attempt), kind: "step_retrying", at: h.startedAt, what, attempt: h.attempt });
  };
  const agents = steps.filter((s) => s.step === "identify_retailer" || s.step === "recognise_products");
  for (const s of steps) {
    const at = started(s);
    if (s.step === "read_document" || s.step === "fallback_read") {
      const reader: Reader = s.step === "fallback_read" ? "fallback" : "primary";
      if (s.step === "fallback_read") {
        // The switch is written with the end of the read before it (D-121).
        const created = steps.find((x) => x.step === "read_document" && x.seq === s.seq - 1 && x.finishedAt)?.finishedAt ?? at;
        if (created) add({ id: id(s.id, "switch"), kind: "fallback_started", at: created, reason: reasonOf((s.input.fallbackFrom as { category?: string } | undefined)?.category) });
      }
      if (s.stepKey === "delayed") {
        const before = steps.find((x) => x.step === "read_document" && x.stepKey === "" && x.finishedAt);
        const why = (before?.output as ReadOutcomeLike | null)?.failure?.category;
        add({ id: id(s.id, "waiting"), kind: "reading_waiting", at: before?.finishedAt ?? s.nextRunAt, retryAt: s.nextRunAt, reason: reasonOf(why) });
      }
      if (s.input.queued === true || s.history.some((h) => h.outcome === "deferred")) add({ id: id(s.id, "queued"), kind: "reading_queued", at: job.job.createdAt, since: job.job.createdAt });
      const out = s.status === "succeeded" ? (s.output as ReadOutcomeLike | null) : null;
      // A read the limits refused never reached the reader: it is not reported as started (D-128).
      const refused = out?.failure?.category === "limit_refused" && out.providerCalled !== true;
      if (at && !refused) add({ id: id(s.id, "started"), kind: "reading_started", at, reader, retry: s.stepKey === "delayed" });
      retries(s, "reading");
      const groups = out?.result?.output?.retailer_groups;
      if (out?.result && s.finishedAt) {
        const lines = (groups ?? []).reduce((n, g) => n + (g.rows?.length ?? 0), 0) + (out.result.output?.unassigned_rows?.length ?? 0);
        add({ id: id(s.id, "done"), kind: "document_read", at: s.finishedAt, reader, sections: groups?.length ?? null, lines, found: foundIn(groups ?? []) });
      }
      continue;
    }
    if (s.step === "identify_retailer" || s.step === "recognise_products") {
      if (at && agents[0] === s) add({ id: id(s.jobId, "checks"), kind: "checks_started", at, sections: new Set(agents.map((a) => a.stepKey)).size });
      retries(s, "checks");
      if (s.status !== "succeeded" || !s.finishedAt) continue;
      const finding = (s.output as { finding?: Record<string, unknown> | null } | null)?.finding ?? null;
      const section = s.input.section as number | "unassigned";
      if (s.step === "identify_retailer") {
        const status = finding?.status as string | undefined;
        add({ id: id(s.id, "done"), kind: "retailer_checked", at: s.finishedAt, section: section as number, name: (finding?.read as string | null | undefined) ?? null, outcome: !finding ? "skipped" : status === "exact" ? "known" : status === "look_alike" ? "look_alike" : status === "new" ? "new" : "unclear" });
      } else {
        const rows = (finding?.rows as { status?: string }[] | undefined) ?? [];
        add({ id: id(s.id, "done"), kind: "products_checked", at: s.finishedAt, section, lines: rows.length, matched: rows.filter((r) => r.status === "exact").length, lookAlike: rows.filter((r) => r.status === "look_alike").length, outcome: finding ? "done" : "skipped" });
      }
      continue;
    }
    if (s.step === "consolidate") {
      if (at) add({ id: id(s.id, "started"), kind: "consolidation_started", at });
      retries(s, "checks");
      const c = s.status === "succeeded" ? (s.output as ReadOutcomeLike | null)?.consolidation : undefined;
      if (s.finishedAt && s.status === "succeeded") add({ id: id(s.id, "done"), kind: "consolidated", at: s.finishedAt, adopted: c?.adopted ?? 0, notes: c?.notes ?? 0 });
      continue;
    }
    if (s.step === "save_reading") {
      // Gemini's path: placing, checking and saving are one atomic save; on the fallback path they follow the checks.
      // A save of a failed reading saves no drafts: it is not announced as saving (the failure follows).
      const from = steps.find((x) => x.id === s.input.fromStepId) ?? steps.find((x) => x.step === "read_document" && x.status === "succeeded");
      if (!(from?.output as ReadOutcomeLike | null)?.result) continue;
      // Combined only when no separate section checks ran (D-131: with JOB_SECTION_CHECKS=all, Gemini's path has them).
      if (at) add({ id: id("saving"), kind: "saving", at, combined: !steps.some((x) => x.step === "consolidate") });
      retries(s, "saving");
    }
  }
}

function endEvent(batch: Batch, input: ProgressInput, id: (...p: (string | number)[]) => string, job: { job: DocumentJob; steps: JobStep[] } | null): ProgressEvent | null {
  const at = batch.extraction?.completedAt ?? batch.updatedAt;
  if (batch.status === "in_review" || batch.status === "populated") {
    // Saved: the stored status is only ever set by the reading's committed save (D-115).
    const review = batch.review;
    const rows = review?.rows ?? [];
    return {
      id: id("saved"),
      kind: "saved",
      at,
      retailers: review?.groups.length ?? 0,
      lines: rows.length,
      needsAttention: (input.issues ?? []).filter((i) => i.severity === "blocking").length,
      draftsSaved: input.draftsSaved ?? null,
      reader: batch.extraction?.fallbackFrom || job?.job.path === "fallback" ? "fallback" : "primary",
    };
  }
  if (batch.status === "extraction_failed") {
    const category = job?.job.failureCategory ?? [...(job?.steps ?? [])].reverse().map((s) => (s.output as ReadOutcomeLike | null)?.failure?.category).find(Boolean) ?? null;
    return { id: id("failed"), kind: "failed", at, reason: reasonOf(category), canRetry: true };
  }
  if (batch.status === "cancelled" && batch.extraction) return { id: id("cancelled"), kind: "cancelled", at: batch.updatedAt };
  return null;
}

export function reasonOf(category: string | null | undefined): FailureReason {
  switch (category) {
    case "provider_unavailable":
    case "provider_overloaded_timeout":
    case "provider_timeout":
    case "provider_error":
    case "rate_limited":
    case "network":
      return "busy";
    case "quota_exhausted":
      return "quota";
    case "malformed_output":
    case "incomplete_output":
    case "invalid_request":
    case "unsupported_document":
    case "document_too_large":
      return "not_readable";
    case "not_a_sales_document":
      return "not_a_sales_document";
    case "limit_refused":
    case "limits_unavailable":
      return "limits";
    case "job_step_exhausted":
    case "interrupted":
      return "interrupted";
    default:
      return "other";
  }
}

/** The timeline's act-1 stage from the events (D-109 bar): what the server has really done so far. */
export function timelineStage(events: readonly ProgressEvent[]): "received" | "reading" | "read" | "done" {
  const kinds = new Set(events.map((e) => e.kind));
  if (kinds.has("saved")) return "done";
  if (["document_read", "checks_started", "consolidation_started", "consolidated", "saving"].some((k) => kinds.has(k as ProgressEventKind))) return "read";
  if (kinds.has("reading_started") || kinds.has("reading_waiting") || kinds.has("fallback_started")) return "reading";
  return "received";
}
