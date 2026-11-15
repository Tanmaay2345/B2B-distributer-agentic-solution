"use client";

import { agentActivity, type AgentState } from "@/domain/agent-activity";
import type { ProgressEvent } from "@/domain/progress-events";

const MARK: Record<AgentState, string> = { waiting: "○", working: "◐", done: "●", failed: "✕" };
const SAID: Record<AgentState, string> = { waiting: "waiting", working: "working", done: "done", failed: "stopped" };

/**
 * Under the Figma reading motion on the Retailer page: each agent and what the backend says it did (2026-11-15). Only
 * the server's progress events; the job id it follows when the page was opened from an upload (`&job=`).
 */
export function AgentActivity({ events, jobId }: { events: readonly ProgressEvent[]; jobId?: string | null }) {
  if (!events.length) return null;
  const rows = agentActivity(events);
  return (
    <section className="agent-activity" aria-label="What the agents are doing" aria-live="polite">
      <ul style={{ listStyle: "none", padding: 0, margin: "12px 0 0" }}>
        {rows.map((r) => (
          <li key={r.agent} data-agent={r.agent} data-state={r.state} className="small" style={{ display: "flex", gap: 8, padding: "4px 0", opacity: r.state === "waiting" ? 0.6 : 1 }}>
            <span aria-hidden="true">{MARK[r.state]}</span>
            <span>
              <strong>{r.label}</strong> <span className="muted">({SAID[r.state]})</span>
              {r.detail && <span>: {r.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
      {jobId && <p className="small muted" style={{ margin: "4px 0 0" }}>Job {jobId.slice(0, 8)}</p>}
    </section>
  );
}
