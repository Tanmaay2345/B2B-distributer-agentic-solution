import type { Proposal } from "@/domain/actions";
import type { ReviewState } from "@/domain/types";
import type { FocusTarget, VoiceState } from "./conversation-text";
import { proposalFocus, shown } from "./conversation-text";
import type { MicPermission } from "./microphone-permission";
import { animatesTable, type CommandIntent } from "@/domain/command-intent";
import { fieldAnchor, type AgentCellMark, type AgentRowState } from "./review";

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

/** One cell the server named as changing (D-093), by the id it already has on the page. */
export interface VoiceCell {
  id: string;
  /** The value before and after, in the server's words. Absent where nothing about the cell's own value changes. */
  transition?: { before: string; after: string };
  /** The retailer a line leaves: marked until the move is saved. */
  leaving?: boolean;
}

export interface VoiceScene {
  stage: VoiceStage;
  task: VoiceTask | null;
  /** The line itself, when the whole line is the target (a removal). */
  rowId: string | null;
  /** The exact cells being changed. */
  cells: VoiceCell[];
  /** The retailer a line is being moved to. */
  toGroupId: string | null;
  /** The lines a filter found. */
  rowIds: string[];
  /** The tables were blurred while the command was understood (D-079), so they sharpen when it is saved. */
  blurred: boolean;
  /**
   * D-160: whether the retailer table shows the agent at work. Never while the words are still being transcribed (the
   * command is not known yet), and never for a document upload or search: those have their own hand-off (D-159).
   */
  table: boolean;
}

export const IDLE_SCENE: VoiceScene = { stage: "idle", task: null, rowId: null, cells: [], toGroupId: null, rowIds: [], blurred: false, table: false };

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
      return task ? WORKING[task] : "Cancelling...";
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

const NO_VALUE = "—";
const cellOf = (owner: string, field: string, extra?: Omit<VoiceCell, "id">): VoiceCell => ({ id: fieldAnchor(owner, field), ...extra });

/**
 * The cells a proposal changes, read only from what the server returned (`preview.changes`): the same stable ids and field
 * keys it resolved and validated. A line appearing or moving has no value of its own to change, so its marks carry none.
 */
export function changedCells(proposal: Proposal): VoiceCell[] {
  const task = taskOf(proposal);
  return proposal.preview.changes.flatMap(({ target, before, after, moved }) => {
    if (target.field) return [cellOf(target.id, target.field, { transition: { before: shown(before) ?? NO_VALUE, after: shown(after) ?? NO_VALUE } })];
    switch (task) {
      case "move":
        return [
          cellOf(target.id, "productName"),
          ...(moved?.fromGroupId ? [cellOf(moved.fromGroupId, "retailerName", { leaving: true })] : []),
          ...(moved?.toGroupId ? [cellOf(moved.toGroupId, "retailerName")] : []),
        ];
      case "add":
        return (["productName", "quantity", "unit"] as const).map((field) => cellOf(target.id, field));
      case "undo": // a deleted line put back
        return [cellOf(target.id, "productName")];
      default: // a removal: the line itself is the target
        return [];
    }
  });
}

export function voiceScene(input: { phase: VoiceState; proposal: Proposal | null; review: ReviewState | null; found: FocusTarget[] | null; direct?: boolean; failed?: boolean; intent?: CommandIntent | null }): VoiceScene {
  const { phase, proposal, review, found, direct = false, failed = false, intent = null } = input;
  // A save that failed leaves the card open to try again. The table goes back to the original value, without the animation.
  if (phase === "confirming" && failed) return IDLE_SCENE;
  if (phase === "listening") return { ...IDLE_SCENE, stage: "listening" };
  // D-160: while the words are transcribed nobody knows the command yet, so the table stays still. Once they are known,
  // a table command starts the table's own opening animation (the former "hearing" frames); an upload never does.
  if (phase === "transcribing") return { ...IDLE_SCENE, stage: "hearing" };
  if (phase === "thinking") return animatesTable(intent) ? { ...IDLE_SCENE, stage: "hearing", table: true } : { ...IDLE_SCENE, stage: "understanding" };
  if (phase === "info" && found) return { ...IDLE_SCENE, stage: "filter", task: "filter", rowIds: found.flatMap((f) => (f.rowId ? [f.rowId] : [])), table: true };
  if (proposal && (phase === "confirming" || phase === "applying" || phase === "done")) {
    const focus = proposalFocus(proposal, review);
    const stage = phase === "confirming" ? "confirm" : phase;
    return { ...IDLE_SCENE, stage, task: taskOf(proposal), rowId: focus.rowId ?? null, cells: changedCells(proposal), toGroupId: destination(proposal), blurred: stage === "done" && direct, table: true };
  }
  return IDLE_SCENE;
}

/** Each line's state in the table for this scene; lines not named are left as they are, fully readable. */
export function agentRowsFor(scene: VoiceScene, review: ReviewState): ReadonlyMap<string, AgentRowState> {
  const all = (state: AgentRowState) => new Map(review.rows.map((r) => [r.id, state]));
  switch (scene.stage) {
    case "hearing":
    case "understanding":
      return scene.table ? all("pending") : new Map();
    case "confirm":
    case "applying":
      return scene.task === "remove" && scene.rowId ? new Map([[scene.rowId, "removing"]]) : new Map();
    case "done":
      return scene.blurred ? all("done") : new Map();
    case "filter": {
      const rows = all("dim");
      for (const id of scene.rowIds) if (rows.has(id)) rows.set(id, "found");
      return rows;
    }
    default:
      return new Map();
  }
}

/** Each changed cell's state (D-093). `saved` and `reverted` exist only in the `done` stage, after the server has answered. */
export function agentCellsFor(scene: VoiceScene): ReadonlyMap<string, AgentCellMark> {
  const state = scene.stage === "confirm" ? "proposed" : scene.stage === "applying" ? "working" : scene.stage === "done" ? (scene.task === "undo" ? "reverted" : "saved") : null;
  if (!state) return new Map();
  return new Map(scene.cells.filter((c) => !(state === "saved" && c.leaving)).map((c) => [c.id, { state, transition: c.transition }]));
}
