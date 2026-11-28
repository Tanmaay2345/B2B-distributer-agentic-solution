"use client";

import { useEffect, useRef } from "react";
import { markVoice } from "./voice-timing";

/**
 * D-159: the agent's pointer from the Figma voice-upload prototype (Page 12, frames 1 → 2 → 14 → 12; asset "Polygon 6"),
 * drawn above the whole window so it can travel from the sidebar into the page and back. It is a picture of what the
 * app is doing — it never clicks anything, and nothing waits on it except the visual hand-off it belongs to. Moves are
 * between real elements on screen (their live rectangles), with the design's durations and easings.
 */
let layer: HTMLImageElement | null = null;
let running: Animation | null = null;

/** Where the pointer's tip sits on a target: its right side, a little below the middle (as drawn in the frames). */
function pointAt(target: Element | DOMRect): { x: number; y: number } {
  const r = target instanceof Element ? target.getBoundingClientRect() : target;
  // The asset is 72.85 × 77.1 with the pointer's tip at about (15, 25) inside it.
  return { x: r.right - 30 - 15, y: r.top + r.height * 0.55 - 25 };
}

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface CursorMove {
  from: Element | DOMRect | null;
  to: Element | DOMRect | null;
  /** Wait before moving (ms), the move itself, then an optional press. */
  delayMs?: number;
  moveMs: number;
  pressMs?: number;
  fadeIn?: boolean;
  /** Fade away once the move (and press) is done. */
  fadeOut?: boolean;
}

/**
 * Plays one move; resolves when it is over. Resolves at once (nothing shown) without the layer, without a target, with
 * reduced motion, or where the browser cannot animate: then the hand-off it belongs to simply happens.
 */
export function playAgentCursor(m: CursorMove): Promise<void> {
  const el = layer;
  if (!el || !m.from || !m.to || reducedMotion() || typeof el.animate !== "function") return Promise.resolve();
  running?.cancel();
  const a = pointAt(m.from);
  const b = pointAt(m.to);
  const delay = m.delayMs ?? 0;
  const press = m.pressMs ?? 0;
  const fadeOut = m.fadeOut ? 180 : 0;
  const total = delay + m.moveMs + press + fadeOut;
  const at = (ms: number) => (total ? ms / total : 1);
  const pos = (p: { x: number; y: number }, s = 1) => `translate(${p.x}px, ${p.y}px) scale(${s})`;
  const frames: Keyframe[] = [
    { offset: 0, transform: pos(a), opacity: m.fadeIn ? 0 : 1, easing: "ease-in-out" },
    ...(m.fadeIn ? [{ offset: at(Math.min(250, delay || 250)), transform: pos(a), opacity: 1, easing: "ease-in-out" }] : []),
    { offset: at(delay), transform: pos(a), opacity: 1, easing: "ease-in-out" },
    { offset: at(delay + m.moveMs), transform: pos(b), opacity: 1, easing: "ease-in-out" },
    ...(press ? [{ offset: at(delay + m.moveMs + press / 2), transform: pos(b, 0.84), opacity: 1, easing: "ease-in-out" }, { offset: at(delay + m.moveMs + press), transform: pos(b), opacity: 1 }] : []),
    { offset: 1, transform: pos(b), opacity: fadeOut ? 0 : 1 },
  ].sort((x, y) => (x.offset as number) - (y.offset as number));
  const anim = el.animate(frames, { duration: total, fill: "forwards" });
  running = anim;
  return anim.finished.then(
    () => undefined,
    () => undefined,
  );
}

/** Hides the pointer (a hand-off that was cancelled, or the page it pointed at is gone). */
export function hideAgentCursor() {
  running?.cancel();
  running = null;
}

export function AgentCursorLayer() {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    layer = ref.current;
    return () => {
      if (layer === ref.current) layer = null;
    };
  }, []);
  // eslint-disable-next-line @next/next/no-img-element
  return <img ref={ref} className="agent-pointer" src="/figma/agent-pointer-press.svg" alt="" aria-hidden="true" width={73} height={77} data-agent-pointer />;
}

/** The sidebar item for a route, as rendered (for a move's start or end). */
export function navItem(label: "Retailers" | "Upload Doc" | "Voice Assistant" | "Documents" | "Order"): Element | null {
  if (typeof document === "undefined") return null;
  return [...document.querySelectorAll(".sidebar .nav-item")].find((n) => n.textContent?.trim().startsWith(label)) ?? null;
}
/** The sidebar item the page is on. */
export function activeNavItem(): Element | null {
  return typeof document === "undefined" ? null : document.querySelector('.sidebar .nav-item[aria-current="page"]');
}

/**
 * Figma frame 1 (1115:386, from 1.05 s of its 2.1 s timeline): the Listening pill fades out (400 ms) while the pointer
 * goes from the sidebar item the person is on to "Upload Doc" (750 ms) and presses it (250 ms). Played only after the
 * server has issued the upload request; the navigation it leads to is the existing hand-off (D-158).
 */
export async function playVoiceHandOff(): Promise<void> {
  markVoice("handoff_start");
  if (reducedMotion() || typeof document === "undefined") return;
  // The pill fades through the root's flag (globals.css: 400 ms, ease-in-out), so a pill the assistant re-renders while
  // the reply arrives is faded too, and taking the flag away brings it back. D-161: no frames are waited for.
  const root = document.documentElement;
  root.setAttribute("data-voice-handoff", "");
  handOffTimers.push(setTimeout(() => root.removeAttribute("data-voice-handoff"), 6000));
  await playAgentCursor({ from: activeNavItem() ?? navItem("Voice Assistant"), to: navItem("Upload Doc"), delayMs: 50, moveMs: 750, pressMs: 250, fadeIn: true });
}

let handOff: Promise<void> | null = null;
let handOffTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * D-161: the hand-off started as soon as the words are known to be a clear upload (DOCUMENT_UPLOAD with a document
 * type this workflow takes), while the server issues the signed request in parallel. Only the picture starts early:
 * nothing is stored and the page does not move until the server's `upload_requested` arrives (`continueVoiceHandOff`).
 * Any other answer, or a failure, rolls it back (`cancelVoiceHandOff`). Started at most once per command.
 */
export function beginVoiceHandOff(): void {
  if (handOff) return;
  handOff = playVoiceHandOff();
}
/** The server issued the upload request: the hand-off (already running, or started now) finishes, then the page moves. */
export function continueVoiceHandOff(): Promise<void> {
  const running = handOff ?? playVoiceHandOff();
  handOff = null;
  return running;
}
/** The server answered something else (a question, a refusal) or failed: the pill comes back and the pointer goes. */
export function cancelVoiceHandOff(): void {
  if (!handOff) return;
  handOff = null;
  for (const t of handOffTimers) clearTimeout(t);
  handOffTimers = [];
  if (typeof document !== "undefined") document.documentElement.removeAttribute("data-voice-handoff");
  hideAgentCursor();
}
