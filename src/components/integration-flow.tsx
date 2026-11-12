"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { doneMessage, integrationCounts, placedRetailers, understoodMessage, type PlacementChoice, type PlacementQuestion } from "@/domain/integration";
import type { BatchStatus, Issue, ReviewState } from "@/domain/types";
import { RETAILERS_HREF } from "./opening";
import type { AgentRowState } from "./review";

/**
 * The agent working on an uploaded document, from the Figma motion "Document to agent — Combined smooth motion"
 * (1027:1754) (D-109; acts 3 as D-088's 924:1740). The states follow the server and nothing else:
 * - `reading` (act 1, "Processing Document") lasts exactly as long as the server says `extracting`; the page shows the
 *   step the server has recorded (received, reading, read), never one it has not.
 * - `processed`, then `reviewing` steps 0–3 (act 2, "Review Document"), then `applying` (act 3) and `finishing`
 *   ("Its Done") are reached only after the server has saved the lines (`in_review` with what it understood): each says
 *   something already true of the saved data, so their transitions may be timed without claiming anything early.
 * - `failed`: the reading under way failed or was given up on; never a completion.
 * A read that was already shown is never replayed.
 */
export interface IntegrationFlow {
  phase: "off" | "reading" | "processed" | "reviewing" | "applying" | "finishing" | "failed" | "done";
  shownRows: number;
  /** Act 2's step, 0–3, while `reviewing`. */
  reviewStep: number;
}
/** Act 2's steps (D-109): what the saved data shows, one after another. */
export const REVIEW_STEPS = 4;

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** Each finished read plays once in this tab, so a reload or a return visit shows the tables and not the animation. */
const playedKey = (id: string, readAt: string | undefined) => `agent-applied:${id}:${readAt ?? ""}`;
function alreadyPlayed(id: string, readAt: string | undefined): boolean {
  try {
    return window.sessionStorage.getItem(playedKey(id, readAt)) === "1";
  } catch {
    return false; // private window or blocked storage: the worst case is one replay
  }
}
function markPlayed(id: string, readAt: string | undefined) {
  try {
    window.sessionStorage.setItem(playedKey(id, readAt), "1");
  } catch {
    // see alreadyPlayed
  }
}

const at = (phase: IntegrationFlow["phase"], shownRows = 0, reviewStep = 0): IntegrationFlow => ({ phase, shownRows, reviewStep });

export function useIntegrationFlow({
  id,
  enabled = true,
  requested,
  status,
  stuck = false,
  review,
  readAt,
  onDone,
  rowMs = 220,
  revealCapMs = 2400,
  holdMs = 1800,
  settleMs = 900,
  reviewStepMs = 900,
}: {
  id: string;
  /** Off on screens that keep their own layout (the conversation). */
  enabled?: boolean;
  /** Opened straight after an upload. */
  requested: boolean;
  status: BatchStatus | undefined;
  /** The server says this reading is lost (`canRetryExtraction`), so the agent must stop looking busy. */
  stuck?: boolean;
  review: ReviewState | null;
  /** When the current reading finished (`extraction.completedAt`): tells one read from a retry. */
  readAt?: string;
  onDone?: () => void;
  rowMs?: number;
  /** A long document still finishes its reveal in this time: the data is saved, nobody should wait for the animation. */
  revealCapMs?: number;
  holdMs?: number;
  /** Act 1's completed bar is held this long once the server has saved (Figma frames 05–07). */
  settleMs?: number;
  /** Each of act 2's steps is shown this long; all are already true when the first appears (Figma frames 08–11). */
  reviewStepMs?: number;
}): IntegrationFlow {
  const [flow, setFlow] = useState<IntegrationFlow>(at(enabled && requested ? "reading" : "off"));
  const total = review?.rows.length ?? 0;
  const finished = useRef(onDone);
  finished.current = onDone;

  const reading = enabled && status === "extracting" && !stuck;
  // Seen here before it was read: a fast read can finish between two status checks, so `extracting` may never be seen.
  const [unread, setUnread] = useState(false);
  const watching = flow.phase === "reading" || (flow.phase === "off" && unread);
  const arrived = enabled && watching && status === "in_review" && Boolean(review?.understanding);
  // The reading being watched failed, or the server gave up on it: say so, never complete (D-109).
  const failing = enabled && (status === "extraction_failed" || (status === "extracting" && stuck));
  const skip = () => alreadyPlayed(id, readAt) || reducedMotion();

  useEffect(() => {
    if (status !== undefined && status !== "in_review") setUnread(true);
  }, [status]);

  useEffect(() => {
    if (status === undefined) return;
    if (reading) setFlow((f) => (f.phase === "reading" ? f : at("reading"))); // also a retry, or a return visit mid-read
    else if (arrived) setFlow(skip() ? at("done", total) : at("processed"));
    else if (flow.phase === "reading") setFlow(at(failing ? "failed" : "off")); // refused, failed, stuck or an older document
    else if (flow.phase === "failed" && !failing) setFlow(at("off")); // entered by hand, cancelled, or read elsewhere: the page says so
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `skip` only reads the id and readAt already listed
  }, [reading, arrived, failing, status, flow.phase, total, id, readAt]);

  useEffect(() => {
    if (flow.phase === "processed") markPlayed(id, readAt); // saved: from here a reload shows the tables
  }, [flow.phase, id, readAt]);

  useEffect(() => {
    if (flow.phase !== "processed") return;
    const t = setTimeout(() => setFlow(at("reviewing")), settleMs);
    return () => clearTimeout(t);
  }, [flow.phase, settleMs]);

  useEffect(() => {
    if (flow.phase !== "reviewing") return;
    const next = flow.reviewStep + 1 < REVIEW_STEPS ? at("reviewing", 0, flow.reviewStep + 1) : at("applying");
    const t = setTimeout(() => setFlow(next), reviewStepMs);
    return () => clearTimeout(t);
  }, [flow.phase, flow.reviewStep, reviewStepMs]);

  useEffect(() => {
    if (flow.phase !== "applying") return;
    if (flow.shownRows >= total) {
      setFlow((f) => ({ ...f, phase: "finishing" }));
      return;
    }
    const t = setTimeout(() => setFlow((f) => ({ ...f, shownRows: f.shownRows + 1 })), Math.min(rowMs, revealCapMs / total));
    return () => clearTimeout(t);
  }, [flow, total, rowMs, revealCapMs]);

  useEffect(() => {
    if (flow.phase !== "finishing") return;
    const t = setTimeout(() => setFlow((f) => ({ ...f, phase: "done" })), holdMs);
    return () => clearTimeout(t);
  }, [flow.phase, holdMs]);

  useEffect(() => {
    if (flow.phase === "done") finished.current?.();
  }, [flow.phase]);

  // Decided in this render, so the finished tables never flash before the steps, a mid-read return never shows a stale
  // screen, and a failure never shows as still working.
  if (reading) return flow.phase === "reading" ? flow : at("reading");
  if (arrived) return skip() ? at("done", total) : at("processed");
  if (flow.phase === "reading" && failing) return at("failed");
  return flow;
}

export function agentRowStates(review: ReviewState, shown: number): ReadonlyMap<string, AgentRowState> {
  return new Map(review.rows.map((row, i) => [row.id, i < shown ? "done" : i === shown ? "current" : "pending"]));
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
