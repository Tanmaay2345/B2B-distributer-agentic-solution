import { describe, expect, it } from "vitest";
import { currentStage, documentStages, passedStages, type StageId, type StageState } from "./document-stages";
import type { ProgressEvent } from "./progress-events";

let t = 0;
const ev = <K extends ProgressEvent["kind"]>(kind: K, extra: Omit<Extract<ProgressEvent, { kind: K }>, "id" | "kind" | "at"> = {} as never) =>
  ({ id: `e${++t}`, kind, at: new Date(Date.UTC(2026, 10, 28, 6, 0, t)).toISOString(), ...extra }) as Extract<ProgressEvent, { kind: K }>;
const states = (s: ReturnType<typeof documentStages>) => Object.fromEntries(s.map((x) => [x.id, x.state])) as Record<StageId, StageState>;

const received = ev("received");
const start = ev("reading_started", { reader: "primary", retry: false });
const read = ev("document_read", { reader: "primary", sections: 1, lines: 3 });
const checks = ev("checks_started", { sections: 1 });
const retailer = ev("retailer_checked", { section: 0, name: "Sharma General Store", outcome: "known" });
const products = ev("products_checked", { section: 0, lines: 3, matched: 3, lookAlike: 0, outcome: "done" });
const combining = ev("consolidation_started");
const combined = ev("consolidated", { adopted: 2, notes: 0 });
const saving = ev("saving", { combined: false });
const saved = ev("saved", { retailers: 1, lines: 3, needsAttention: 1, draftsSaved: null, reader: "primary" });

describe("document stages (D-159): only real upload states and backend events", () => {
  it("nothing has happened: every stage waits; nothing is invented", () => {
    expect(new Set(Object.values(states(documentStages({}))))).toEqual(new Set(["waiting"]));
  });

  it("preparing, then uploading with the real fraction sent, then received only on the server's answer", () => {
    expect(states(documentStages({ upload: { phase: "preparing" } })).preparing).toBe("active");
    const up = documentStages({ upload: { phase: "uploading", fraction: 0.42 } });
    expect(states(up)).toMatchObject({ preparing: "done", uploading: "active", received: "waiting" });
    expect(up.find((x) => x.id === "uploading")?.detail).toBe("42% sent");
    expect(documentStages({ upload: { phase: "uploading", fraction: null } }).find((x) => x.id === "uploading")?.detail).toBeNull();
    expect(states(documentStages({ upload: { phase: "received" } }))).toMatchObject({ uploading: "done", received: "done", reading: "waiting" });
  });

  it("a failed upload is shown failed at its stage and nothing after it moves", () => {
    const s = documentStages({ upload: { phase: "failed", at: "uploading", message: "Network error" } });
    expect(states(s)).toMatchObject({ preparing: "done", uploading: "failed", received: "waiting", reading: "waiting" });
    expect(currentStage(s).id).toBe("uploading");
  });

  it("follows the job's steps: reading, the parallel checks, consolidation, then validation and saving together", () => {
    expect(states(documentStages({ events: [received, start] }))).toMatchObject({ received: "done", reading: "active", identifying: "waiting" });
    expect(states(documentStages({ events: [received, start, read] }))).toMatchObject({ reading: "done", identifying: "waiting" });
    const running = documentStages({ events: [received, start, read, checks, retailer] });
    expect(states(running)).toMatchObject({ identifying: "active", consolidating: "waiting" });
    expect(running.find((x) => x.id === "identifying")?.detail).toContain("side by side");
    expect(states(documentStages({ events: [received, start, read, checks, retailer, products, combining] }))).toMatchObject({ identifying: "done", consolidating: "active", validating: "waiting" });
    expect(states(documentStages({ events: [received, start, read, checks, retailer, products, combining, combined, saving] }))).toMatchObject({ consolidating: "done", validating: "active", saving: "active", complete: "waiting" });
    const done = documentStages({ events: [received, start, read, checks, retailer, products, combining, combined, saving, saved] });
    expect(new Set(Object.values(states(done)))).toEqual(new Set(["done"]));
    expect(done.find((x) => x.id === "validating")?.detail).toBe("1 detail needs your review");
    expect(passedStages(done)).toBe(9);
  });

  it("Gemini's combined save: checks happen inside the save, and consolidation is said to have no step of its own", () => {
    const s = documentStages({ events: [received, start, read, ev("saving", { combined: true })] });
    expect(states(s)).toMatchObject({ identifying: "active", consolidating: "skipped", validating: "active", saving: "active" });
    expect(s.find((x) => x.id === "consolidating")?.detail).toBe("Not a separate step for this reading");
  });

  it("a reading that fails stops at the running stage; later stages stay waiting", () => {
    const s = documentStages({ events: [received, start, ev("failed", { reason: "busy", canRetry: true })] });
    expect(states(s)).toMatchObject({ reading: "failed", identifying: "waiting", complete: "waiting" });
    expect(currentStage(s).detail).toContain("you can retry");
    const late = documentStages({ events: [received, start, read, checks, ev("failed", { reason: "interrupted", canRetry: true })] });
    expect(states(late)).toMatchObject({ reading: "done", identifying: "failed", consolidating: "waiting" });
  });

  it("a busy reader waiting to try again, the fallback reader and a retried step are said on their stage", () => {
    expect(documentStages({ events: [received, start, ev("reading_waiting", { retryAt: "2026-11-28T06:10:00Z", reason: "busy" })] }).find((x) => x.id === "reading")?.detail).toContain("Waiting to try again");
    expect(documentStages({ events: [received, ev("fallback_started", { reason: "quota" }), ev("reading_started", { reader: "fallback", retry: false })] }).find((x) => x.id === "reading")?.detail).toContain("another way");
    expect(documentStages({ events: [received, start, ev("step_retrying", { what: "reading", attempt: 2 })] }).find((x) => x.id === "reading")?.detail).toBe("Trying again (attempt 2)");
  });

  it("an older reading with only received/saving/saved recorded: no checks are invented", () => {
    const s = documentStages({ events: [received, ev("saving", { combined: true }), saved] });
    expect(states(s)).toMatchObject({ reading: "done", identifying: "done", consolidating: "skipped", complete: "done" });
    expect(s.find((x) => x.id === "reading")?.detail).toBe("Recorded only as part of the save");
  });

  it("current stage: the running one, else the last done", () => {
    expect(currentStage(documentStages({ events: [received, start] })).id).toBe("reading");
    expect(currentStage(documentStages({ events: [received] })).id).toBe("received");
    expect(passedStages(documentStages({ events: [received, start] }))).toBe(3);
  });
});
