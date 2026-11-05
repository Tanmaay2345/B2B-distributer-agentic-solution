"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { doneMessage, integrationCounts, placedRetailers, understoodMessage, type PlacementChoice, type PlacementQuestion } from "@/domain/integration";
import type { BatchStatus, Issue, ReviewState } from "@/domain/types";
import { RETAILERS_HREF } from "./opening";
import type { FeedbackCells } from "./row-feedback";

/**
 * The document being organised into the retailer tables (D-083). Reading is the only step that takes real time: its
 * progress follows the server. The later steps run on the server in one go, so here they are a short paced reveal of
 * data that is already saved; "Done" is built from that saved state and nothing is claimed before it exists.
 */
const STAGES = [
  { title: "Understanding", items: ["Reading the document", "Identifying the retailer", "Extracting product information"] },
  { title: "Organising", items: ["Matching products", "Mapping quantities and units", "Validating pricing and other fields"] },
  { title: "Updating", items: ["Adding product information", "Updating fields", "Saving"] },
];
/** Index, across all stages, of the item during which table rows appear. */
const ADDING = 6;
const LAST = 8;

export interface IntegrationFlow {
  phase: "off" | "reading" | "organising" | "done";
  /** The item in progress, counted across all stages. */
  step: number;
  shownRows: number;
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export function useIntegrationFlow({ requested, status, review, onDone, tickMs = 420, rowMs = 170 }: { requested: boolean; status: BatchStatus | undefined; review: ReviewState | null; onDone?: () => void; tickMs?: number; rowMs?: number }): IntegrationFlow {
  const [flow, setFlow] = useState<IntegrationFlow>({ phase: requested ? "reading" : "off", step: 0, shownRows: 0 });
  const total = review?.rows.length ?? 0;
  const finished = useRef(onDone);
  finished.current = onDone;

  useEffect(() => {
    if (flow.phase !== "reading" || status === undefined) return;
    if (status === "in_review" && review?.understanding) {
      setFlow(reducedMotion() ? { phase: "done", step: LAST, shownRows: total } : { phase: "organising", step: 1, shownRows: 0 });
    } else if (status !== "extracting") {
      setFlow((f) => ({ ...f, phase: "off" })); // refused, failed or an older document: the page's own state says why
    }
  }, [flow.phase, status, review, total]);

  useEffect(() => {
    if (flow.phase !== "organising") return;
    const revealing = flow.step === ADDING && flow.shownRows < total;
    const t = setTimeout(
      () => setFlow((f) => (revealing ? { ...f, shownRows: f.shownRows + 1 } : f.step >= LAST ? { ...f, phase: "done" } : { ...f, step: f.step + 1 })),
      revealing ? rowMs : tickMs,
    );
    return () => clearTimeout(t);
  }, [flow, total, tickMs, rowMs]);

  useEffect(() => {
    if (flow.phase === "done") finished.current?.();
  }, [flow.phase]);

  // Saved data arrived in this render: the steps start now, so the finished tables never flash before them.
  if (flow.phase === "reading" && status === "in_review" && review?.understanding) return { phase: "organising", step: 1, shownRows: 0 };
  return flow;
}

/** The tables as far as they have been revealed; a retailer appears with its first line. */
export function revealedReview(review: ReviewState, shown: number): ReviewState {
  const rows = review.rows.slice(0, shown);
  return { ...review, rows, groups: review.groups.filter((g) => rows.some((r) => r.groupId === g.id)) };
}

/** The line just added gets the same green sweep as a saved change. */
export function revealFeedback(review: ReviewState, shown: number) {
  const row = review.rows[shown - 1];
  const applied: FeedbackCells = row ? new Map([[row.id, new Set(["productName", "quantity", "unit", "rate", "discountOrScheme"] as const)]]) : new Map();
  return { pending: new Map() as FeedbackCells, applied, appliedKey: shown };
}

function itemDetail(index: number, flow: IntegrationFlow, review: ReviewState | null, issues: Issue[]): string | null {
  if (!review || flow.step <= index) return index === ADDING && flow.step === ADDING && review ? `${flow.shownRows} of ${review.rows.length}` : null;
  const blocking = issues.filter((i) => i.severity === "blocking").length;
  if (index === 1) return placedRetailers(review).map((r) => r.name).join(", ") || "needs your answer";
  if (index === 2) return `${review.rows.length} line${review.rows.length === 1 ? "" : "s"}`;
  if (index === 5) return blocking ? `${blocking} detail${blocking === 1 ? "" : "s"} need${blocking === 1 ? "s" : ""} you` : "all clear";
  return null;
}

export function IntegrationSteps({ flow, review, issues }: { flow: IntegrationFlow; review: ReviewState | null; issues: Issue[] }) {
  let index = -1;
  const current = STAGES.flatMap((s) => s.items)[flow.step];
  return (
    <section className="panel integration-steps" aria-label="Organising your document">
      <p className="visually-hidden" role="status">{current}</p>
      <ol>
        {STAGES.map((stage, si) => {
          const first = si * 3;
          const state = flow.step > first + 2 ? "done" : flow.step >= first ? "active" : "waiting";
          return (
            <li key={stage.title} className={`stage ${state}`}>
              <strong>Step {si + 1}: {stage.title}</strong>
              <ul>
                {stage.items.map((item) => {
                  index += 1;
                  const mark = flow.step > index ? "done" : flow.step === index ? "active" : "waiting";
                  const detail = itemDetail(index, flow, review, issues);
                  return (
                    <li key={item} className={mark}>
                      <span className="mark" aria-hidden="true">{mark === "done" ? "✓" : mark === "active" ? <span className="spinner" /> : "·"}</span>
                      <span>
                        {item}
                        {detail && <span className="muted small"> — {detail}</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function UnderstoodCard({ review }: { review: ReviewState }) {
  const twin = review.understanding?.duplicateOf;
  return (
    <div className="agent panel" role="status">
      <p className="msg">{understoodMessage(review)}</p>
      {twin && <p className="small">This looks the same as “{twin.documentName}”. I&apos;ve kept it separate and will not combine them.</p>}
    </div>
  );
}

/** The completion state. Nothing is approved: the separate Approve button below stays the only way to a draft order. */
export function IntegrationResult({ review, issues }: { review: ReviewState; issues: Issue[] }) {
  const counts = useMemo(() => integrationCounts(review), [review]);
  const needs = issues.filter((i) => i.severity === "blocking").length;
  const done = doneMessage(review);
  const parts = [
    counts.added && `${counts.added} new line${counts.added === 1 ? "" : "s"} added`,
    counts.changed && `${counts.changed} differ${counts.changed === 1 ? "s" : ""} from earlier records`,
    counts.same && `${counts.same} already on record`,
    counts.similar && `${counts.similar} similar to an existing product`,
    counts.newRetailers && `${counts.newRetailers} new retailer${counts.newRetailers === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return (
    <div className="agent panel integration-done" role="status">
      <p className="msg">{done.startsWith("Done") && <span className="check" aria-hidden="true">✓ </span>}{done}</p>
      {parts.length > 0 && <p className="small">{parts.join(" · ")}</p>}
      <p className="small">
        {needs > 0 && <><a href="#issues-h">{needs} detail{needs === 1 ? "" : "s"} need{needs === 1 ? "s" : ""} your input</a>. </>}
        Nothing has been approved. Your earlier records were not changed.
      </p>
      <p className="small">
        {placedRetailers(review).map((r) => (
          <Link key={r.key} href={`${RETAILERS_HREF}/${encodeURIComponent(r.key)}`} style={{ marginRight: 12 }}>Open {r.name}</Link>
        ))}
      </p>
    </div>
  );
}

/** The one question the document left open. The tables behind it stay as read until it is answered. */
export function PlacementQuestionCard({ question, busy, onAnswer }: { question: PlacementQuestion; busy: boolean; onAnswer: (target: string | null, choice: PlacementChoice) => void }) {
  const [name, setName] = useState("");
  const answer = (choice: PlacementChoice) => onAnswer(question.target, choice);
  return (
    <section className="agent panel" aria-labelledby="placement-h">
      <p className="msg" id="placement-h">{question.text}</p>
      <div className="actions">
        {question.options.map((o) => (
          <button key={o.label} type="button" className="btn" disabled={busy} onClick={() => answer(o.choice)}>{o.label}</button>
        ))}
      </div>
      {question.askName && (
        <form
          className="voice-text"
          style={{ marginTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) answer({ kind: "new", name: name.trim() });
          }}
        >
          <label htmlFor="placement-name" className="small muted">Another store</label>
          <input id="placement-name" value={name} maxLength={200} autoComplete="off" onChange={(e) => setName(e.target.value)} disabled={busy} />
          <button type="submit" className="btn" disabled={busy || !name.trim()}>Use this store</button>
        </form>
      )}
    </section>
  );
}
