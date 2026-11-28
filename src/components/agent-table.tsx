"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { placedRetailers } from "@/domain/integration";
import { timelineStage, type ProgressEvent } from "@/domain/progress-events";
import { currentStage, documentStages, passedStages, STAGE_ORDER, type Stage } from "@/domain/document-stages";
import { StageList } from "./document-stages";
import type { Issue, ReadingStage, ReviewState } from "@/domain/types";
import { agentRowStates, type IntegrationFlow } from "./integration-flow";
import { COL_WIDTHS, ROW_COLUMNS, ReviewEditor } from "./review";

/**
 * The agent at work on the Retailer page, from the Figma motion "Document to agent — Combined smooth motion"
 * (1027:1754) (D-109), whose third act is D-088's "Agent editing table" (924:1740).
 *
 * Act 1, "Processing Document" (frames 02–07), and act 2, "Review Document" (08–11): a green bar over the blurred
 * table. Where the design has 10%, 40% and 80%, the page names the step instead (user, 2026-11-12): the server reports
 * steps, not percentages. Act 1's bar shows only the step the server has recorded; act 2 starts only once the server
 * has saved the lines, and each of its steps states something already true of the saved data. Before anything is read
 * the table's values would be invented, so its rows are placeholder bars. Act 3 is `AgentApplying`.
 */

/** The cell placeholders' widths, so the rows do not read as real, identical values. */
const BARS = [64, 48, 72, 56];
/** The design's 13 rows. */
const ROWS = 13;
/** Reading usually takes under a minute; past that the status says so. The server decides when it has failed. */
const SLOW_MS = 60_000;

/** Act 2's fill in the design's frames, of the bar's 389px (D-109). Act 1's bar follows the stages (D-159). */
const ACT2_FILL = [19 / 389, 206 / 389, 337 / 389, 1];

export function AgentCursor({ style }: { style?: React.CSSProperties }) {
  return (
    <svg className="agent-cursor" style={style} width="42" height="36" viewBox="-3 -3 42 36" aria-hidden="true" focusable="false">
      <polygon points="0,0 36,5 20,30" fill="currentColor" stroke="currentColor" strokeWidth="6" strokeLinejoin="round" />
    </svg>
  );
}

export function AgentTitle({ retailers }: { retailers: string }) {
  return (
    <h1 className="page-title">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/figma/online-shop.png" alt="" width={24} height={24} />
      Retailer / {retailers}
    </h1>
  );
}

/**
 * The design's bar (D-109; Figma 1116:1786 for D-159): 389 × 80, the darker gradient under a lighter fill that grows from
 * the left, the act's name on it, and above it what the server is doing, in words. Only the words are announced; the
 * bar is a picture of them. D-159: `active` is the running stage's share of the bar, where the design's moving fill
 * (25 → 175 px and back, 2 s) runs — only while that stage really runs; it never moves the stage on.
 */
export function ProgressBar({ act, step, fill, tone = "working", active = null }: { act: "Processing Document" | "Review Document"; step: string; fill: number; tone?: "working" | "stopped" | "done"; active?: { from: number; width: number } | null }) {
  const pct = (n: number) => `${Math.round(Math.min(1, Math.max(0, n)) * 1000) / 10}%`;
  return (
    <div className={`agent-progress ${tone}`} data-act={act}>
      <p className="agent-progress-step">{step}</p>
      <div className="agent-progress-bar" aria-hidden="true">
        <span className="agent-progress-fill" style={{ width: pct(fill) }} />
        {tone === "working" && active && (
          <span className="agent-progress-active" data-active-stage style={{ left: pct(active.from), width: pct(active.width) }}>
            <span className="agent-progress-active-fill" />
          </span>
        )}
        <span className="agent-progress-name">{act}</span>
      </div>
    </div>
  );
}

/**
 * D-159: the stages for the Retailer page. The server's progress events when it sends them; otherwise the stage the
 * document's stored record names (`received`, `reading`, `read`), and `done` only for a document the server has saved.
 */
