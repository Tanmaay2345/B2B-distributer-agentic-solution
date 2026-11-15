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

  // The reader: Gemini, or Cloud Vision when Gemini failed in a way that allows the fallback (D-137).
  let reader: AgentRow;
  if (read) {
    const via = read.reader === "fallback" ? "Cloud Vision (fallback)" : "Gemini";
    reader = { agent: "reader", label: "Document reader", state: "done", detail: `${via}: read ${read.sections ?? "?"} retailer section${read.sections === 1 ? "" : "s"}, ${read.lines ?? "?"} line${read.lines === 1 ? "" : "s"}${fallback ? ` — Gemini ${WHY[fallback.reason]}` : ""}` };
  } else if (failed) {
    reader = { agent: "reader", label: "Document reader", state: "failed", detail: `Stopped: ${WHY[failed.reason]}${failed.canRetry ? " — you can retry" : ""}` };
  } else if (fallback) {
    reader = { agent: "reader", label: "Document reader", state: "working", detail: `Gemini ${WHY[fallback.reason]} — reading with Cloud Vision` };
  } else if (has("reading_waiting")) {
    const w = of("reading_waiting").at(-1)!;
    reader = { agent: "reader", label: "Document reader", state: "working", detail: `Gemini ${WHY[w.reason]} — trying again shortly` };
  } else if (started.length) {
    reader = { agent: "reader", label: "Document reader", state: "working", detail: "Gemini is reading the document" };
  } else {
    reader = { agent: "reader", label: "Document reader", state: "waiting", detail: has("reading_queued") ? "Waiting for a free reader" : "Received" };
  }

  // Retailer identification: the names checked by the retailer agent, else the names as read.
  const checked = of("retailer_checked");
  const retailerNames = checked.length ? checked.map((c) => `${c.name ?? "name unclear"} (${CHECKED[c.outcome]})`) : read?.found?.retailers ?? [];
  const retailer: AgentRow = {
    agent: "retailer",
    label: "Retailer identification",
    state: checked.length || (read && saved) ? "done" : read ? (failed ? "failed" : "working") : "waiting",
    detail: retailerNames.length ? list(retailerNames) : null,
  };

  // Product recognition: the products as read (with quantity and unit), then the product agent's checks.
  const productsChecked = of("products_checked");
  const lines = productsChecked.reduce((n, p) => n + p.lines, 0);
  const matched = productsChecked.reduce((n, p) => n + p.matched, 0);
  const lookAlike = productsChecked.reduce((n, p) => n + p.lookAlike, 0);
  const products = read?.found?.products ?? [];
  const productDetail = [products.length ? list(products) + ((read?.lines ?? 0) > products.length ? ` and ${(read!.lines ?? 0) - products.length} more` : "") : null, productsChecked.length ? `${lines} checked against your product list: ${matched} on record${lookAlike ? `, ${lookAlike} look-alike` : ""}` : null].filter(Boolean).join(" — ");
  const productsRow: AgentRow = { agent: "products", label: "Product recognition", state: productsChecked.length || (read && saved) ? "done" : read ? (failed ? "failed" : "working") : "waiting", detail: productDetail || null };

  // Combining the agents' findings (fallback path, D-123) and validation; then the save.
  const consolidated = of("consolidated")[0];
  const combine: AgentRow = {
    agent: "combine",
    label: "Validation",
    state: consolidated || saved ? "done" : has("consolidation_started") || has("checks_started") || (read && has("saving")) ? "working" : failed && read ? "failed" : "waiting",
    detail: saved ? (saved.needsAttention ? `${saved.needsAttention} detail${saved.needsAttention === 1 ? " needs" : "s need"} your review` : "Every required detail found") : null,
  };
  const save: AgentRow = {
    agent: "save",
    label: "Saving for your review",
    state: saved ? "done" : has("saving") ? "working" : failed && read ? "failed" : "waiting",
    detail: saved ? `Saved ${saved.retailers} retailer${saved.retailers === 1 ? "" : "s"}, ${saved.lines} line${saved.lines === 1 ? "" : "s"} — nothing is approved until you approve it` : has("step_retrying") && !ended ? "Trying the save again" : null,
  };
  return [reader, retailer, productsRow, combine, save];
}
