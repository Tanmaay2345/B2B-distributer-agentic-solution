import { describe, expect, it } from "vitest";
import type { ProgressEvent } from "./progress-events";
import { answerProgressQuestion, classifyQuestion, type ProgressQuestion } from "./progress-questions";

/** D-127: questions during processing, answered from the progress events and the app's fixed rules only. */
const at = "2026-11-14T09:00:00.000Z";
const e = (kind: ProgressEvent["kind"], extra: Record<string, unknown> = {}) => ({ id: `x:${kind}:${JSON.stringify(extra)}`, kind, at, ...extra }) as ProgressEvent;
const NOW = new Date("2026-11-14T09:03:30.000Z");
const reading = [e("received"), e("reading_started", { reader: "primary", retry: false })];
const checking = [...reading, e("fallback_started", { reason: "quota" }), e("document_read", { reader: "fallback", sections: 4, lines: 11 }), e("checks_started", { sections: 4 })];
const saving = [...checking, e("consolidated", { adopted: 1, notes: 0 }), e("saving", { combined: false })];
const saved = [...saving, e("saved", { retailers: 4, lines: 11, needsAttention: 2, draftsSaved: 4, reader: "fallback" })];
const ask = (q: string, events: ProgressEvent[], lang: "hinglish" | "hi" | "en" = "en") => answerProgressQuestion(classifyQuestion(q), events, lang, NOW).text;

describe("understanding the question (D-127)", () => {
  it.each<[string, ProgressQuestion]>([
    ["How many shops have you identified?", "shops"],
    ["kitni dukaan mili?", "shops"],
    ["कितनी दुकानें मिलीं", "shops"],
    ["Is everything saved?", "saved"],
    ["kya save ho gaya", "saved"],
    ["सेव हुआ क्या", "saved"],
    ["What happens if a shop name is incorrect?", "wrong_name"],
    ["agar dukaan ka naam galat ho to?", "wrong_name"],
    ["Has it been approved?", "approved"],
    ["Why are you reading it another way?", "fallback"],
    ["How long will it take?", "time"],
    ["kitna time lagega", "time"],
    ["What's happening now?", "status"],
    ["kya ho raha hai", "status"],
    ["Raju ki quantity 30 kar do", "change"],
    ["how many items are there", "lines"],
    ["banana", "unknown"],
  ])("%s → %s", (q, kind) => expect(classifyQuestion(q)).toBe(kind));
});

describe("answers from what is stored (D-127)", () => {
  it("shops: not known while reading; the sections read and whether their products are still being checked", () => {
    expect(ask("How many shops have you identified?", reading)).toBe("I don't know yet — the slip is still being read. I'll tell you as soon as it is.");
    expect(ask("How many shops have you identified?", checking)).toBe("I've found 4 retailer sections. I'm still checking their product details.");
    expect(ask("How many shops have you identified?", saved)).toBe("I've found 4 retailer sections.");
  });

  it("saved: only a confirmed save is 'yes'; while saving, it says it will confirm; a failure says nothing was saved", () => {
    expect(ask("Is everything saved?", checking)).toMatch(/^Not yet/);
    expect(ask("Is everything saved?", saving)).toBe("The checks are complete, but I'm still saving the draft orders. I'll let you know once the save is confirmed.");
    expect(ask("Is everything saved?", saved)).toBe("Yes, your 4 draft orders are saved. Approving them is your decision, after you review.");
    expect(ask("Is everything saved?", [...reading, e("failed", { reason: "not_readable", canRetry: true })])).toMatch(/nothing was saved/);
  });

  it("the app's real rules: a doubtful shop name is flagged, never assigned; nothing is approved automatically; changes wait", () => {
    expect(ask("What happens if a shop name is incorrect?", reading)).toBe("I'll flag it for you to review rather than automatically assigning it to the wrong shop. You choose.");
    expect(ask("Has it been approved?", saved)).toBe("Nothing is ever approved automatically. I only save draft orders; you approve them after reviewing.");
    expect(ask("Raju ki quantity 30 kar do", checking, "hinglish")).toMatch(/^Ye badlav slip save hone ke baad kar sakte hain/);
  });

  it("why the backup reader, and the retry time when Gemini was busy", () => {
    expect(ask("Why another way?", checking)).toBe("The main reader had used up today's limit, so the slip was read another way. That's why you'll check every value.");
    expect(ask("Why another way?", reading)).toBe("The main reader is reading it; no other way was needed.");
    const waiting = [...reading, e("reading_waiting", { retryAt: "2026-11-14T09:04:00.000Z", reason: "busy" })];
    expect(ask("How long will it take?", waiting)).toMatch(/^It's been 3 minutes\. The reader was busy; I'll try again at .+\.$/);
  });

  it("what is happening: the narration's own words for the current state; Hindi and Hinglish too", () => {
    expect(ask("What's happening now?", checking)).toMatch(/shops|shop names/);
    expect(ask("कितनी दुकानें मिलीं", checking, "hi")).toBe("4 दुकानों के हिस्से मिले हैं। उनकी प्रोडक्ट जानकारी अभी जाँची जा रही है।");
    expect(ask("kitni dukaan mili", checking, "hinglish")).toBe("4 dukaanon ke section mile hain. Unki product details abhi check ho rahi hain.");
    expect(ask("banana", reading, "en")).toMatch(/^Sorry, I didn't catch that/);
  });

  it("no answer says anything is approved", () => {
    const all: ProgressQuestion[] = ["status", "shops", "lines", "saved", "approved", "fallback", "time", "wrong_name", "wrong_value", "change", "unknown"];
    for (const q of all) for (const lang of ["hinglish", "hi", "en"] as const) for (const events of [reading, checking, saving, saved]) {
      expect(answerProgressQuestion(q, events, lang, NOW).text).not.toMatch(/\b(?:is|are|has been|have been|were|was)\s+approved\b|approve ho gay|मंज़ूर हो ग/i);
    }
  });
});