export function readingStages(given: ReadingStage | "done" | undefined, events: readonly ProgressEvent[] | undefined): Stage[] {
  if (events?.length) return documentStages({ upload: { phase: "received" }, events });
  const stages = documentStages({ upload: { phase: "received" } });
  const set = (id: Stage["id"], state: Stage["state"], detail: string | null = null) => Object.assign(stages.find((s) => s.id === id)!, { state, detail, source: "record" });
  if (given === "reading") set("reading", "active");
  if (given === "read" || given === "done") set("reading", "done");
  if (given === "read") {
    set("identifying", "active", "Done inside the save step, in one transaction");
    set("consolidating", "skipped", "Not a separate step for this reading");
    set("validating", "active");
    set("saving", "active");
  }
  if (given === "done") for (const id of STAGE_ORDER.slice(4)) set(id, id === "consolidating" ? "skipped" : "done", id === "consolidating" ? "Not recorded for this reading" : null);
  return stages;
}

/** The bar for a set of stages: the current one named, the passed ones filled, the running one moving. */
function StageBar({ stages, tone }: { stages: readonly Stage[]; tone: "working" | "stopped" | "done" }) {
  const now = currentStage(stages);
  const passed = passedStages(stages);
  const running = stages.some((s) => s.state === "active");
  return (
    <ProgressBar
      act="Processing Document"
      step={now.state === "failed" ? `${now.label} — stopped` : now.state === "cancelled" ? `${now.label} — cancelled` : now.label}
      fill={passed / stages.length}
      tone={tone}
      active={running && tone === "working" ? { from: passed / stages.length, width: 1 - passed / stages.length } : null}
    />
  );
}

