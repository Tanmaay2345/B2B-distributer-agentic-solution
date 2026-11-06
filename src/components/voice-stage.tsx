"use client";

import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { AgentCursor } from "./agent-table";
import { ReviewEditor, type AgentRowState } from "./review";
import { agentRowsFor, type VoiceScene } from "./voice-scene";

const rowElement = (root: HTMLElement, id: string) => [...root.querySelectorAll<HTMLElement>("tr[data-row-id]")].find((r) => r.dataset.rowId === id) ?? null;
const groupElement = (root: HTMLElement, id: string) => [...root.querySelectorAll<HTMLElement>("[data-group-id]")].find((g) => g.dataset.groupId === id) ?? null;

/**
 * The retailer tables as the agent's stage (Figma 950:1747). The tables stay the existing `ReviewEditor`: this only marks
 * lines with the state `agentRowsFor` derives, and places the indicator on the line the task is about.
 */
export function VoiceStage({ scene, review, ...editor }: { scene: VoiceScene } & ComponentProps<typeof ReviewEditor>) {
  const root = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; toX: number; toY: number } | null>(null);
  const { stage, task, rowId, toGroupId } = scene;
  const working = stage === "hearing" || stage === "understanding";
  const onLine = (stage === "confirm" || stage === "applying") && Boolean(rowId);

  useLayoutEffect(() => {
    const el = root.current;
    const row = el && rowId ? rowElement(el, rowId) : null;
    if (!el || !row) return setAt(null);
    const a = el.getBoundingClientRect();
    const b = (row.querySelector("td") ?? row).getBoundingClientRect();
    const x = b.right - a.left - 35;
    const y = b.top - a.top;
    const to = toGroupId ? groupElement(el, toGroupId)?.getBoundingClientRect() : null;
    setAt({ x, y, toX: x, toY: to ? to.top - a.top : y });
  }, [rowId, toGroupId, stage]);

  const finished = stage === "done";
  const classes = ["agent-stage", "voice", `voice-${stage}`, task ? `task-${task}` : "", working ? "" : "applying", stage === "hearing" ? "intro" : ""];
  const rows: ReadonlyMap<string, AgentRowState> = agentRowsFor(scene, review);
  const cursor = at && { "--agent-x": `${at.x}px`, "--agent-y": `${at.y}px`, "--agent-to-x": `${at.toX}px`, "--agent-to-y": `${at.toY}px` } as React.CSSProperties;
  return (
    <div ref={root} className={classes.filter(Boolean).join(" ")} data-single={review.groups.length === 1 ? "" : undefined} data-voice-stage={stage} data-voice-task={task ?? undefined} aria-busy={working || stage === "applying"}>
      <ReviewEditor review={review} agentRows={rows} agentField={scene.field} {...editor} />
      {working && <AgentCursor />}
      {onLine && cursor && <AgentCursor style={cursor} />}
      {finished && <p className="agent-done" style={at ? { top: Math.max(0, at.y - 30) } : undefined}>Its Done</p>}
    </div>
  );
}
