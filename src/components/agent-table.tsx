"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { placedRetailers } from "@/domain/integration";
import type { Issue, ReviewState } from "@/domain/types";
import { agentRowStates, type IntegrationFlow } from "./integration-flow";
import { COL_WIDTHS, ROW_COLUMNS, ReviewEditor } from "./review";

/**
 * The agent at work on the Retailer page, from the Figma motion "Agent editing table" (924:1740) (D-088).
 *
 * Reading (frames 01–08): the design's blurred sample values would be invented data here, because nothing has been read
 * yet, so the rows are placeholder bars and nothing else. No percentage and no sub-steps are shown: the server reports
 * only that reading is under way. The loop keeps its place across a reload (`LOOP_MS`), so returning does not look like
 * a restart. Applying (frames 09–14): the real saved lines, from blurred to sharp, top to bottom. Frame 15: "Its Done".
 */

/** The item column's band widths in frames 03, 05 and 07 (%, of the 174px column), one row per Figma row. */
const BANDS = [
  [55, 99, 99], [43, 9, 90], [60, 25, 93], [78, 10, 78], [39, 14, 100], [26, 7, 93], [35, 10, 10],
  [53, 11, 11], [26, 7, 7], [100, 57, 19], [100, 57, 37], [100, 48, 12], [100, 28, 5],
];
/** The cell placeholders' widths, so the rows do not read as real, identical values. */
const BARS = [64, 48, 72, 56];
/** `.agent-loop` in globals.css. */
const LOOP_MS = 12000;
const INTRO_MS = 1300;
/** Reading usually takes under a minute; past that the status says so. The server decides when it has failed. */
const SLOW_MS = 60_000;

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

/** While the server reads the document. Only ever shown while it reports `extracting`. */
export function AgentReading({ fileName, startedAt, unreachable }: { fileName: string; startedAt: string; unreachable: boolean }) {
  const [opened] = useState(() => Date.now());
  const elapsed = Math.max(0, opened - Date.parse(startedAt) || 0);
  const [slow, setSlow] = useState(elapsed > SLOW_MS);
  useLayoutEffect(() => {
    if (slow) return;
    const t = setTimeout(() => setSlow(true), SLOW_MS - elapsed);
    return () => clearTimeout(t);
  }, [slow, elapsed]);

  const stage = { "--agent-offset": `${-(elapsed % LOOP_MS)}ms` } as React.CSSProperties;
  return (
    <section aria-label="The agent is reading your document" aria-busy="true">
      <AgentTitle retailers="Finding the store name…" />
      <p className="agent-status" role="status">
        {unreachable
          ? "I can't reach the server right now. The reading carries on there, and I'll keep checking."
          : slow
            ? `Still reading ${fileName}. This one is taking longer than usual.`
            : `Upload successful. I'm reading ${fileName} to find its retailers and products.`}
      </p>
      <div className={`agent-stage${elapsed < INTRO_MS ? " intro" : ""}`} style={stage}>
        <span className="agent-locate" aria-hidden="true" />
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
              {BANDS.map(([a, b, c], row) => (
                <tr key={row} data-agent="pending" style={{ "--b1": `${a}%`, "--b2": `${b}%`, "--b3": `${c}%` } as React.CSSProperties}>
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
        <AgentCursor />
      </div>
    </section>
  );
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