/** The blurred table the bar sits on. Nothing has been read into it, so its cells are placeholder bars. */
function PlaceholderTable() {
  return (
    <div className="table-scroll" aria-hidden="true">
      <table className="items" style={{ width: COL_WIDTHS.reduce((a, b) => a + b, 0) }}>
        <colgroup>
          {COL_WIDTHS.map((w, i) => <col key={i} style={{ width: w }} />)}
        </colgroup>
        <thead>
          <tr>
            {ROW_COLUMNS.map((c) => <th key={c.key}>{c.header}</th>)}
            <th className="left">Delivery date</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: ROWS }, (_, row) => (
            <tr key={row}>
              {ROW_COLUMNS.map((column, ci) => (
                <td key={column.key} className={ci > 0 ? "divided" : undefined}>
                  {ci === 0 ? (
                    <div className="item"><span className="agent-bar" style={{ width: `${BARS[row % BARS.length]}%` }} /></div>
                  ) : (
                    <div className="cell"><span className="agent-bar" style={{ width: `${BARS[(row + ci) % BARS.length]}%` }} /></div>
                  )}
                </td>
              ))}
              <td className="divided left"><div className="cell"><span className="agent-bar" style={{ width: `${BARS[(row + 1) % BARS.length]}%` }} /></div></td>
              <td className="row-actions" />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Act 1, while the server reads the document. Only ever shown while it reports `extracting`, at the step it has
 * recorded (`received` until it says otherwise); `done` once it has saved the lines (the bar complete, frames 05–07).
 */
export function AgentReading({ fileName, startedAt, unreachable, stage: given = "received", events }: { fileName: string; startedAt: string; unreachable: boolean; stage?: ReadingStage | "done"; events?: readonly ProgressEvent[] }) {
  // D-124: the server's progress events, when it sends them, say where the reading is; the recorded stage otherwise.
  const stage = given === "done" ? "done" : events?.length ? timelineStage(events) : given;
  const stages = readingStages(given === "done" ? "done" : given, events);
  const [opened] = useState(() => Date.now());
  const elapsed = Math.max(0, opened - Date.parse(startedAt) || 0);
  const [slow, setSlow] = useState(elapsed > SLOW_MS);
  useLayoutEffect(() => {
    if (slow) return;
    const t = setTimeout(() => setSlow(true), SLOW_MS - elapsed);
    return () => clearTimeout(t);
  }, [slow, elapsed]);

  const done = stage === "done";
  const latest = done || unreachable ? null : timelineStatus(events ?? [], fileName);
  const status = done
    ? `${fileName} is processed and saved. Checking what I found.`
    : unreachable
      ? "I can't reach the server right now. The reading carries on there, and I'll keep checking."
      : latest
        ? latest
        : stage === "read"
        ? `Information extracted from ${fileName}. Placing it under each retailer and saving it.`
        : slow
          ? `Still reading ${fileName}. This one is taking longer than usual.`
          : `Upload successful. I'm reading ${fileName} to find its retailers and products.`;
  return (
    <section aria-label="The agent is processing your document" aria-busy={!done}>
      <AgentTitle retailers="Finding the store name…" />
      <p className="agent-status" role="status">{status}</p>
      <div className="agent-stage processing">
        <PlaceholderTable />
        <StageBar stages={stages} tone={done ? "done" : "working"} />
      </div>
      <StageList stages={stages} />
    </section>
  );
}

/**
 * D-124: what the latest progress event says, for the steps the recorded stages cannot tell apart (a busy reader, the
 * fallback, the section checks, a step tried again). Null when the stage's own words already say it. Only stored facts.
 */
export function timelineStatus(events: readonly ProgressEvent[], fileName: string): string | null {
  const last = events.at(-1);
  if (!last) return null;
  const has = (kind: ProgressEvent["kind"]) => events.some((e) => e.kind === kind);
  switch (last.kind) {
    case "step_retrying":
      return `A step was interrupted, so I'm doing it again (attempt ${last.attempt}). Nothing is lost.`;
    case "reading_waiting":
      return `The reader is busy right now. I'll try ${fileName} again at ${clock(last.retryAt)}, and read it another way if it is still busy.`;
    case "fallback_started":
      return `The main reader is ${last.reason === "quota" ? "out of capacity for today" : "unavailable"}, so I'm reading ${fileName} another way. You'll check every value before you approve anything.`;
    case "reading_started":
      if (last.reader === "fallback") return `The main reader is unavailable, so I'm reading ${fileName} another way. You'll check every value before you approve anything.`;
      return last.retry ? `Trying ${fileName} with the reader again.` : null;
    case "document_read":
      return last.reader === "fallback" && last.sections !== null ? `Read ${last.sections} retailer section${last.sections === 1 ? "" : "s"} from ${fileName}.` : null;
    case "checks_started":
    case "retailer_checked":
    case "products_checked": {
      const n = (events.find((e) => e.kind === "checks_started") as Extract<ProgressEvent, { kind: "checks_started" }> | undefined)?.sections ?? 0;
      return `Checking ${n === 1 ? "the shop" : `${n} shops`} and ${n === 1 ? "its" : "their"} products against your records.`;
    }
    case "consolidation_started":
      return "Both checks are done. Bringing them together.";
    case "consolidated":
      return "Checks combined. Saving the lines under each retailer.";
    case "saving":
      return has("consolidated") ? "Saving the checked lines under each retailer." : null;
    default:
      return null;
  }
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Act 2's steps, each a fact of the saved data (D-109). */
export function reviewSteps(review: ReviewState, issues: Issue[]): string[] {
  const stores = placedRetailers(review).length;
  const lines = review.rows.length;
  const open = issues.filter((i) => i.severity === "blocking").length;
  return [
    `${stores} retailer${stores === 1 ? "" : "s"} identified`,
    `${lines} product line${lines === 1 ? "" : "s"} placed under ${stores === 1 ? "its retailer" : "their retailers"}`,
    open ? `${open} detail${open === 1 ? " needs" : "s need"} your input` : "Every required detail found",
    "Saved to the retailer tables",
  ];
}

/** Act 2, after the server has saved the lines: what it found, step by step. Nothing here can be changed. */
export function AgentReviewing({ review, issues, step }: { review: ReviewState; issues: Issue[]; step: number }) {
  const steps = reviewSteps(review, issues);
  const at = Math.min(Math.max(step, 0), steps.length - 1);
  const retailers = placedRetailers(review).map((r) => r.name).join(", ");
  return (
    <section aria-label="The agent is reviewing what it saved" aria-busy="true">
      <AgentTitle retailers={retailers || "Store to confirm"} />
      <p className="agent-status" role="status">{steps[at]}.</p>
      <div className="agent-stage processing">
        <PlaceholderTable />
        <ProgressBar act="Review Document" step={steps[at]} fill={ACT2_FILL[at]} tone={at === steps.length - 1 ? "done" : "working"} />
      </div>
    </section>
  );
}

/**
 * The reading under way failed, or the server gave up on it (D-109): the bar stops where the server's last step left
 * it, the server's reason is shown, and the page offers the same ways on as before. Never a completion.
 */
export function AgentStopped({ fileName, stage: given, events, reason, busy, onRetry, onManual, onCancel }: {
  fileName: string;
  stage: ReadingStage | undefined;
  /** D-124: where the reading had got to, from the server's progress events (the recorded stage otherwise). */
  events?: readonly ProgressEvent[];
  reason: string;
  busy: boolean;
  onRetry: () => void;
  onManual: () => void;
  onCancel: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  // D-159: where the server's events say it stopped. Without them (the record only), the running stage is the one stopped.
  const stages = events?.some((e) => e.kind === "failed" || e.kind === "cancelled") ? readingStages(given, events) : stopAtRunning(readingStages(given, events), reason);
  return (
    <section aria-label="Processing stopped">
      <AgentTitle retailers="Not read" />
      <p className="agent-status stopped" role="alert">{`${fileName} could not be processed. ${reason}`}</p>
      <div className="agent-stage processing stopped">
        <PlaceholderTable />
        <StageBar stages={stages} tone="stopped" />
      </div>
      <StageList stages={stages} />
      <div className="agent actions agent-stopped-actions">
        <button className="btn primary" disabled={busy} onClick={onRetry}>Retry extraction</button>
        <button className="btn" disabled={busy} onClick={onManual}>Enter manually instead</button>
        <button className="btn danger" disabled={busy} onClick={onCancel}>Cancel upload</button>
      </div>
    </section>
  );
}

/** The stage running (or next due) marked stopped, for a reading the server reports stopped without a `failed` event. */
function stopAtRunning(stages: Stage[], reason: string): Stage[] {
  const at = stages.find((s) => s.state === "active") ?? stages.find((s) => s.state === "waiting");
  return stages.map((s) => (s === at ? { ...s, state: "failed", detail: reason } : s.state === "active" ? { ...s, state: "waiting", detail: null, source: null } : s));
}

/** The saved lines being applied to the retailer's table, then the moment they are done. Read-only: nothing is decided here. */
export function AgentApplying({ flow, review, issues, needsAnswer }: { flow: IntegrationFlow; review: ReviewState; issues: Issue[]; needsAnswer: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const finishing = flow.phase === "finishing";
  const total = review.rows.length;

  // The cursor sits on the line being applied, wherever the retailer tables have put it.
  useLayoutEffect(() => {
    const root = stage.current;
    const cell = root?.querySelector<HTMLElement>('tr[data-agent="current"] td:first-child');
    if (!root || !cell) return;
    const a = root.getBoundingClientRect();
    const b = cell.getBoundingClientRect();
    setAt({ x: b.right - a.left - 35, y: b.top - a.top });
  }, [flow.shownRows]);

  const retailers = placedRetailers(review).map((r) => r.name).join(", ");
  return (
    <section aria-label="The agent is adding your document to the retailer tables" aria-busy={!finishing}>
      <AgentTitle retailers={retailers || "Store to confirm"} />
      <p className="agent-status" role="status">
        {finishing
          ? needsAnswer ? "Every line is saved. I need one answer from you." : "Every line is saved and ready for your review."
          : `Reading finished and saved. Filling in the table: ${Math.min(flow.shownRows + 1, total)} of ${total} line${total === 1 ? "" : "s"}.`}
      </p>
      <div ref={stage} className={`agent-stage applying${finishing ? " finishing" : ""}`}>
        <ReviewEditor review={review} issues={issues} disabled run={async () => undefined} readOnly agentRows={agentRowStates(review, flow.shownRows)} />
        {!finishing && at && <AgentCursor style={{ transform: `translate(${at.x}px, ${at.y}px)` }} />}
        {finishing && <p className="agent-done">{needsAnswer ? "One question" : "Its Done"}</p>}
      </div>
    </section>
  );
}
