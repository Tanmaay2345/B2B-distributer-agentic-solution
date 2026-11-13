import { describe, expect, it } from "vitest";
import { JOB_POLICY_VERSION, newStep, type DocumentJob } from "./jobs";
import { progressEvents, reasonOf, timelineStage, unseenEvents } from "./progress-events";
import type { Batch } from "./types";

/** D-124: the progress-event builder, pure. */
const NOW = new Date("2026-11-13T09:00:00.000Z");
const batch = (over: Partial<Batch> = {}): Batch =>
  ({
    id: "b1",
    status: "extracting",
    createdAt: "2026-11-13T08:59:00.000Z",
    updatedAt: "2026-11-13T09:00:00.000Z",
    revision: 1,
    document: { storageKey: "k", originalName: "slip.png", mimeType: "image/png", sizeBytes: 9, sha256: "x" },
    extraction: { provider: "test", model: null, demo: false, completedAt: null, error: null, claimId: "claim-2", progress: { stage: "reading", at: "2026-11-13T09:00:01.000Z", since: "2026-11-13T09:00:00.000Z" } },
    ...over,
  }) as unknown as Batch;
const job = (claim: string): DocumentJob => ({ id: `job-${claim}`, orgId: "o", batchId: "b1", status: "running", failureCategory: null, batchClaimId: claim, createdBy: "u", runnerScope: "default", path: "primary", createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), quotaContext: { demo: false, userId: "u", clientKey: "user:u", networkKey: null }, policyVersion: JOB_POLICY_VERSION });
const runningRead = (claim: string) => {
  const s = newStep(`job-${claim}`, "o", "read_document", 1, `step-${claim}`, NOW);
  return { ...s, status: "running" as const, attempt: 1, startedAt: NOW.toISOString(), history: [{ attempt: 1, claimId: "c", startedAt: NOW.toISOString(), endedAt: null, outcome: null, detail: null }] };
};

describe("progress events (D-124)", () => {
  it("ids come from the reading and its steps, never from when they are looked at", () => {
    const input = { batch: batch(), job: { job: job("claim-2"), steps: [runningRead("claim-2")] } };
    const a = progressEvents(input);
    const b = progressEvents(structuredClone(input));
    expect(a.map((e) => e.id)).toEqual(b.map((e) => e.id));
    expect(a.map((e) => e.id)).toEqual(["b1:claim-2:received", "b1:claim-2:step-claim-2:started"]);
  });

  it("a job of an older reading (another claim) is ignored: its steps are not this reading's progress", () => {
    const events = progressEvents({ batch: batch(), job: { job: job("claim-1"), steps: [runningRead("claim-1")] } });
    expect(events.map((e) => e.kind)).toEqual(["received", "reading_started"]); // from the recorded stage instead
    expect(events.some((e) => e.id.includes("claim-1"))).toBe(false);
  });

  it("unseen events are the ones not announced yet, in order", () => {
    const events = progressEvents({ batch: batch({ status: "in_review", extraction: { provider: "t", model: null, demo: false, completedAt: NOW.toISOString(), error: null, claimId: "claim-2" } }) });
    expect(events.map((e) => e.kind)).toEqual(["received", "saving", "saved"]);
    expect(unseenEvents(events, new Set([events[0].id])).map((e) => e.kind)).toEqual(["saving", "saved"]);
    expect(unseenEvents(events, new Set(events.map((e) => e.id)))).toEqual([]);
  });

  it("a cancelled reading ends cancelled, never saved", () => {
    expect(progressEvents({ batch: batch({ status: "cancelled" }) }).map((e) => e.kind)).toEqual(["received", "reading_started", "cancelled"]);
  });

  it("failure categories in plain reasons; the bar's stage from what is stored", () => {
    expect(["provider_unavailable", "network", "rate_limited"].map(reasonOf)).toEqual(["busy", "busy", "busy"]);
    expect([reasonOf("quota_exhausted"), reasonOf("malformed_output"), reasonOf("not_a_sales_document"), reasonOf("limit_refused"), reasonOf(undefined)]).toEqual(["quota", "not_readable", "not_a_sales_document", "limits", "other"]);
    expect(timelineStage([])).toBe("received");
    expect(timelineStage(progressEvents({ batch: batch() }))).toBe("reading");
  });
});
