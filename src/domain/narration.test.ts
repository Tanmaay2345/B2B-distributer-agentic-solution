import { describe, expect, it } from "vitest";
import { MAX_LINES, existingDocumentNotice, narrationLang, narrationText, planNarration, type NarrationLine } from "./narration";
import type { ProgressEvent } from "./progress-events";

/** D-125: narration planned from progress events only, each event said once, as few combined updates. */
let t = 0;
const at = () => new Date(Date.UTC(2026, 10, 13, 9, 0, t++)).toISOString();
const ev = <K extends ProgressEvent["kind"]>(kind: K, extra: Omit<Extract<ProgressEvent, { kind: K }>, "id" | "kind" | "at"> & { id?: string }) => ({ id: extra.id ?? `b:r:${kind}:${t}`, kind, at: at(), ...extra }) as Extract<ProgressEvent, { kind: K }>;

/** Plans as a listener would: each time with what was said so far, marking what each plan covers. */
function listen(steps: ProgressEvent[][]) {
  const said = new Set<string>();
  const all: ProgressEvent[] = [];
  return steps.map((more) => {
    all.push(...more);
    const lines = planNarration(all, said);
    lines.flatMap((l) => l.ids).forEach((id) => said.add(id));
    return lines.map((l) => l.kind);
  });
}

const received = ev("received", {});
const reading = ev("reading_started", { reader: "primary", retry: false });
const read = ev("document_read", { reader: "primary", sections: 2, lines: 3 });
const saving = ev("saving", { combined: true });
const saved = ev("saved", { retailers: 2, lines: 3, needsAttention: 1, draftsSaved: 2, reader: "primary" });

