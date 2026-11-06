// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { planAction, type DataAction, type Proposal } from "@/domain/actions";
import { numberField, textField, unitField } from "@/domain/fields";
import { applyReviewOp } from "@/domain/review";
import type { ReviewState } from "@/domain/types";
import { fieldAnchor } from "./review";
import { agentCellsFor, agentRowsFor, changedCells, IDLE_SCENE, voiceScene } from "./voice-scene";
import { VoiceStage } from "./voice-stage";

/**
 * Field-level targeting (D-093), through the real planner: `planAction` resolves the command as the server does, and the
 * tables mark only what it returned. Two retailers carry the same product, so a wrong match would show.
 */
afterEach(cleanup);

const line = (id: string, groupId: string, name: string, quantity: string, rate: string) => ({
  id,
  groupId,
  productName: textField("present", name, name, "extracted"),
  quantity: numberField("present", quantity, quantity, "extracted"),
  unit: unitField("present", "cs", "cs", "extracted"),
  rate: numberField("present", rate, rate, "extracted"),
  discountOrScheme: textField("present", "5%", "5%", "extracted"),
});
const store = (id: string, name: string, delivery: string) => ({ id, retailerName: textField("present", name, name, "extracted"), deliveryOrInstructions: textField("present", delivery, delivery, "extracted") });
const review = {
  groups: [store("raju", "Raju General Store", "Friday"), store("anna", "Annapurna Stores", "Monday")],
  rows: [line("raju-colgate", "raju", "Colgate", "24", "90"), line("raju-lux", "raju", "Lux", "12", "40"), line("anna-colgate", "anna", "Colgate", "24", "90")],
  documentNotes: [],
} as unknown as ReviewState;

let ids = 0;
const newId = () => `new-${++ids}`;
function proposalFor(action: DataAction): Proposal {
  const plan = planAction(review, action, "voice", newId);
  if (plan.kind !== "plan") throw new Error(`no plan: ${plan.kind}`);
  return { id: "p", action, ops: plan.ops, preview: plan.preview } as unknown as Proposal;
}
const update = (field: string, new_value: string, retailer = "Raju General Store") => proposalFor({ action: "update_order_line", retailer, product: "Colgate", field, new_value, new_status: "present" } as DataAction);
const delivery = proposalFor({ action: "update_retailer", retailer: "Raju General Store", field: "delivery_instructions", new_value: "Saturday", new_status: "present" } as DataAction);

const stage = (scene: ReturnType<typeof voiceScene>, r = review) => render(<VoiceStage scene={scene} review={r} issues={[]} disabled run={async () => undefined} readOnly />).container;
const marked = (c: HTMLElement) => [...c.querySelectorAll("[data-agent-cell]")].map((e) => e.id);
const scene = (phase: Parameters<typeof voiceScene>[0]["phase"], proposal: Proposal, extra: Partial<Parameters<typeof voiceScene>[0]> = {}) => voiceScene({ phase, proposal, review, found: null, ...extra });
const saved = (proposal: Proposal) => proposal.ops.reduce((s, op) => applyReviewOp(s, op as never, newId).state, review);

describe("the animation is on the exact field the server named", () => {
  const cases = [
    ["quantity", update("quantity", "30"), fieldAnchor("raju-colgate", "quantity"), "24", "30"],
    ["price", update("selling_rate", "95"), fieldAnchor("raju-colgate", "rate"), "90", "95"],
    ["discount", update("discount_or_scheme", "10%"), fieldAnchor("raju-colgate", "discountOrScheme"), "5%", "10%"],
    ["delivery date", delivery, fieldAnchor("raju", "deliveryOrInstructions"), "Friday", "Saturday"],
  ] as const;

  for (const [name, proposal, cell, before, after] of cases) {
    it(`${name}: only that cell, shown as proposed and then saved`, () => {
      const waiting = stage(scene("confirming", proposal));
      expect(marked(waiting)).toEqual([cell]);
      expect(waiting.querySelector("[data-agent-cell]")!.getAttribute("data-agent-cell")).toBe("proposed");
      expect(waiting.querySelector("[data-agent-cell] .agent-was")!.textContent).toBe(before);
      expect(waiting.querySelector("[data-agent-cell] .agent-next")!.textContent).toBe(after);
      expect(waiting.querySelectorAll("tr[data-agent]")).toHaveLength(0);
      cleanup();

      const done = stage(scene("done", proposal), saved(proposal));
      expect(marked(done)).toEqual([cell]);
      expect(done.querySelector("[data-agent-cell]")!.getAttribute("data-agent-cell")).toBe("saved");
      expect(done.querySelector("[data-agent-cell] .agent-next")!.textContent).toBe(after);
      expect(done.querySelectorAll("tr[data-agent]")).toHaveLength(0);
      expect(screen.getByText("Its Done")).toBeTruthy();
    });
  }

  it("the table's own value stays the original until the server has saved it", () => {
    const c = stage(scene("applying", update("quantity", "30")));
    const cell = document.getElementById(fieldAnchor("raju-colgate", "quantity"))!;
    expect(cell.getAttribute("data-agent-cell")).toBe("working");
    expect(cell.querySelector(".agent-was")!.textContent).toBe("24");
    expect(c.querySelector(".agent-done")).toBeNull();
  });

  it("the same product at another retailer is left alone", () => {
    expect(marked(stage(scene("confirming", update("quantity", "30", "Annapurna Stores"))))).toEqual([fieldAnchor("anna-colgate", "quantity")]);
    cleanup();
    const c = stage(scene("confirming", update("quantity", "30")));
    expect(document.getElementById(fieldAnchor("anna-colgate", "quantity"))!.hasAttribute("data-agent-cell")).toBe(false);
    expect(c.querySelectorAll('[data-agent-cell="proposed"]')).toHaveLength(1);
  });

  it("every field a change really touches is marked, and no other", () => {
    const quantity = update("quantity", "30").preview.changes[0];
    const rate = update("selling_rate", "95").preview.changes[0];
    const both = { ...update("quantity", "30"), preview: { summary: "", question: "", confirmLabel: "", changes: [quantity, rate] } } as Proposal;
    expect(changedCells(both).map((c) => c.id)).toEqual([fieldAnchor("raju-colgate", "quantity"), fieldAnchor("raju-colgate", "rate")]);
  });
});

