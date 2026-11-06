"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { AgentCursor } from "./agent-table";
import { AgentCells, ReviewEditor, fieldAnchor } from "./review";
import { agentCellsFor, agentRowsFor, type VoiceScene } from "./voice-scene";

const CURSOR_WIDTH = 42;
const DONE_WIDTH = 110;
const rowElement = (root: HTMLElement, id: string) => [...root.querySelectorAll<HTMLElement>("tr[data-row-id]")].find((r) => r.dataset.rowId === id) ?? null;
const inside = (root: HTMLElement, el: HTMLElement | null) => (el && root.contains(el) ? el : null);

/**
 * The retailer tables as the agent's stage (Figma 950:1747). The tables stay the existing `ReviewEditor`: this says which
 * cells are changing (D-093), which lines are, and places the indicator on the exact cell the task is about. A cell on a
 * phone can be scrolled out of its table, where the indicator is hidden rather than pointing at something else.
 */
export function VoiceStage({ scene, review, ...editor }: { scene: VoiceScene } & ComponentProps<typeof ReviewEditor>) {
  const root = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; x: number; y: number; toX: number; toY: number } | null>(null);
  const { stage, task, rowId, cells, toGroupId } = scene;
  const working = stage === "hearing" || stage === "understanding";
  const finished = stage === "done";
  const targetId = cells[0]?.id ?? null;

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const target = inside(el, targetId ? document.getElementById(targetId) : null) ?? (rowId ? rowElement(el, rowId)?.querySelector("td") ?? null : null);
      // A removed line is gone once saved: "Its Done" stays where the line was.
      if (!target) return setAt((was) => (finished ? was : null));
      const a = el.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      const scroller = target.closest(".table-scroll")?.getBoundingClientRect();
      if (scroller && (b.right <= scroller.left || b.left >= scroller.right)) return setAt(null);
      // Beside the cell, or below it where the screen ends, so it never covers the value it points at.
      const room = b.right - a.left + 4 + CURSOR_WIDTH <= a.width;
      const x = room ? b.right - a.left + 4 : a.width - CURSOR_WIDTH;
      const y = room ? b.top - a.top : b.bottom - a.top;
      const to = toGroupId ? inside(el, document.getElementById(fieldAnchor(toGroupId, "retailerName")))?.getBoundingClientRect() : null;
      setAt({ left: Math.max(0, Math.min(b.left - a.left, a.width - DONE_WIDTH)), top: b.top - a.top, x, y, toX: to ? to.right - a.left + 4 : x, toY: to ? to.top - a.top : y });
    };
    measure();
    if (targetId === null && rowId === null) return;
    el.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      el.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [targetId, rowId, toGroupId, stage, finished, review]);

  // A saved move leaves the line under another retailer, which may be elsewhere on the page: its heading, then the line below it.
  const joined = task === "move" ? cells.findLast((c) => !c.leaving)?.id : null;
  useEffect(() => {
    if (finished && joined) document.getElementById(joined)?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, [finished, joined]);

  const onTarget = stage === "confirm" || stage === "applying";
  const classes = ["agent-stage", "voice", `voice-${stage}`, task ? `task-${task}` : "", working ? "" : "applying", stage === "hearing" ? "intro" : ""];
  const cursor = at && { "--agent-x": `${at.x}px`, "--agent-y": `${at.y}px`, "--agent-to-x": `${at.toX}px`, "--agent-to-y": `${at.toY}px` } as React.CSSProperties;
  return (
    <div ref={root} className={classes.filter(Boolean).join(" ")} data-single={review.groups.length === 1 ? "" : undefined} data-voice-stage={stage} data-voice-task={task ?? undefined} aria-busy={working || stage === "applying"}>
      <AgentCells.Provider value={agentCellsFor(scene)}>
        <ReviewEditor review={review} agentRows={agentRowsFor(scene, review)} {...editor} />
      </AgentCells.Provider>
      {working && <AgentCursor />}
      {onTarget && cursor && <AgentCursor style={cursor} />}
      {finished && <p className="agent-done" style={at ? { top: Math.max(0, at.top - 30), left: at.left } : undefined}>Its Done</p>}
    </div>
  );
}
