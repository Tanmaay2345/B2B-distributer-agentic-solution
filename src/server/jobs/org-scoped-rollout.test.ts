import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { orgList, readerTestFaultOrgs, readerTestFaults } from "../extractors/test-faults";
import { CloudVisionOcr } from "../ocr/cloud-vision";
import { ocrDocumentReader } from "../ocr/ocr-reader";
import type { Extractor } from "../ports";
import { BatchService } from "../service";

/**
 * D-146: document jobs and test faults limited to listed organisations, so Production can turn them on for a synthetic
 * organisation first. Offline: Gemini is a counting fake, Cloud Vision the real adapter over a fake fetch.
 */
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, n]);
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const ANSWER: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
const VISION = { responses: [{ fullTextAnnotation: { text: "1) Raju General Store\nMaggi 4 pcs", pages: [{ width: 1000, height: 1400, blocks: [{ paragraphs: [{ words: [
  ...["1)", "Raju", "General", "Store"].map((t, i) => ({ boundingBox: { vertices: [{ x: 40 + i * 150, y: 60 }, { x: 170 + i * 150, y: 60 }, { x: 170 + i * 150, y: 88 }, { x: 40 + i * 150, y: 88 }] }, symbols: [...t].map((c) => ({ text: c })), confidence: 0.98 })),
  ...["Maggi", "4", "pcs"].map((t, i) => ({ boundingBox: { vertices: [{ x: 40 + i * 150, y: 110 }, { x: 170 + i * 150, y: 110 }, { x: 170 + i * 150, y: 138 }, { x: 40 + i * 150, y: 138 }] }, symbols: [...t].map((c) => ({ text: c })), confidence: 0.98 })),
] }] }] }] } }] };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "org-rollout-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(opts: { jobOrgs?: string[]; faultOrgs?: string[] }) {
  const gemini = { calls: 0 };
  const extractor: Extractor = { provider: "gemini", model: "gemini-3.6-flash", demo: false, extract: async () => (gemini.calls++, structuredClone(ANSWER)) };
  const vision = { calls: 0 };
  const fetch = (async () => (vision.calls++, new Response(JSON.stringify(VISION), { status: 200, headers: { "content-type": "application/json" } }))) as unknown as typeof globalThis.fetch;
  const service = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor,
    fallbackDocumentReader: ocrDocumentReader(new CloudVisionOcr({ apiKey: "fake-vision-key-0000", fetch, sleep: async () => {} })),
    now: () => new Date("2026-11-15T09:00:00.000Z"),
    sleep: async () => {},
    documentJobs: true,
    documentJobsOrgs: opts.jobOrgs ? new Set(opts.jobOrgs) : null,
    readerTestFaults: opts.faultOrgs !== undefined,
    readerTestFaultOrgs: opts.faultOrgs ? new Set(opts.faultOrgs) : null,
  });
  const actor = (orgId: string) => service.forActor({ userId: `u-${orgId}`, orgId });
  const read = async (orgId: string, name: string, n: number) => {
    const s = actor(orgId);
    const b = await s.upload({ bytes: PNG(n), originalName: name });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    return { view: await s.view(b.id), jobs: await s.jobs(b.id) };
  };
  return { service, read, gemini, vision };
}

describe("DOCUMENT_JOBS_ORGS (D-146)", () => {
  it("unset: every organisation reads through jobs (D-117 unchanged)", async () => {
    const { service, read } = setup({});
    expect(service.jobsEnabledFor("org-a") && service.jobsEnabledFor("org-b")).toBe(true);
    expect((await read("org-b", "slip.png", 1)).jobs).toHaveLength(1);
  });

  it("set: the listed organisation reads through a job; another reads inline, with no job, exactly as with jobs off", async () => {
    const { service, read, gemini } = setup({ jobOrgs: ["org-synthetic"] });
    expect(service.documentJobsEnabled).toBe(true); // the scheduler, health and metrics stay on
    expect(service.jobsEnabledFor("org-synthetic")).toBe(true);
    expect(service.jobsEnabledFor("org-customer")).toBe(false);
    const synthetic = await read("org-synthetic", "slip.png", 1);
    const customer = await read("org-customer", "slip.png", 2);
    expect(synthetic.jobs).toHaveLength(1);
    expect(customer.jobs).toHaveLength(0);
    expect(synthetic.view.batch.status).toBe("in_review");
    expect(customer.view.batch.status).toBe("in_review");
    expect(gemini.calls).toBe(2);
  });

  it("starting a reading returns its job id for the Retailer page (null on the inline path) (2026-11-15)", async () => {
    const { service } = setup({ jobOrgs: ["org-synthetic"] });
    for (const [org, expectJob] of [["org-synthetic", true], ["org-customer", false]] as const) {
      const s = service.forActor({ userId: `u-${org}`, orgId: org });
      const b = await s.upload({ bytes: PNG(org.length + 40), originalName: "slip.png" });
      const started = await s.startReading(b.id, { allowPaid: true });
      if (expectJob) expect(started.jobId).toBe((await s.jobs(b.id))[0].id);
      else expect(started.jobId).toBeNull();
      await started.finish();
    }
  });

  it("an organisation reading inline still gets the immediate Cloud Vision fallback (D-139) while others use jobs", async () => {
    const { read, gemini, vision } = setup({ jobOrgs: ["org-synthetic"], faultOrgs: ["org-customer-test"] });
    const r = await read("org-customer-test", "s02__fail_gemini_503__.png", 3);
    expect(r.jobs).toHaveLength(0);
    expect(gemini.calls).toBe(0); // injected: Gemini never called
    expect(vision.calls).toBe(1);
    expect(r.view.batch.status).toBe("in_review");
  });
});

describe("READER_TEST_FAULTS_ORGS (D-146)", () => {
  it("markers act only on the listed organisation's documents; another organisation's marked file is read normally", async () => {
    const { read, gemini, vision } = setup({ jobOrgs: ["org-synthetic"], faultOrgs: ["org-synthetic"] });
    const listed = await read("org-synthetic", "s02__fail_gemini_503__.png", 4);
    expect(gemini.calls).toBe(0);
    expect(vision.calls).toBe(1); // the job's fallback read
    expect(listed.view.batch.status).toBe("in_review");
    await read("org-customer", "s02__fail_gemini_503__.png", 5);
    expect(gemini.calls).toBe(1); // read by Gemini for real: no fault for an unlisted organisation
    expect(vision.calls).toBe(1);
  });

  const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
  it("Production: on only with the organisation list; without it refused, as before", () => {
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on", VERCEL_ENV: "production" }))).toBe(false);
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on", VERCEL_ENV: "production", READER_TEST_FAULTS_ORGS: " , " }))).toBe(false);
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on", VERCEL_ENV: "production", READER_TEST_FAULTS_ORGS: "org-synthetic" }))).toBe(true);
    expect(readerTestFaults(env({ VERCEL_ENV: "production", READER_TEST_FAULTS_ORGS: "org-synthetic" }))).toBe(false);
    expect([...readerTestFaultOrgs(env({ READER_TEST_FAULTS_ORGS: " a , b ,," }))!]).toEqual(["a", "b"]);
    expect(orgList(undefined)).toBeNull();
  });
});
