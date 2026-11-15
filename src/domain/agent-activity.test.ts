import { describe, expect, it } from "vitest";
import { agentActivity } from "./agent-activity";
import type { ProgressEvent } from "./progress-events";

/** The Retailer page's agent list (2026-11-15), from events only. The first case is the Production PDF test's events. */
let t = 0;
const ev = <K extends ProgressEvent["kind"]>(kind: K, extra: Omit<Extract<ProgressEvent, { kind: K }>, "id" | "kind" | "at"> = {} as never) => ({ id: `e${++t}`, kind, at: new Date(Date.UTC(2026, 10, 15, 6, 27, t)).toISOString(), ...extra }) as Extract<ProgressEvent, { kind: K }>;
const found = { retailers: ["Sharma General Store"], products: ["Parle-G Biscuits 10 packet", "Tata Salt 5 packet", "Maggi Noodles 12 packet"] };
const byAgent = (events: ProgressEvent[]) => Object.fromEntries(agentActivity(events).map((r) => [r.agent, `${r.state}: ${r.detail ?? ""}`]));

describe("agent activity on the Retailer page", () => {
  const received = ev("received");
  const start = ev("reading_started", { reader: "primary", retry: false });
  const fb = ev("fallback_started", { reason: "busy" });
  const fbStart = ev("reading_started", { reader: "fallback", retry: false });
  const read = ev("document_read", { reader: "fallback", sections: 1, lines: 3, found });
  const checks = ev("checks_started", { sections: 1 });
  const retailer = ev("retailer_checked", { section: 0, name: "Sharma General Store", outcome: "new" });
  const products = ev("products_checked", { section: 0, lines: 3, matched: 0, lookAlike: 0, outcome: "done" });
  const combining = ev("consolidation_started");
  const combined = ev("consolidated", { adopted: 0, notes: 0 });
  const saving = ev("saving", { combined: false });
  const saved = ev("saved", { retailers: 1, lines: 3, needsAttention: 0, draftsSaved: null, reader: "fallback" });

  it("step by step as the Production fallback test ran: who works now, and what each found", () => {
    expect(byAgent([received, start])).toMatchObject({ reader: "working: Gemini is reading the document", retailer: "waiting: ", products: "waiting: ", save: "waiting: " });
    expect(byAgent([received, start, fb, fbStart])).toMatchObject({ reader: "working: Gemini busy — reading with Cloud Vision" });
    expect(byAgent([received, start, fb, fbStart, read])).toMatchObject({
      reader: "done: Cloud Vision (fallback): read 1 retailer section, 3 lines — Gemini busy",
      retailer: "working: Sharma General Store",
      products: "working: Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet",
    });
    expect(byAgent([received, start, fb, fbStart, read, checks, retailer, products, combining])).toMatchObject({
      retailer: "done: Sharma General Store (new retailer)",
      products: "done: Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet — 3 checked against your product list: 0 on record",
      combine: "working: ",
    });
    expect(byAgent([received, start, fb, fbStart, read, checks, retailer, products, combining, combined, saving, saved])).toMatchObject({
      combine: "done: Every required detail found",
      save: "done: Saved 1 retailer, 3 lines — nothing is approved until you approve it",
    });
  });

  it("Gemini's path (no section checks): the names as read, then the save", () => {
    const gRead = ev("document_read", { reader: "primary", sections: 2, lines: 7, found: { retailers: ["A Store", "B Store"], products: ["P1 2 box", "P2 1 box"] } });
    const rows = byAgent([received, start, gRead, ev("saving", { combined: true }), ev("saved", { retailers: 2, lines: 7, needsAttention: 1, draftsSaved: 2, reader: "primary" })]);
    expect(rows).toMatchObject({ reader: "done: Gemini: read 2 retailer sections, 7 lines", retailer: "done: A Store and B Store", products: "done: P1 2 box and P2 1 box and 5 more", combine: "done: 1 detail needs your review" });
  });

  it("a stop is shown as a stop, with its reason; nothing after it pretends to work", () => {
    const rows = byAgent([received, start, ev("failed", { reason: "not_readable", canRetry: true })]);
    expect(rows).toMatchObject({ reader: "failed: Stopped: could not read the file — you can retry", retailer: "waiting: ", save: "waiting: " });
  });

  it("no events, no rows of invented progress", () => {
    expect(agentActivity([]).every((r) => r.state === "waiting")).toBe(true);
  });
});
