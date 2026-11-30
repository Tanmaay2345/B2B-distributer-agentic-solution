import type { CheckOutcome, FailureReason, ProgressEvent } from "./progress-events";

/**
 * The agents at work on one document, for the Retailer page (2026-11-15: "which agents or tasks are executing", "Gemini
 * or Cloud Vision fallback", "retailer and products as they are extracted and validated"). Built ONLY from the
 * backend's progress events (D-124): nothing is inferred from time, nothing is invented. Pure.
 */
export type AgentState = "waiting" | "working" | "done" | "failed";
export interface AgentRow {
  agent: "reader" | "retailer" | "products" | "combine" | "save";
  label: string;
  state: AgentState;
  detail: string | null;
}

const WHY: Record<FailureReason, string> = {
  busy: "busy",
  quota: "out of quota for today",
  not_readable: "could not read the file",
  not_a_sales_document: "does not see a sales slip",
  limits: "today's reading limit reached",
  interrupted: "interrupted",
  other: "stopped",
};
const CHECKED: Record<CheckOutcome, string> = { known: "on record", look_alike: "looks like one on record — you'll be asked", new: "new retailer", unclear: "name unclear — you'll be asked", skipped: "not checked" };
/** The primary reader's name as the user should see it (D-163): which reader really ran, never assumed. */
const READERS: Record<string, string> = { gemini: "Gemini", "pdf-text": "PDF text reader (fixed rules, no AI)", fixture: "Demo sample (not read from the file)", synthetic: "Synthetic test reader" };
const readerName = (provider: string | undefined) => (provider ? (READERS[provider] ?? provider) : "Gemini");
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function agentActivity(events: readonly ProgressEvent[]): AgentRow[] {
  const of = <K extends ProgressEvent["kind"]>(k: K) => events.filter((e) => e.kind === k) as Extract<ProgressEvent, { kind: K }>[];
  const has = (k: ProgressEvent["kind"]) => events.some((e) => e.kind === k);
  const failed = of("failed")[0];
  const saved = of("saved")[0];
  const read = of("document_read").at(-1);
  const fallback = of("fallback_started")[0];
  const started = of("reading_started");
  const ended = Boolean(saved || failed || has("cancelled"));
  // 2026-11-23: an agent is listed only once the backend has an event of its own (started, retrying or done); one that
  // has none is not shown at all, and nothing is marked done because something else (the read, the save) finished.
  const rows: AgentRow[] = [];
  // An agent that started but has no result: stopped if the reading ended without it, else still at work.
  const unfinished = (): AgentState => (ended ? "failed" : "working");

  // The reader: Gemini, or Cloud Vision when Gemini failed in a way that allows the fallback (D-137).
  if (read) {
    const via = read.reader === "fallback" ? "Cloud Vision (fallback)" : readerName(read.provider);
    const counts = read.sections === null || read.lines === null ? "read the document" : `read ${read.sections} retailer section${read.sections === 1 ? "" : "s"}, ${read.lines} line${read.lines === 1 ? "" : "s"}`;
    rows.push({ agent: "reader", label: "Document reader", state: "done", detail: `${via}: ${counts}${fallback ? ` — Gemini ${WHY[fallback.reason]}` : ""}` });
  } else if (fallback) {
    rows.push({ agent: "reader", label: "Document reader", state: failed ? "failed" : "working", detail: failed ? `Stopped: ${WHY[failed.reason]}${failed.canRetry ? " — you can retry" : ""}` : `Gemini ${WHY[fallback.reason]} — reading with Cloud Vision` });
  } else if (has("reading_waiting")) {
    const w = of("reading_waiting").at(-1)!;
    rows.push({ agent: "reader", label: "Document reader", state: failed ? "failed" : "working", detail: failed ? `Stopped: ${WHY[failed.reason]}${failed.canRetry ? " — you can retry" : ""}` : `Gemini ${WHY[w.reason]} — trying again shortly` });
  } else if (started.length) {
    rows.push({ agent: "reader", label: "Document reader", state: failed ? "failed" : "working", detail: failed ? `Stopped: ${WHY[failed.reason]}${failed.canRetry ? " — you can retry" : ""}` : `${readerName(started.at(-1)?.provider)} is reading the document` });
  } else if (has("reading_queued")) {
    rows.push({ agent: "reader", label: "Document reader", state: failed ? "failed" : "waiting", detail: failed ? `Stopped: ${WHY[failed.reason]}` : "Waiting for a free reader" });
  }

  // The per-retailer agents (identify_retailer, recognise_products): only when the job ran them (checks_started).
  const checksStarted = has("checks_started");
  const checked = of("retailer_checked");
  if (checksStarted || checked.length) {
    rows.push({ agent: "retailer", label: "Retailer identification", state: checked.length ? "done" : unfinished(), detail: checked.length ? list(checked.map((c) => `${c.name ?? "name unclear"} (${CHECKED[c.outcome]})`)) : list(read?.found?.retailers ?? []) || null });
  }
  const productsChecked = of("products_checked");
  if (checksStarted || productsChecked.length) {
    const lines = productsChecked.reduce((n, p) => n + p.lines, 0);
    const matched = productsChecked.reduce((n, p) => n + p.matched, 0);
    const lookAlike = productsChecked.reduce((n, p) => n + p.lookAlike, 0);
    const products = read?.found?.products ?? [];
    const named = products.length ? list(products) + ((read?.lines ?? 0) > products.length ? ` and ${(read!.lines ?? 0) - products.length} more` : "") : null;
    const detail = productsChecked.length ? [named, `${lines} checked against your product list: ${matched} on record${lookAlike ? `, ${lookAlike} look-alike` : ""}`].filter(Boolean).join(" — ") : named;
    rows.push({ agent: "products", label: "Product recognition", state: productsChecked.length ? "done" : unfinished(), detail: detail || null });
  }

  // Combining the agents' findings (consolidate step): only when that step ran.
  const consolidated = of("consolidated")[0];
  if (consolidated || has("consolidation_started")) {
    rows.push({ agent: "combine", label: "Validation", state: consolidated ? "done" : unfinished(), detail: consolidated && saved ? (saved.needsAttention ? `${saved.needsAttention} detail${saved.needsAttention === 1 ? " needs" : "s need"} your review` : "Every required detail found") : null });
  }

  // The save: its own step's event (saving), and the stored status for its end.
  if (saved || has("saving")) {
    rows.push({
      agent: "save",
      label: "Saving for your review",
      state: saved ? "done" : unfinished(),
      detail: saved ? `Saved ${saved.retailers} retailer${saved.retailers === 1 ? "" : "s"}, ${saved.lines} line${saved.lines === 1 ? "" : "s"} — nothing is approved until you approve it` : has("step_retrying") && !ended ? "Trying the save again" : null,
    });
  }
  return rows;
}
