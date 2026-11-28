import { describe, expect, it } from "vitest";
import type { Proposal } from "@/domain/actions";
import type { ReviewState } from "@/domain/types";
import { CANNOT_COMPLETE, IDLE_SCENE, agentCellsFor, agentRowsFor, taskOf, voiceLabel, voiceScene } from "./voice-scene";

const field = (value: string | null) => ({ value, status: "present", raw: value }) as never;
const row = (id: string, groupId: string) => ({ id, groupId, productName: field(id), quantity: field("1"), unit: field("cs"), rate: field(null), discountOrScheme: field(null) });
const review = { groups: [{ id: "g1", retailerName: field("Raju") }, { id: "g2", retailerName: field("Annapurna") }], rows: [row("r1", "g1"), row("r2", "g1"), row("r3", "g2")], documentNotes: [] } as unknown as ReviewState;
const proposal = (action: Proposal["action"], ops: unknown[] = [], target = "r2") =>
  ({ id: "p", action, ops, preview: { summary: "", question: "", confirmLabel: "", changes: [{ target: { kind: "row", id: target, field: "quantity" }, label: "", before: "1", after: "2" }] } }) as unknown as Proposal;
const update = proposal({ action: "update_order_line", product: "r2", field: "quantity", new_value: "30", new_status: "present" } as never);
const remove = proposal({ action: "remove_order_line", product: "r2" } as never);
const move = proposal({ action: "move_order_line", product: "r2", to_retailer: "Annapurna" } as never, [{ op: "move_row", rowId: "r2", toGroupId: "g2" }]);
const undo = proposal({ action: "revert_change", audit_event_id: "a" } as never);
const add = proposal({ action: "add_order_line", retailer: "Raju", product_name: "Lux", quantity: "1", unit: "cs" } as never);
const scene = (phase: Parameters<typeof voiceScene>[0]["phase"], p: Proposal | null = null, found: { rowId?: string; groupId: string | null }[] | null = null) => voiceScene({ phase, proposal: p, review, found, direct: true });

describe("the task shown is the task the server named", () => {
  it("each kind of change has its own task", () => {
    expect([update, remove, move, undo, add].map(taskOf)).toEqual(["update", "remove", "move", "undo", "add"]);
    expect(taskOf(proposal({ action: "manual_op", op: { op: "delete_row", rowId: "r2" } } as never))).toBe("remove");
    expect(taskOf(proposal({ action: "manual_op", op: { op: "move_row", rowId: "r2", toGroupId: "g2" } } as never))).toBe("move");
  });

  it("no task before the server has answered, whatever is in flight", () => {
    for (const phase of ["listening", "transcribing", "thinking"] as const) {
      expect(scene(phase, update).task).toBeNull();
      expect(scene(phase, update).rowId).toBeNull();
    }
    expect(scene("transcribing").stage).toBe("hearing");
    expect(scene("thinking").stage).toBe("understanding");
  });

  it("a proposal is shown as waiting, never as done", () => {
    const s = scene("confirming", remove);
    expect(s).toMatchObject({ stage: "confirm", task: "remove", rowId: "r2" });
    expect([...agentRowsFor(s, review).values()]).toEqual(["removing"]);
  });

  it("done only from the done state", () => {
    expect(scene("applying", update).stage).toBe("applying");
    expect(scene("done", update)).toMatchObject({ stage: "done", task: "update", rowId: "r2", cells: [{ id: "f-r2-quantity" }] });
  });

  it("a failure, a refusal or a question clears everything at once", () => {
    for (const phase of ["error", "notice", "asking", "choosing", "ready"] as const) expect(scene(phase, update)).toEqual(IDLE_SCENE);
    expect(agentRowsFor(IDLE_SCENE, review).size).toBe(0);
  });
});

