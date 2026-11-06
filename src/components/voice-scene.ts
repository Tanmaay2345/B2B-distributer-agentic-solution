import type { Proposal } from "@/domain/actions";
import type { ReviewState } from "@/domain/types";
import type { FocusTarget, VoiceState } from "./conversation-text";
import { proposalFocus } from "./conversation-text";
import type { MicPermission } from "./microphone-permission";
import type { AgentRowState } from "./review";

/**
 * What the table shows of the voice assistant's work (D-090), derived only from the conversation's real state. There is
 * no timer here and nothing that guesses: a task appears only when the server has named it, in a proposal or an applied
 * change, and `done` appears only when the server has answered that the change is saved.
 *
 * A clear change is interpreted, validated and saved by one request (D-079), so for those commands `understanding` goes
 * straight to `done`: "intent known" and "executing" are one moment there. They are separate only when a confirmation is
 * needed (`confirm` → `applying` → `done`).
 */
export type VoiceTask = "update" | "move" | "remove" | "add" | "undo" | "filter";
export type VoiceStage = "idle" | "listening" | "hearing" | "understanding" | "confirm" | "applying" | "done" | "filter";

export interface VoiceScene {
  stage: VoiceStage;
  task: VoiceTask | null;
  rowId: string | null;
  field: string | null;
  /** The retailer a line is being moved to. */
  toGroupId: string | null;
  /** The lines a filter found. */
  rowIds: string[];
}

export const IDLE_SCENE: VoiceScene = { stage: "idle", task: null, rowId: null, field: null, toGroupId: null, rowIds: [] };

const WORKING: Record<VoiceTask, string> = { update: "Updating...", move: "Moving...", remove: "Removing...", add: "Adding...", undo: "Undoing...", filter: "Checking..." };

const CLICK_STARTS_LISTENING = new Set<VoiceState>(["ready", "done", "info", "notice", "error"]);

export const CANNOT_COMPLETE = "Couldn't complete that action";

/**
 * The words on the Listening button (D-091), from the same state as the tables, with no timer. "Done" can only come from
 * the `done` phase, which the conversation enters when the server has answered that the change is saved. A confirmation
 * that failed returns to `confirming` with an error, so that case is said as a failure and not as still waiting.
 */
export function voiceLabel(input: { phase: VoiceState; task: VoiceTask | null; voiceEnabled: boolean; replyTone?: string; microphone?: MicPermission }): string {
  const { phase, task, voiceEnabled, replyTone, microphone = "granted" } = input;
  if (!voiceEnabled) return "Voice is turned off";
  // Where a click would start listening, the button says what a click can really do (D-092). Empty while the browser answers.
  if (microphone !== "granted" && CLICK_STARTS_LISTENING.has(phase)) {
    return microphone === "checking" ? "" : microphone === "unavailable" ? "Microphone unavailable" : "Allow microphone";
  }
  switch (phase) {
    case "ready":
      return "Listening";
    case "listening":
      return "Listening...";
    case "transcribing":
      return "Processing your voice...";
    case "thinking":
      return "Understanding...";
    case "confirming":
      return replyTone === "error" ? CANNOT_COMPLETE : "Waiting for your confirmation";
    case "choosing":
    case "asking":
      return "I need a little more information";
    case "applying":
      return task ? WORKING[task] : "Updating...";
    case "done":
      return task === "undo" ? "Change undone" : "Done";
    case "info":
      return "Here's what I found";
    case "notice":
      return replyTone === "warn" || replyTone === "error" ? CANNOT_COMPLETE : "Nothing was changed";
    case "error":
      return CANNOT_COMPLETE;
  }
}

/** The task a proposal really is. Both the agent's actions and direct table operations are covered. */
export function taskOf(proposal: Proposal): VoiceTask {
  const a = proposal.action;
  switch (a.action) {
    case "move_order_line":
      return "move";
    case "remove_order_line":
      return "remove";
    case "add_order_line":
      return "add";
    case "revert_change":
      return "undo";
    case "manual_op":
      return a.op.op === "delete_row" ? "remove" : a.op.op === "move_row" ? "move" : "update";
    default:
      return "update";
  }
}

const destination = (proposal: Proposal): string | null => {
  const op = proposal.ops?.[0] as { op?: string; toGroupId?: string | null } | undefined;
  return op?.op === "move_row" ? (op.toGroupId ?? null) : null;
};

export function voiceScene(input: { phase: VoiceState; proposal: Proposal | null; review: ReviewState | null; found: FocusTarget[] | null }): VoiceScene {
  const { phase, proposal, review, found } = input;
  if (phase === "listening") return { ...IDLE_SCENE, stage: "listening" };
  if (phase === "transcribing") return { ...IDLE_SCENE, stage: "hearing" };
  if (phase === "thinking") return { ...IDLE_SCENE, stage: "understanding" };
  if (phase === "info" && found) return { ...IDLE_SCENE, stage: "filter", task: "filter", rowIds: found.flatMap((f) => (f.rowId ? [f.rowId] : [])) };
  if (proposal && (phase === "confirming" || phase === "applying" || phase === "done")) {
    const focus = proposalFocus(proposal, review);
    const stage = phase === "confirming" ? "confirm" : phase;
    return { ...IDLE_SCENE, stage, task: taskOf(proposal), rowId: focus.rowId ?? null, field: focus.field ?? null, toGroupId: destination(proposal) };
  }
  return IDLE_SCENE;
}

/** Each line's state in the table for this scene; lines not named are left as they are, fully readable. */
export function agentRowsFor(scene: VoiceScene, review: ReviewState): ReadonlyMap<string, AgentRowState> {
  const all = (state: AgentRowState) => new Map(review.rows.map((r) => [r.id, state]));
  switch (scene.stage) {
    case "hearing":
    case "understanding":
      return all("pending");
    case "confirm":
    case "applying":
      if (!scene.rowId) return new Map();
      return new Map([[scene.rowId, scene.task === "remove" ? "removing" : scene.task === "move" ? "moving" : "current"]]);
    case "done": {
      const rows = all("done");
      if (scene.rowId && rows.has(scene.rowId)) rows.set(scene.rowId, scene.task === "undo" ? "reverted" : "revealed");
      return rows;
    }
    case "filter": {
      const rows = all("dim");
      for (const id of scene.rowIds) if (rows.has(id)) rows.set(id, "found");
      return rows;
    }
    default:
      return new Map();
  }
}
