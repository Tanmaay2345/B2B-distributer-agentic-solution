import { describe, expect, it } from "vitest";
import type { Proposal } from "@/domain/actions";
import type { ReviewState } from "@/domain/types";
import { feedbackCells } from "./row-feedback";

/** Which cells row-change feedback marks [Figma 592:32, D-055]: taken from the server's preview targets only. */
const proposal = (changes: Proposal["preview"]["changes"]) => ({ preview: { summary: "", question: "", confirmLabel: "", changes } }) as unknown as Proposal;
const review = {
  groups: [{ id: "raju" }, { id: "annapurna" }],
  rows: [
    { id: "a1", groupId: "annapurna" },
    { id: "r1", groupId: "raju" },
    { id: "r2", groupId: "raju" },
  ],
} as unknown as ReviewState;
const plain = (m: Map<string, Set<string>>) => Object.fromEntries([...m].map(([k, v]) => [k, [...v].sort()]));

describe("feedbackCells", () => {
  it("on the Voice Assistant only the value is marked, not the item beside it (D-093)", () => {
    const change = proposal([{ target: { kind: "row", id: "r2", field: "quantity" }, label: "", before: null, after: null }]);
    expect(plain(feedbackCells([change], review, { itemCell: false }))).toEqual({ r2: ["quantity"] });
    const moved = proposal([{ target: { kind: "row", id: "r2" }, label: "", before: null, after: null }]);
    expect(plain(feedbackCells([moved], review, { itemCell: false }))).toEqual({ r2: ["productName"] });
  });

  it("a value change marks that line's item cell and the changed value's cell only", () => {
    expect(plain(feedbackCells([proposal([{ target: { kind: "row", id: "r2", field: "quantity" }, label: "", before: null, after: null }])], review))).toEqual({ r2: ["productName", "quantity"] });
    expect(plain(feedbackCells([proposal([{ target: { kind: "row", id: "r1", field: "productName" }, label: "", before: null, after: null }])], review))).toEqual({ r1: ["productName"] });
  });

  it("a delivery instruction marks the retailer's first line (item + delivery), not another retailer's", () => {
    expect(plain(feedbackCells([proposal([{ target: { kind: "group", id: "raju", field: "deliveryOrInstructions" }, label: "", before: null, after: null }])], review))).toEqual({ r1: ["delivery", "productName"] });
  });

  it("moves/removals mark the item cell; retailer names, empty proposals and missing reviews mark nothing", () => {
    expect(plain(feedbackCells([proposal([{ target: { kind: "row", id: "a1" }, label: "", before: null, after: null }])], review))).toEqual({ a1: ["productName"] });
    expect(plain(feedbackCells([proposal([{ target: { kind: "group", id: "raju", field: "retailerName" }, label: "", before: null, after: null }])], review))).toEqual({});
    expect(plain(feedbackCells([null, undefined], review))).toEqual({});
    expect(plain(feedbackCells([proposal([{ target: { kind: "group", id: "raju", field: "deliveryOrInstructions" }, label: "", before: null, after: null }])], null))).toEqual({});
  });

  it("several waiting proposals combine per line", () => {
    const a = proposal([{ target: { kind: "row", id: "r1", field: "quantity" }, label: "", before: null, after: null }]);
    const b = proposal([{ target: { kind: "row", id: "r1", field: "rate" }, label: "", before: null, after: null }]);
    expect(plain(feedbackCells([a, b], review))).toEqual({ r1: ["productName", "quantity", "rate"] });
  });
});
