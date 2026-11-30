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

  it("step by step as the Production fallback test ran: an agent appears only with its own backend event", () => {
    // Only the reader has started: no other agent is listed (none has an event yet).
    expect(byAgent([received, start])).toEqual({ reader: "working: Gemini is reading the document" });
    expect(byAgent([received, start, fb, fbStart])).toEqual({ reader: "working: Gemini busy — reading with Cloud Vision" });
    // Read, but the retailer and product agents have not started: still not listed, never "working" by inference.
    expect(byAgent([received, start, fb, fbStart, read])).toEqual({ reader: "done: Cloud Vision (fallback): read 1 retailer section, 3 lines — Gemini busy" });
    // checks_started (the first identify_retailer / recognise_products step began): both agents at work.
    expect(byAgent([received, start, fb, fbStart, read, checks])).toMatchObject({
      retailer: "working: Sharma General Store",
      products: "working: Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet",
    });
    expect(byAgent([received, start, fb, fbStart, read, checks, retailer, products, combining])).toMatchObject({
      retailer: "done: Sharma General Store (new retailer)",
      products: "done: Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet — 3 checked against your product list: 0 on record",
      combine: "working: ",
    });
    expect(byAgent([received, start, fb, fbStart, read, checks, retailer, products, combining])).not.toHaveProperty("save");
    expect(byAgent([received, start, fb, fbStart, read, checks, retailer, products, combining, combined, saving, saved])).toMatchObject({
      combine: "done: Every required detail found",
      save: "done: Saved 1 retailer, 3 lines — nothing is approved until you approve it",
    });
  });

  it("Gemini's path without section checks: no retailer, product or validation agent is shown, because none ran", () => {
    const gRead = ev("document_read", { reader: "primary", sections: 2, lines: 7, found: { retailers: ["A Store", "B Store"], products: ["P1 2 box", "P2 1 box"] } });
    const rows = byAgent([received, start, gRead, ev("saving", { combined: true }), ev("saved", { retailers: 2, lines: 7, needsAttention: 1, draftsSaved: 2, reader: "primary" })]);
    expect(rows).toEqual({ reader: "done: Gemini: read 2 retailer sections, 7 lines", save: "done: Saved 2 retailers, 7 lines — nothing is approved until you approve it" });
  });

  it("a stop is shown as a stop, with its reason; no agent that never started is listed", () => {
    const rows = byAgent([received, start, ev("failed", { reason: "not_readable", canRetry: true })]);
    expect(rows).toEqual({ reader: "failed: Stopped: could not read the file — you can retry" });
  });

  it("an agent that started but has no result when the reading stopped is shown as stopped, not done", () => {
    const rows = byAgent([received, start, ev("document_read", { reader: "primary", sections: 1, lines: 3 }), ev("checks_started", { sections: 1 }), ev("failed", { reason: "interrupted", canRetry: true })]);
    expect(rows).toMatchObject({ retailer: "failed: ", products: "failed: " });
  });

  it("a legacy reading (stages only, no job): no agent besides the reader and the save", () => {
    const rows = byAgent([received, ev("reading_started", { reader: "primary", retry: false }), ev("document_read", { reader: "primary", sections: null, lines: null }), ev("saving", { combined: true }), ev("saved", { retailers: 1, lines: 3, needsAttention: 0, draftsSaved: null, reader: "primary" })]);
    expect(Object.keys(rows)).toEqual(["reader", "save"]);
    expect(rows.reader).toBe("done: Gemini: read the document");
  });

  it("no events, no rows", () => {
    expect(agentActivity([])).toEqual([]);
    expect(agentActivity([received])).toEqual([]);
  });

  it("D-163: names the reader that really ran — the offline PDF reader is never shown as Gemini", () => {
    const received = ev("received");
    const reading = byAgent([received, ev("reading_started", { reader: "primary", retry: false, provider: "pdf-text" })]);
    expect(reading.reader).toBe("working: PDF text reader (fixed rules, no AI) is reading the document");
    const done = byAgent([received, ev("document_read", { reader: "primary", sections: 1, lines: 3, provider: "pdf-text" })]);
    expect(done.reader).toBe("done: PDF text reader (fixed rules, no AI): read 1 retailer section, 3 lines");
    expect(byAgent([received, ev("document_read", { reader: "primary", sections: 1, lines: 3, provider: "gemini" })]).reader).toMatch(/^done: Gemini:/);
  });
});
