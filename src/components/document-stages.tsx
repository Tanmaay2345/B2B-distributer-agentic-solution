"use client";

import type { Stage, StageState } from "@/domain/document-stages";

const MARK: Record<StageState, string> = { waiting: "○", active: "◐", done: "●", failed: "✕", skipped: "–", cancelled: "✕" };
const SAID: Record<StageState, string> = { waiting: "waiting", active: "in progress", done: "done", failed: "stopped", skipped: "no separate step", cancelled: "cancelled" };

/**
 * D-159: the document's stages, each in the state the upload or the backend's events put it in. Shown under the
 * processing bar on the Retailer page; the bar names the current one. Not in the Figma frames (user, 2026-11-28: show
 * the real stages instead of percentages), so it uses the design's type and greens only.
 */
export function StageList({ stages, from = 0 }: { stages: readonly Stage[]; from?: number }) {
  return (
    <ol className="doc-stages" aria-label="Document stages" start={from + 1}>
      {stages.slice(from).map((s) => (
        <li key={s.id} data-stage={s.id} data-state={s.state} data-source={s.source ?? undefined}>
          <span className="doc-stage-mark" aria-hidden="true">{MARK[s.state]}</span>
          <span className="doc-stage-text">
            <span className="doc-stage-label">{s.label}</span>
            <span className="visually-hidden"> ({SAID[s.state]})</span>
            {s.detail && <span className="doc-stage-detail">{s.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}