describe("lines and retailers", () => {
  it("a removal marks only that line, and only as waiting", () => {
    const remove = proposalFor({ action: "remove_order_line", retailer: "Raju General Store", product: "Colgate" });
    expect([...agentRowsFor(scene("confirming", remove), review)]).toEqual([["raju-colgate", "removing"]]);
    expect(marked(stage(scene("confirming", remove)))).toEqual([]);
    cleanup();
    expect(agentRowsFor(scene("done", remove), review).size).toBe(0);
  });

  it("a move marks the line's name and the two retailers, not the table", () => {
    const move = proposalFor({ action: "move_order_line", retailer: "Raju General Store", product: "Colgate", to_retailer: "Annapurna Stores" });
    const c = stage(scene("confirming", move));
    expect(marked(c)).toEqual([fieldAnchor("raju", "retailerName"), fieldAnchor("raju-colgate", "productName"), fieldAnchor("anna", "retailerName")]);
    expect(c.querySelectorAll("tr[data-agent]")).toHaveLength(0);
  });

  it("once a move is saved, the retailer it left is no longer marked", () => {
    const move = proposalFor({ action: "move_order_line", retailer: "Raju General Store", product: "Colgate", to_retailer: "Annapurna Stores" });
    expect([...agentCellsFor(scene("done", move)).keys()]).toEqual([fieldAnchor("raju-colgate", "productName"), fieldAnchor("anna", "retailerName")]);
  });

  it("a retailer heading that is normally hidden can still be targeted", () => {
    const rename = proposalFor({ action: "update_retailer", retailer: "Raju General Store", field: "retailer_name", new_value: "Raju Stores", new_status: "present" } as DataAction);
    expect(changedCells(rename)).toEqual([{ id: fieldAnchor("raju", "retailerName"), transition: { before: "Raju General Store", after: "Raju Stores" } }]);
  });
});

describe("nothing is claimed that did not happen", () => {
  const proposal = update("quantity", "30");

  it("an ambiguous command marks no cell", () => {
    for (const phase of ["choosing", "asking", "notice", "error", "ready"] as const) {
      expect(scene(phase, proposal)).toEqual(IDLE_SCENE);
      expect(agentCellsFor(scene(phase, proposal)).size).toBe(0);
    }
  });

  it("a real ambiguity never reaches a cell: the planner asks instead", () => {
    const plan = planAction(review, { action: "update_order_line", product: "Colgate", field: "quantity", new_value: "30", new_status: "present" }, "voice", newId);
    expect(plan.kind).toBe("clarification_required");
  });

  it("before the server has answered there is no target at all", () => {
    for (const phase of ["listening", "transcribing", "thinking"] as const) expect(agentCellsFor(scene(phase, proposal)).size).toBe(0);
  });

  it("a failed save stops at once and leaves the original value", () => {
    const failed = scene("confirming", proposal, { failed: true });
    expect(failed).toEqual(IDLE_SCENE);
    const c = stage(failed);
    expect(marked(c)).toEqual([]);
    expect(document.getElementById(fieldAnchor("raju-colgate", "quantity"))!.textContent).toContain("24");
    expect(c.textContent).not.toContain("30");
    expect(c.querySelector(".agent-done")).toBeNull();
  });

  it("a confirmed change does not replay anything on the other lines; a blurred table sharpens", () => {
    expect(agentRowsFor(scene("done", proposal), review).size).toBe(0);
    expect(agentRowsFor(scene("done", proposal, { direct: true }), review).size).toBe(3);
  });
});

describe("undo", () => {
  const backTo24 = {
    id: "u",
    action: { action: "revert_change", audit_event_id: "e" },
    ops: [{ op: "restore_field", target: "row", id: "raju-colgate", field: "quantity", snapshot: { status: "present", value: "24", raw: "24" } }],
    preview: { summary: "", question: "", confirmLabel: "", changes: [{ target: { kind: "row", id: "raju-colgate", field: "quantity" }, label: "", before: { status: "present", value: "30", raw: "30" }, after: { status: "present", value: "24", raw: "24" } }] },
  } as unknown as Proposal;

  it("only the affected field shows the reversal", () => {
    const c = stage(scene("done", backTo24));
    expect(marked(c)).toEqual([fieldAnchor("raju-colgate", "quantity")]);
    expect(c.querySelector("[data-agent-cell]")!.getAttribute("data-agent-cell")).toBe("reverted");
    expect(c.querySelector(".agent-was")!.textContent).toBe("30");
    expect(c.querySelector(".agent-next")!.textContent).toBe("24");
  });

  it("a deleted line put back is marked by its name once it exists", () => {
    const putBack = { ...backTo24, preview: { ...backTo24.preview, changes: [{ target: { kind: "row", id: "raju-colgate" }, label: "", before: "removed", after: "restored" }] } } as unknown as Proposal;
    expect([...agentCellsFor(scene("done", putBack))]).toEqual([[fieldAnchor("raju-colgate", "productName"), { state: "reverted", transition: undefined }]]);
  });
});