describe("what each line shows", () => {
  it("D-160: every line is at work once the words are known to be a table command; never before, never for an upload", () => {
    const at = (phase: "transcribing" | "thinking", intent: Parameters<typeof voiceScene>[0]["intent"]) => voiceScene({ phase, proposal: null, review, found: null, intent });
    expect([...agentRowsFor(at("thinking", "PRODUCT_UPDATE"), review).values()]).toEqual(["pending", "pending", "pending"]);
    expect(agentRowsFor(at("transcribing", null), review).size).toBe(0); // the command is not known yet
    expect(agentRowsFor(at("thinking", null), review).size).toBe(0);
    for (const intent of ["DOCUMENT_UPLOAD", "DOCUMENT_SEARCH"] as const) {
      expect(at("thinking", intent).table).toBe(false);
      expect(agentRowsFor(at("thinking", intent), review).size).toBe(0);
    }
  });

  it("while waiting, a change marks its cell and no line; a removal marks only its line", () => {
    expect(agentRowsFor(scene("confirming", update), review).size).toBe(0);
    expect([...agentCellsFor(scene("confirming", update))]).toEqual([["f-r2-quantity", { state: "proposed", transition: { before: "1", after: "2" } }]]);
    expect([...agentRowsFor(scene("confirming", remove), review)]).toEqual([["r2", "removing"]]);
  });

  it("a move knows where it is going", () => {
    expect(scene("confirming", move).toGroupId).toBe("g2");
    expect(scene("confirming", update).toGroupId).toBeNull();
  });

  it("the changed cell is saved only when done; an undo closes instead", () => {
    expect(agentCellsFor(scene("applying", update)).get("f-r2-quantity")?.state).toBe("working");
    expect(agentCellsFor(scene("done", update)).get("f-r2-quantity")?.state).toBe("saved");
    expect(agentCellsFor(scene("done", undo)).get("f-r2-quantity")?.state).toBe("reverted");
  });

  it("a filter marks what it found and dims the rest", () => {
    const s = scene("info", null, [{ groupId: "g1", rowId: "r1" }, { groupId: "g2", rowId: "r3" }]);
    expect(s).toMatchObject({ stage: "filter", task: "filter" });
    expect(Object.fromEntries(agentRowsFor(s, review))).toEqual({ r1: "found", r2: "dim", r3: "found" });
  });

  it("an answer with no lines is not a filter", () => {
    expect(scene("info")).toEqual(IDLE_SCENE);
  });

  it("a line that no longer exists is not marked", () => {
    const gone = proposal({ action: "remove_order_line", product: "x" } as never, [], "x");
    expect(agentRowsFor(voiceScene({ phase: "done", proposal: gone, review, found: null }), review).size).toBe(0);
  });
});

describe("the words on the button", () => {
  const say = (phase: Parameters<typeof voiceLabel>[0]["phase"], task: Parameters<typeof voiceLabel>[0]["task"] = null, replyTone?: string) => voiceLabel({ phase, task, voiceEnabled: true, replyTone });

  it("say what the state is", () => {
    expect(say("ready")).toBe("Listening");
    expect(say("listening")).toBe("Listening...");
    expect(say("transcribing")).toBe("Processing your voice...");
    expect(say("thinking")).toBe("Understanding...");
    expect(say("confirming", "remove")).toBe("Waiting for your confirmation");
    expect(say("choosing")).toBe("I need a little more information");
    expect(say("asking")).toBe("I need a little more information");
    expect(say("info")).toBe("Here's what I found");
  });

  it("name the task while it runs", () => {
    expect((["update", "move", "remove", "add", "undo"] as const).map((t) => say("applying", t))).toEqual(["Updating...", "Moving...", "Removing...", "Adding...", "Undoing..."]);
  });

  it("say done only in the done state, and an undo as an undo", () => {
    expect(say("done", "update")).toBe("Done");
    expect(say("done", "undo")).toBe("Change undone");
    for (const phase of ["ready", "listening", "transcribing", "thinking", "confirming", "choosing", "asking", "applying", "info", "notice", "error"] as const) expect(say(phase, "update")).not.toMatch(/done/i);
  });

  it("say a decline as a decline while it is sent", () => {
    expect(say("applying", null)).toBe("Cancelling...");
  });

  it("say a failure as a failure, and a decline as a decline", () => {
    expect(say("error")).toBe(CANNOT_COMPLETE);
    expect(say("confirming", "remove", "error")).toBe(CANNOT_COMPLETE);
    expect(say("notice", null, "warn")).toBe(CANNOT_COMPLETE);
    expect(say("notice")).toBe("Nothing was changed");
  });

  it("say when voice is off", () => {
    expect(voiceLabel({ phase: "ready", task: null, voiceEnabled: false })).toBe("Voice is turned off");
  });
});
