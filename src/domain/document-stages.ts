import type { FailureReason, ProgressEvent } from "./progress-events";

/**
 * The document's journey in stages (D-159, 2026-11-28): what the person sees while a document is uploaded and processed,
 * in place of the design's percentages. Built ONLY from the real upload state in this browser (stages 1–2) and the
 * backend's progress events (D-124, from the stored job steps) — never from time. Pure.
 *
 * Rules (user, 2026-11-28):
 *   * A stage is done only once its operation has succeeded; a running stage is "active"; a failed one is "failed" and
 *     nothing after it moves.
 *   * The order is the backend's: validation runs inside the save step, after consolidation (D-116: `validateReview`
 *     in the one save transaction), so "Validating information" follows "Consolidating results" and is active and done
 *     together with "Saving results". Where the backend has no separate step for a stage (Gemini's combined save, or a
 *     reading without a job), the stage says so instead of inventing one.
 */
export type StageId = "preparing" | "uploading" | "received" | "reading" | "identifying" | "consolidating" | "validating" | "saving" | "complete";
export type StageState = "waiting" | "active" | "done" | "failed" | "skipped" | "cancelled";
export interface Stage {
  id: StageId;
  label: string;
  state: StageState;
  /** What the backend (or the upload) says about it; null when there is nothing to add. */
  detail: string | null;
  /** The event (or "upload") the state comes from; null while waiting. */
  source: string | null;
}

export const STAGE_ORDER: readonly StageId[] = ["preparing", "uploading", "received", "reading", "identifying", "consolidating", "validating", "saving", "complete"];
export const STAGE_LABEL: Record<StageId, string> = {
  preparing: "Preparing document",
  uploading: "Uploading document",
  received: "Document received",
  reading: "Reading document",
  identifying: "Identifying retailer and products",
  consolidating: "Consolidating results",
  validating: "Validating information",
  saving: "Saving results",
  complete: "Processing complete",
};

/** This browser's side of the upload: only what really happened here. */
export type UploadSide =
  | { phase: "preparing" }
  | { phase: "uploading"; fraction: number | null }
  | { phase: "received" }
  | { phase: "failed"; at: "preparing" | "uploading"; message: string };

const WHY: Record<FailureReason, string> = {
  busy: "the reading service is busy",
  quota: "the reading service is out of quota for today",
  not_readable: "the file could not be read",
  not_a_sales_document: "this does not look like a sales document",
  limits: "today's reading limit is reached",
  interrupted: "the step was interrupted",
  other: "the step stopped",
};

