import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { BatchService } from "../service";
import { REQUEST_CLAIM_BUDGET_MS } from "./runner";

/**
 * D-140: a run started by a request claims no new step after REQUEST_CLAIM_BUDGET_MS (125 s), so the request's
 * background work always ends inside the function's time limit (a claimed step runs to its end within its own limit:
 * at most 125 s + 170 s = 295 s) and is never cut off mid-step. What is left is picked up by the next status check (or
 * the scheduler). Offline: a fake Gemini that moves the clock as a slow reading would; a fake fallback reader.
 */
const f = (v: string) => ({ status: "present" as const, value: v, raw: v });
const none = { status: "missing" as const, value: null, raw: null };
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, 7]);

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "claim-budget-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Gemini that takes `seconds` (on the fake clock) and then fails as a timeout; a fallback reader that answers. */
function setup(seconds: number) {
  const calls = { gemini: 0, fallback: 0 };
  const extractor: Extractor = {
    provider: "gemini",
    model: "g",
    demo: false,
    extract: async () => {
      calls.gemini++;
      clock = new Date(clock.getTime() + seconds * 1000);
      throw new ExtractionError("Gemini did not answer in time", "provider_timeout");
    },
  };
  const fallbackDocumentReader = { ...readerFromExtractor({ provider: "google-cloud-vision", model: "v", demo: false, extract: async () => (calls.fallback++, structuredClone(SLIP)) }), kind: "ocr" as const };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor, fallbackDocumentReader, now: () => clock, sleep: async () => {}, documentJobs: true });
  return { s: service.forActor({ userId: "u", orgId: "org-a" }), calls };
}

describe("a request's run stops claiming at its budget (D-140)", () => {
  it("the budget is 125 s: a Gemini timeout at its 120 s limit still gets the fallback in the same request", async () => {
    expect(REQUEST_CLAIM_BUDGET_MS).toBe(125_000);
    const { s, calls } = setup(121);
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect(calls).toEqual({ gemini: 1, fallback: 1 });
  });

  it("a read that ran past the budget: the request claims nothing more; the next status check finishes the job, once", async () => {
    const { s, calls } = setup(170); // a read that used its whole step limit
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    // The request's work ended after the read: the fallback is due, not started, and nothing was cut off.
    const after = await s.view(b.id);
    expect(after.batch.status).toBe("extracting");
    expect(after.canRetryExtraction).toBe(false); // a reading moving on, not a stuck one
    const [job] = await s.jobs(b.id);
    expect(job.steps.map((st) => `${st.step}=${st.status}`)).toEqual(["read_document=succeeded", "fallback_read=pending"]);
    expect(calls).toEqual({ gemini: 1, fallback: 0 });
    // The next status check (GET /api/batches/:id → recoverJobs) is a new request with its own budget.
    expect(await s.recoverJobs(b.id)).toBeGreaterThan(0);
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect(calls).toEqual({ gemini: 1, fallback: 1 }); // Gemini is not asked again
    expect(await s.recoverJobs(b.id)).toBe(0);
  });
});