describe("what was found, by name (Release Step 4, 2026-11-15)", () => {
  const found = { retailers: ["Sharma General Store"], products: ["Parle-G Biscuits", "Tata Salt", "Maggi Noodles"] };
  it("the read names the retailer and its products, from the event, in each language", () => {
    const fb = ev("document_read", { reader: "fallback", sections: 1, lines: 3, found });
    const [line] = planNarration([fb], new Set());
    expect(line.kind).toBe("read");
    expect(narrationText(line, "en")).toBe("I found Sharma General Store, with 3 products: Parle-G Biscuits, Tata Salt and Maggi Noodles.");
    expect(narrationText(line, "hinglish")).toBe("Mujhe Sharma General Store mila, 3 products ke saath: Parle-G Biscuits, Tata Salt aur Maggi Noodles.");
    expect(narrationText(line, "hi")).toContain("Sharma General Store");
  });

  it("Gemini's path says the names before 'matching and saving'; more than shown is counted, never invented", () => {
    const many = ev("document_read", { reader: "primary", sections: 4, lines: 9, found: { retailers: ["A Store", "B Store", "C Store"], products: ["P1", "P2", "P3", "P4", "P5"] } });
    const lines = planNarration([received, reading, many, saving], new Set());
    const text = narrationText(lines.find((l) => l.kind === "read_saving")!, "en");
    expect(text).toMatch(/^I found A Store, B Store and C Store and 1 more, with 9 products: P1, P2, P3, P4 and P5 and 4 more\. Now I'm matching/);
  });

  it("a reading done within seconds (first seen with its save): the ending says what was found, then that it is saved", () => {
    const fast = [received, ev("fallback_started", { reason: "busy" }), ev("document_read", { reader: "fallback", sections: 1, lines: 3, found: { retailers: ["Sharma General Store"], products: ["Parle-G Biscuits 10 packet", "Tata Salt 5 packet", "Maggi Noodles 12 packet"] } }), ev("saved", { retailers: 1, lines: 3, needsAttention: 0, draftsSaved: null, reader: "fallback" })];
    const [line] = planNarration(fast, new Set());
    expect(line.kind).toBe("saved");
    expect(narrationText(line, "en")).toBe("I found Sharma General Store, with 3 products: Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet. Saved: 1 shop and 3 lines. Everything needed was found. You can review before approving. I read this one another way, so please check every value.");
    // Said once: the read was already said on its own → the ending does not repeat the names.
    const said = new Set(planNarration(fast.slice(0, 3), new Set()).flatMap((l) => l.ids));
    expect(narrationText(planNarration(fast, said)[0], "en")).toMatch(/^Saved: 1 shop/);
  });

  it("without names (an older event) the counts are said as before", () => {
    const [line] = planNarration([ev("document_read", { reader: "fallback", sections: 2, lines: 3 })], new Set());
    expect(narrationText(line, "en")).toBe("I've read 2 shop sections with 3 lines.");
  });
});

describe("planning (D-125)", () => {
  it("Gemini's path: the start, then reading-checking-saving as ONE update, then saved", () => {
    expect(listen([[received, reading], [read, saving], [saved]])).toEqual([["start"], ["read_saving"], ["saved"]]);
  });

  it("each event is said at most once: planning again with the same events says nothing", () => {
    const said = new Set<string>();
    const first = planNarration([received, reading, read, saving], said);
    first.flatMap((l) => l.ids).forEach((id) => said.add(id));
    expect(planNarration([received, reading, read, saving], said)).toEqual([]);
    // Every event the plan was given is covered by it, so nothing is said later out of date.
    expect([...said].sort()).toEqual([received, reading, read, saving].map((e) => e.id).sort());
  });

  it("opened late or turned on after the save: only the ending, never the steps that are over", () => {
    const lines = planNarration([received, reading, read, saving, saved], new Set());
    expect(lines.map((l) => l.kind)).toEqual(["saved"]);
    expect(lines[0].ids).toHaveLength(5);
  });

  it("the fallback path: the switch, the read, ONE line for every section's checks, combined and saving, then saved", () => {
    const sw = ev("fallback_started", { reason: "quota" });
    const fbRead = ev("reading_started", { reader: "fallback", retry: false });
    const fbDone = ev("document_read", { reader: "fallback", sections: 3, lines: 7 });
    const checks = [ev("checks_started", { sections: 3 }), ...[0, 1, 2].flatMap((s) => [ev("retailer_checked", { section: s, name: `Shop ${s}`, outcome: s === 1 ? "look_alike" : "known" }), ev("products_checked", { section: s, lines: 2, matched: 2, lookAlike: 0, outcome: "done" })])];
    const combining = ev("consolidation_started", {});
    const combined = ev("consolidated", { adopted: 2, notes: 1 });
    const save = ev("saving", { combined: false });
    const end = ev("saved", { retailers: 3, lines: 7, needsAttention: 2, draftsSaved: 3, reader: "fallback" });
    expect(listen([[received, reading], [sw, fbRead], [fbDone], checks, [combining, combined, save], [end]])).toEqual([["start"], ["fallback"], ["read"], ["checks"], ["combined_saving"], ["saved"]]);
  });

  it("Gemini busy: the wait with its time, then the retry", () => {
    const wait = ev("reading_waiting", { retryAt: "2026-11-13T09:04:00.000Z", reason: "busy" });
    const again = ev("reading_started", { reader: "primary", retry: true });
    expect(listen([[received, reading], [wait], [again]])).toEqual([["start"], ["waiting"], ["retry_reading"]]);
  });

  it("a failure is said as the ending, nothing after or before it that was not said", () => {
    const failed = ev("failed", { reason: "not_readable", canRetry: true });
    expect(listen([[received, reading], [failed]])).toEqual([["start"], ["failed"]]);
  });

  it("a burst is never more than a short update", () => {
    const sw = ev("fallback_started", { reason: "busy" });
    const wait = ev("reading_waiting", { retryAt: at(), reason: "busy" });
    const retried = ev("reading_started", { reader: "primary", retry: true });
    const fbDone = ev("document_read", { reader: "fallback", sections: 1, lines: 1 });
    const lines = planNarration([received, reading, wait, retried, sw, fbDone, ev("checks_started", { sections: 1 })], new Set());
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(new Set(lines.flatMap((l) => l.ids)).size).toBe(7); // all covered
  });
});

describe("wording (D-125)", () => {
  const savedLine = planNarration([saved], new Set())[0];
  it("Hinglish by default; Hindi in Devanagari; English", () => {
    expect(narrationLang(null)).toBe("hinglish");
    expect(narrationLang("pa")).toBe("hinglish");
    expect(narrationLang("hi")).toBe("hi");
    expect(narrationText(savedLine, "hinglish")).toBe("Aapke 2 draft orders save ho gaye hain. 1 cheez par aapka dhyaan chahiye. Approve karne se pehle aap inhe review kar sakte hain.");
    expect(narrationText(savedLine, "hi")).toMatch(/^आपके 2 ड्राफ़्ट ऑर्डर सेव हो गए हैं।/);
    expect(narrationText(savedLine, "en")).toBe("Your 2 draft orders are saved. 1 detail needs your attention. You can review before approving.");
  });

  it("never says that anything is approved: saving drafts is not approval", () => {
    const lines: NarrationLine[] = [
      savedLine,
      { kind: "fallback", ids: ["x"], reason: "quota" },
      { kind: "saved", ids: ["y"], retailers: 1, lines: 1, needsAttention: 0, drafts: null, fallback: true, lookAlikes: 0 },
      { kind: "read_saving", ids: ["z"], sections: 1, lines: 2 },
    ];
    for (const l of lines) {
      for (const lang of ["hinglish", "hi", "en"] as const) {
        const text = narrationText(l, lang);
        expect(text).not.toMatch(/\b(?:is|are|has been|have been|were|was)\s+approved\b|approve ho gay|approved kar|मंज़ूर हो ग|मंज़ूर कर दि/i);
      }
    }
  });

  it("the same update reads the same on every render, and only from its facts", () => {
    const l = planNarration([ev("checks_started", { sections: 4 })], new Set())[0];
    expect(narrationText(l, "en")).toBe(narrationText(l, "en"));
    expect(narrationText(l, "en")).toMatch(/4 shop/);
    expect(narrationText({ kind: "waiting", ids: ["w"], retryAt: "2026-11-13T09:04:00.000Z", reason: "busy" }, "en")).toMatch(/^The reader is very busy right now\. I'll try again at .+, and if it's still busy I'll read it another way\.$/);
  });
});

describe("the already-uploaded notice (D-149)", () => {
  it("says the file was not read again, in each language", () => {
    expect(existingDocumentNotice("duplicate", "en")).toBe("This file was uploaded before, so I did not read it or add it again. This is that document.");
    expect(existingDocumentNotice("duplicate", "hinglish")).toMatch(/pehle hi upload ho chuki hai.*dobara nahi padha/);
    expect(existingDocumentNotice("duplicate", "hi")).toMatch(/पहले ही अपलोड/);
    expect(existingDocumentNotice("lost_answer", "en")).toMatch(/nothing was uploaded twice/);
  });
});