export function documentStages({ upload = null, events = [] }: { upload?: UploadSide | null; events?: readonly ProgressEvent[] }): Stage[] {
  const of = <K extends ProgressEvent["kind"]>(k: K) => events.filter((e) => e.kind === k) as Extract<ProgressEvent, { kind: K }>[];
  const first = <K extends ProgressEvent["kind"]>(k: K) => of(k)[0];
  const last = <K extends ProgressEvent["kind"]>(k: K) => of(k).at(-1);
  const s: Record<StageId, Stage> = Object.fromEntries(STAGE_ORDER.map((id) => [id, { id, label: STAGE_LABEL[id], state: "waiting", detail: null, source: null }])) as Record<StageId, Stage>;
  const set = (id: StageId, state: StageState, source: string | null, detail: string | null = null) => Object.assign(s[id], { state, source, detail });

  // 1–3: the upload. "Received" is the server's own word (its answer here, or its stored `received` event).
  const received = first("received");
  if (received || upload?.phase === "received") {
    set("preparing", "done", "upload");
    set("uploading", "done", "upload");
    set("received", "done", received?.id ?? "upload");
  } else if (upload?.phase === "preparing") set("preparing", "active", "upload");
  else if (upload?.phase === "uploading") {
    set("preparing", "done", "upload");
    set("uploading", "active", "upload", upload.fraction === null ? null : `${Math.round(Math.min(1, Math.max(0, upload.fraction)) * 100)}% sent`);
  } else if (upload?.phase === "failed") {
    if (upload.at === "uploading") set("preparing", "done", "upload");
    set(upload.at, "failed", "upload", upload.message);
    return STAGE_ORDER.map((id) => s[id]);
  }

  const saving = last("saving");
  const saved = last("saved");

  // 4: reading (Gemini, or the configured fallback reader).
  const read = last("document_read");
  const readingSeen = of("reading_started").at(-1) ?? last("fallback_started") ?? last("reading_waiting") ?? last("reading_queued");
  if (read) set("reading", "done", read.id, read.reader === "fallback" ? "Read by the fallback reader" : null);
  else if (saved) set("reading", "done", saved.id, "Recorded only as part of the save");
  else if (readingSeen) {
    const waiting = last("reading_waiting");
    const fb = last("fallback_started");
    const latest = readingSeen.kind === "reading_started" && waiting && waiting.at > readingSeen.at ? waiting : readingSeen;
    const detail =
      latest.kind === "reading_waiting"
        ? `Waiting to try again: ${WHY[latest.reason]}`
        : latest.kind === "reading_queued"
          ? "Waiting for a free reader"
          : fb || (latest.kind === "reading_started" && latest.reader === "fallback")
            ? "Main reader unavailable — reading another way"
            : latest.kind === "reading_started" && latest.retry
              ? "Trying the reader again"
              : null;
    set("reading", "active", latest.id, detail);
  }

  // 5: the retailer and product agents, side by side (one pair per retailer section).
  const checks = first("checks_started");
  const consolidating = first("consolidation_started");
  const consolidated = last("consolidated");
  if (checks) {
    const retailers = of("retailer_checked").length;
    const products = of("products_checked").length;
    const left = [...of("retailer_checked"), ...of("products_checked")].filter((e) => e.outcome === "skipped").length;
    const detail = `${retailers} retailer and ${products} product check${retailers + products === 1 ? "" : "s"} finished, side by side across ${checks.sections} section${checks.sections === 1 ? "" : "s"}${left ? ` (${left} left out)` : ""}`;
    // The consolidation step only starts once every check step has finished (its dependencies).
    const doneBy = consolidating ?? consolidated ?? saving ?? saved;
    set("identifying", doneBy ? "done" : "active", (doneBy ?? checks).id, detail);
  } else if (saving?.combined) {
    // Gemini's path: placing the sections and matching the products happen inside the one save.
    set("identifying", saved ? "done" : "active", (saved ?? saving).id, "Done inside the save step, in one transaction");
  } else if (saved) set("identifying", "skipped", saved.id, "Not recorded for this reading");

  // 6: consolidation of the agents' results.
  if (consolidated) set("consolidating", "done", consolidated.id, consolidated.notes ? `${consolidated.notes} note${consolidated.notes === 1 ? "" : "s"} for your review` : null);
  else if (consolidating) set("consolidating", saving || saved ? "done" : "active", (saving ?? saved ?? consolidating).id);
  else if (saving || saved) set("consolidating", "skipped", (saving ?? saved)!.id, "Not a separate step for this reading");

  // 7–8: validation and saving, one transaction (the save step).
  if (saved) {
    set("validating", "done", saved.id, saved.needsAttention ? `${saved.needsAttention} detail${saved.needsAttention === 1 ? " needs" : "s need"} your review` : "Every required detail found");
    set("saving", "done", saved.id, `${saved.lines} line${saved.lines === 1 ? "" : "s"} under ${saved.retailers} retailer${saved.retailers === 1 ? "" : "s"}`);
    set("complete", "done", saved.id, "Ready for your review");
  } else if (saving) {
    set("validating", "active", saving.id, "Checked inside the save, in the same transaction");
    set("saving", "active", saving.id);
  }

  // A step tried again: said on the stage it belongs to, while that stage runs.
  const retry = last("step_retrying");
  if (retry) {
    const at: StageId = retry.what === "reading" ? "reading" : retry.what === "checks" ? (s.identifying.state === "active" ? "identifying" : "consolidating") : "saving";
    if (s[at].state === "active") s[at].detail = `Trying again (attempt ${retry.attempt})`;
  }

  // The end the backend recorded: the running stage (or the next one due) stops there; nothing after it moves.
  const failed = last("failed");
  const cancelled = last("cancelled");
  const stop = failed ?? cancelled;
  if (stop && !saved) {
    const at = STAGE_ORDER.find((id) => s[id].state === "active") ?? STAGE_ORDER.find((id) => s[id].state === "waiting");
    if (at) {
      for (const id of STAGE_ORDER.slice(STAGE_ORDER.indexOf(at) + 1)) if (s[id].state === "active") Object.assign(s[id], { state: "waiting", detail: null, source: null });
      set(at, failed ? "failed" : "cancelled", stop.id, failed ? `Stopped: ${WHY[failed.reason]}${failed.canRetry ? " — you can retry" : ""}` : "Cancelled");
    }
  }
  return STAGE_ORDER.map((id) => s[id]);
}

/** The stage to name on the bar: the one stopped, else the one running, else the last one done. */
export function currentStage(stages: readonly Stage[]): Stage {
  return (
    stages.find((x) => x.state === "failed" || x.state === "cancelled") ??
    stages.find((x) => x.state === "active") ??
    [...stages].reverse().find((x) => x.state === "done") ??
    stages[0]
  );
}

/** How many stages are behind the document (done, or passed without a step of their own). */
export function passedStages(stages: readonly Stage[]): number {
  let n = 0;
  for (const x of stages) {
    if (x.state === "done" || x.state === "skipped") n++;
    else break;
  }
  return n;
}
