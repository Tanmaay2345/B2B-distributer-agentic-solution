import { describe, expect, it } from "vitest";
import type { AuditEvent, BatchStatus } from "@/domain/types";
import { NEXT_STEP, RELOAD_CODES, isRevertible, lifecycleSteps, recoveryHint } from "./workflow";

const ALL: BatchStatus[] = ["uploaded", "extracting", "extraction_failed", "in_review", "populated", "cancelled"];

const event = (over: Partial<AuditEvent>): AuditEvent => ({
  id: "e1", orgId: "o", at: "2026-10-22T00:00:00.000Z", actor: { userId: "u", via: "manual" }, action: "set_row_field",
  entity: { type: "batch", id: "b" }, batchId: "b", target: { kind: "row", id: "r1", field: "quantity" },
  before: { status: "present", value: "6", raw: "6" }, after: { status: "present", value: "12", raw: "12" },
  summary: "", revision: 2, requestId: null, proposalId: null, ...over,
});

describe("lifecycle steps (derived only from the server's status)", () => {
  it("has exactly one current or failed step while the document is being worked on", () => {
    for (const s of ALL.filter((x) => x !== "populated" && x !== "uploaded")) {
      expect(lifecycleSteps(s).filter((x) => x.state === "current" || x.state === "failed")).toHaveLength(1);
    }
  });

  it("an uploaded document shows nothing in progress: uploading does not start reading", () => {
    expect(lifecycleSteps("uploaded").map((x) => x.state)).toEqual(["done", "todo", "todo", "todo"]);
    expect(lifecycleSteps("uploaded")[1].label).toBe("Not read yet");
  });

  it("marks drafts done only when the server says populated", () => {
    for (const s of ALL) {
      expect(lifecycleSteps(s).find((x) => x.key === "drafts")!.state).toBe(s === "populated" ? "done" : "todo");
    }
  });

  it("shows a failed read step for failed extraction and for cancellation", () => {
    expect(lifecycleSteps("extraction_failed")[1]).toMatchObject({ state: "failed", label: "Reading failed" });
    expect(lifecycleSteps("cancelled")[1]).toMatchObject({ state: "failed", label: "Cancelled" });
  });

  it("never claims the document was read when the order was entered manually", () => {
    expect(lifecycleSteps("in_review", { manual: true })[1]).toMatchObject({ state: "skipped", label: "Manual entry" });
    expect(lifecycleSteps("populated", { manual: true })[1].state).toBe("skipped");
  });

  it("has a next step for every status", () => {
    for (const s of ALL) expect(NEXT_STEP[s]).toBeTruthy();
  });
});

describe("recovery hints", () => {
  it("explains what to do after conflicts and stale proposals, and that nothing was applied", () => {
    expect(recoveryHint("STALE_PROPOSAL")).toMatch(/not applied/);
    expect(recoveryHint("STALE_REVISION")).toMatch(/latest values/);
    expect(recoveryHint("NETWORK")).toMatch(/may or may not have been saved.*not applied twice/);
  });

  it("returns null for unknown or missing codes instead of guessing", () => {
    expect(recoveryHint("SOMETHING_NEW")).toBeNull();
    expect(recoveryHint(undefined)).toBeNull();
  });

  it("reloads after every error that means the page may be out of date", () => {
    for (const c of ["STALE_REVISION", "CONFLICT", "STALE_PROPOSAL", "PROPOSAL_CLOSED", "INVALID_STATE"]) expect(RELOAD_CODES.has(c)).toBe(true);
    expect(RELOAD_CODES.has("VALIDATION_FAILED")).toBe(false);
  });
});

describe("revertible audit events", () => {
  it("offers revert only for field corrections with a recorded earlier value", () => {
    expect(isRevertible(event({}))).toBe(true);
    expect(isRevertible(event({ action: "delete_row", target: { kind: "row", id: "r1" }, before: { product: "x" } }))).toBe(false);
    expect(isRevertible(event({ action: "approved", target: null, before: null }))).toBe(false);
    expect(isRevertible(event({ action: "draft_order_created", entity: { type: "order", id: "o1" }, target: null }))).toBe(false);
  });
});

describe("isRevertible: deleted lines (D-077)", () => {
  const ev = (before: unknown, action = "delete_row") => ({ action, entity: { type: "batch" }, target: { kind: "row", id: "r1" }, before }) as never;
  it("a deletion that kept the whole line can be undone; an older one cannot", async () => {
    const { isRevertible } = await import("./workflow");
    expect(isRevertible(ev({ product: "Dettol", row: { id: "r1" }, index: 1 }))).toBe(true);
    expect(isRevertible(ev({ product: "Dettol", quantity: 1, unit: "box", groupId: "g" }))).toBe(false);
  });
});
