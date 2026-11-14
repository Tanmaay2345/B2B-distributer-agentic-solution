import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { GeminiExtractor, GEMINI_MAX_ATTEMPTS, type GeminiClient } from "../extractors/gemini";
import { CloudVisionOcr } from "../ocr/cloud-vision";
import { ocrDocumentReader } from "../ocr/ocr-reader";
import { BatchService } from "../service";

/**
 * D-137 (MVP immediate fallback): Gemini is the reader; on a temporary failure Cloud Vision reads the same document AT
 * ONCE, in the same job. Both adapters are the real ones — the real Gemini SDK over a scripted fake network and the real
 * Cloud Vision adapter over a fake fetch — inside real document jobs. No request leaves the machine; the keys below are
 * not credentials; every document and name is synthetic.
 */
const GEMINI_KEY = "fake-gemini-key-0000";
const VISION_KEY = "fake-vision-key-0000";
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, n]);
const f = (value: string) => ({ status: "present", value, raw: value });
const none = { status: "missing", value: null, raw: null };
const GEMINI_ANSWER = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const geminiOk = () => json({ id: "v1_ok", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(GEMINI_ANSWER) }] }], usage: { total_input_tokens: 1600, total_output_tokens: 1500, total_thought_tokens: 700, total_tokens: 3800 } });
const gemini503 = () => json({ error: { code: 503, status: "UNAVAILABLE", message: "The model is overloaded." } }, 503);
const gemini401 = () => json({ error: { code: 401, status: "UNAUTHENTICATED", message: "API key not valid." } }, 401);
const gemini429 = (retryAfter: string) => json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "busy" } }, 429, { "retry-after": retryAfter });

/** Cloud Vision words on a page, one line per string; `~` after a word marks low confidence. */
function visionAnswer(lines: string[]) {
  const words = lines.flatMap((line, i) => {
    let x = 40;
    return line.split(" ").map((token) => {
      const low = token.endsWith("~");
      const text = low ? token.slice(0, -1) : token;
      const w = 14 * text.length;
      const y = 60 + i * 50;
      const v = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + 28 }, { x, y: y + 28 }];
      x += w + 18;
      return { boundingBox: { vertices: v }, symbols: [...text].map((c) => ({ text: c })), confidence: low ? 0.41 : 0.98 };
    });
  });
  return { responses: [{ fullTextAnnotation: { text: lines.join("\n"), pages: [{ width: 1000, height: 1400, blocks: [{ paragraphs: [{ words }] }] }] } }] };
}
const SLIP = ["1) Raju General Store", "Maggi Masala 70g - 40 pcs", "Parle-G 100g x 24", "2) Patel Kirana", "Tata Salt 10 pcs"];

let dir: string;
let clock: Date;
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "immediate-fallback-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

type Reply = () => Response | Promise<Response>;
/**
 * A service with the real Gemini adapter (real SDK, scripted network) and the real Cloud Vision adapter (fake fetch).
 * `gemini: "hang"` makes Gemini never answer, so its own time limit (shortened here) ends the read.
 */
function setup(o: { gemini: Reply[] | "hang"; vision?: Reply[]; jobs?: boolean; testFaults?: boolean }) {
  const geminiSeen: string[] = [];
  const sleeps: number[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    geminiSeen.push(String(input instanceof Request ? input.url : input));
    const next = (o.gemini as Reply[]).shift();
    if (!next) throw new Error("unexpected extra Gemini request");
    return next();
  });
  const client: GeminiClient = o.gemini === "hang" ? { interactions: { create: () => new Promise(() => {}) } } : (new GoogleGenAI({ apiKey: GEMINI_KEY }) as unknown as GeminiClient);
  const gemini = new GeminiExtractor({ apiKey: GEMINI_KEY, client, model: "gemini-3.6-flash", sleep: async (ms) => void sleeps.push(ms), random: () => 0.5, timeoutMs: o.gemini === "hang" ? 50 : undefined });
  const visionSent: string[] = [];
  const visionReplies = [...(o.vision ?? [])];
  const visionFetch = (async (url: string | URL | Request) => {
    visionSent.push(String(url));
    const next = visionReplies.shift();
    if (!next) throw new Error("unexpected extra Cloud Vision request");
    return next();
  }) as unknown as typeof fetch;
  const ocr = new CloudVisionOcr({ apiKey: VISION_KEY, fetch: visionFetch, sleep: async (ms) => void sleeps.push(ms) });
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: gemini, fallbackDocumentReader: ocrDocumentReader(ocr), now: () => clock, sleep: async () => {}, documentJobs: o.jobs ?? true, readerTestFaults: o.testFaults });
  const s = service.forActor({ userId: "anita", orgId: "org-a" });
  return { service, s, repo, geminiSeen, visionSent, sleeps };
}

async function readOnce(s: ReturnType<BatchService["forActor"]>, bytes: Uint8Array = PNG(1), name = "slip.png") {
  const b = await s.upload({ bytes, originalName: name });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  return b.id;
}
const understood = async (s: ReturnType<BatchService["forActor"]>, id: string) => ((await s.audit(id)) as { action: string; after?: Record<string, unknown> }[]).filter((e) => e.action === "document_understood");
const alerts = () => (errors.mock.calls as unknown[][]).map((c) => String(c[0])).filter((m: string) => m.startsWith("ALERT document-jobs provider_config"));

async function pdfOf(pages: number): Promise<Uint8Array<ArrayBuffer>> {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return new Uint8Array(await doc.save());
}

describe("D-137: Gemini first, Cloud Vision at once on a temporary failure", () => {
  it("1. Gemini succeeds: Cloud Vision is never called", async () => {
    const { s, geminiSeen, visionSent } = setup({ gemini: [geminiOk] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction).toMatchObject({ provider: "gemini" });
    expect(view.batch.extraction!.fallbackFrom).toBeUndefined();
    expect(geminiSeen).toHaveLength(1);
    expect(visionSent).toHaveLength(0);
    expect((await s.jobs(id))[0].path).toBe("primary");
  });

  it("2. Gemini 503: after Gemini's own bounded retries, Cloud Vision reads at once — no 4-minute wait, same job, why recorded", async () => {
    const t0 = clock.getTime();
    const { s, geminiSeen, visionSent, sleeps } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review"); // read in the same run
    expect(geminiSeen).toHaveLength(GEMINI_MAX_ATTEMPTS);
    expect(visionSent).toHaveLength(1);
    expect(sleeps.every((ms) => ms < 10_000)).toBe(true); // only Gemini's short backoffs
    expect(clock.getTime()).toBe(t0); // nothing scheduled for later
    expect(view.batch.extraction).toMatchObject({ provider: "google-cloud-vision", fallbackFrom: { provider: "gemini", model: "gemini-3.6-flash", category: "provider_unavailable" } });
    const jobs = await s.jobs(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].path).toBe("fallback");
    expect(jobs[0].steps.some((st) => st.stepKey === "delayed")).toBe(false);
    // Provenance: who read it, why the fallback, every request with its provider, duration, validation, cost.
    const [event] = await understood(s, id);
    const reading = event.after!.reading as { provider: string; fallbackFrom: { category: string }; attempts: { provider: string; outcome: string; units?: number | null }[]; validation: { outcome: string }; cost: { usd: number } | null; durationSeconds: number | null };
    expect(reading.provider).toBe("google-cloud-vision");
    expect(reading.fallbackFrom.category).toBe("provider_unavailable");
    expect(reading.attempts.map((a) => [a.provider, a.outcome])).toEqual([["gemini", "error"], ["gemini", "error"], ["gemini", "error"], ["google-cloud-vision", "answered"]]);
    expect(reading.attempts.at(-1)!.units).toBe(1);
    expect(reading.validation.outcome).toBe("accepted");
    expect(reading.cost).toMatchObject({ usd: 0.0015 }); // 1 page at $1.50 per 1,000 (list price; the monthly free 1,000 not applied)
    expect(JSON.stringify(await s.audit(id))).not.toMatch(new RegExp(`${GEMINI_KEY}|${VISION_KEY}`));
  });

  it("3. Gemini times out: the fallback reads", async () => {
    const { s, visionSent } = setup({ gemini: "hang", vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction!.fallbackFrom).toMatchObject({ category: "provider_timeout" });
    expect(visionSent).toHaveLength(1);
  });

  describe("4. Gemini 429", () => {
    it("a short Retry-After is waited for exactly, and Gemini's answer is used: no fallback", async () => {
      const { s, geminiSeen, visionSent, sleeps } = setup({ gemini: [() => gemini429("7"), geminiOk] });
      const id = await readOnce(s);
      expect((await s.view(id)).batch.extraction).toMatchObject({ provider: "gemini" });
      expect(sleeps).toEqual([7_000]);
      expect(geminiSeen).toHaveLength(2);
      expect(visionSent).toHaveLength(0);
    });

    it("still limited after the allowed requests: one switch to the fallback, never more requests", async () => {
      const { s, geminiSeen, visionSent } = setup({ gemini: [() => gemini429("5"), () => gemini429("5"), () => gemini429("5")], vision: [() => json(visionAnswer(SLIP))] });
      const id = await readOnce(s);
      expect((await s.view(id)).batch.extraction!.fallbackFrom).toMatchObject({ category: "rate_limited" });
      expect(geminiSeen).toHaveLength(GEMINI_MAX_ATTEMPTS);
      expect(visionSent).toHaveLength(1);
    });

    it("a wait longer than an hour is a used-up quota: no Gemini retry, the fallback at once", async () => {
      const { s, geminiSeen, visionSent, sleeps } = setup({ gemini: [() => gemini429("7200")], vision: [() => json(visionAnswer(SLIP))] });
      const id = await readOnce(s);
      expect((await s.view(id)).batch.extraction!.fallbackFrom).toMatchObject({ category: "quota_exhausted" });
      expect(geminiSeen).toHaveLength(1);
      expect(sleeps).toEqual([]);
      expect(visionSent).toHaveLength(1);
    });
  });

  it("5. invalid Gemini credentials: one request, no retry, no fallback; a configuration alert is raised", async () => {
    const { service, s, geminiSeen, visionSent } = setup({ gemini: [gemini401] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/credentials/);
    expect(geminiSeen).toHaveLength(1);
    expect(visionSent).toHaveLength(0);
    expect(alerts()).toEqual(["ALERT document-jobs provider_config gemini credentials"]);
    expect((await service.jobMetrics()).alerts).toEqual(expect.arrayContaining([expect.stringMatching(/^provider config: 1 reading/)]));
    expect(JSON.stringify(errors.mock.calls)).not.toContain(GEMINI_KEY);
  });

  it("6. Cloud Vision's result goes through the same validation as Gemini's: unclear values are blocking issues, the backup is said", async () => {
    const { s } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(["1) Raju General Store", "Maggi~ Masala 70g - 40 pcs", "Sugar 5 kg"]))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    const codes = view.issues.map((i) => [i.code, i.severity]);
    expect(codes).toEqual(expect.arrayContaining([["READ_BY_BACKUP_READER", "warning"]]));
    expect(view.issues.filter((i) => i.severity === "blocking").length).toBeGreaterThan(0); // low confidence and "5 kg" stay unclear
    const [maggi, sugar] = view.batch.review!.rows;
    expect(maggi.productName).toMatchObject({ status: "unclear", value: null }); // read with low confidence: kept, not guessed
    expect(maggi.quantity).toMatchObject({ status: "present", value: 40 });
    expect(sugar.quantity).toMatchObject({ status: "unclear", value: null }); // "5 kg" is a weight, not a count: not filled in
  });

  it("7. both readers fail: the document is failed, the message names both, and a manual retry works", async () => {
    const { s, visionSent } = setup({ gemini: [gemini503, gemini503, gemini503, geminiOk], vision: [() => json({ error: { code: 503, status: "UNAVAILABLE", message: "x" } }, 503), () => json({ error: { code: 503, status: "UNAVAILABLE", message: "x" } }, 503)] });
    const id = await readOnce(s);
    const failed = await s.view(id);
    expect(failed.batch.status).toBe("extraction_failed");
    expect(failed.batch.extraction!.error).toMatch(/^Gemini was not available \(provider unavailable\) and the backup reader \(Cloud Vision\) could not read it either: /);
    expect(failed.canRetryExtraction).toBe(true);
    expect(failed.orders).toEqual([]);
    expect(visionSent).toHaveLength(2); // its own bounded retry, no more
    await (await s.startReading(id, { allowPaid: true })).finish(); // the person retries; Gemini is back
    const retried = await s.view(id);
    expect(retried.batch.status).toBe("in_review");
    expect(retried.batch.extraction).toMatchObject({ provider: "gemini" });
  });

  it("8. switching readers creates no duplicates: one job path, one extraction, one save, nothing more on further runs", async () => {
    const { service, s, repo } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    await Promise.all([service.dispatchJobs("scheduler"), service.dispatchJobs("scheduler"), s.recoverJobs(id)]);
    expect(await understood(s, id)).toHaveLength(1);
    expect(await repo.getExtraction(id)).toMatchObject({ provider: "google-cloud-vision" });
    const jobs = await s.jobs(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].steps.filter((st) => st.step === "save_reading")).toHaveLength(1);
    expect(jobs[0].steps.filter((st) => st.step === "fallback_read")).toHaveLength(1);
    const view = await s.view(id);
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store", "Patel Kirana"]);
    expect(view.batch.review!.rows).toHaveLength(3);
    expect(view.orders).toEqual([]);
  });

  it("9. ambiguity stays for the person: a line without a retailer stays unassigned, nothing is assigned or filled by guess", async () => {
    const { s } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(["Tata Salt 10 pcs", "1) Raju General Store", "Maggi Masala 70g - 40 pcs"]))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    const [unassigned, assigned] = [view.batch.review!.rows.filter((r) => r.groupId === null), view.batch.review!.rows.filter((r) => r.groupId !== null)];
    expect(unassigned.map((r) => r.productName.value)).toEqual(["Tata Salt"]);
    expect(assigned.map((r) => r.productName.value)).toEqual(["Maggi Masala 70g"]);
    expect(view.issues).toEqual(expect.arrayContaining([expect.objectContaining({ severity: "blocking" })]));
    await expect(s.confirm(id, view.batch.revision)).rejects.toThrow(); // cannot be approved until a person places it
    expect((await s.view(id)).orders).toEqual([]);
  });

  it("10–11. a PDF over Cloud Vision's 5 pages: refused clearly and whole, nothing sent to it, no page skipped, nothing saved", async () => {
    const { s, visionSent } = setup({ gemini: [gemini503, gemini503, gemini503] });
    const id = await readOnce(s, await pdfOf(6), "order.pdf");
    const view = await s.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/This PDF has 6 pages; the backup reader \(Cloud Vision\) reads at most 5, so it was not read rather than read in part/);
    expect(visionSent).toHaveLength(0);
    expect(view.batch.review).toBeFalsy();
    expect(view.canRetryExtraction).toBe(true);
  });

  it("10–11. a 3-page PDF is sent with exactly its 3 pages; an answer for fewer pages is refused, not saved", async () => {
    const { s, visionSent } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json({ responses: [{ responses: [visionAnswer(SLIP).responses[0]] }] })] });
    const id = await readOnce(s, await pdfOf(3), "order.pdf");
    expect(visionSent).toHaveLength(1);
    const view = await s.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/returned 1 of this PDF's 3 pages, so nothing was saved/);
    expect(view.batch.review).toBeFalsy();
  });

  it("12. human approval is still required: a fallback reading creates no draft order until a person approves", async () => {
    const { s } = setup({ gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.orders).toEqual([]);
    expect(view.batch.population ?? null).toBeNull();
    expect((await s.orders()).orders).toEqual([]);
  });
});

/**
 * D-139: the same immediate fallback on the INLINE path — document jobs off, as in Production today. Before D-139 a
 * configured Cloud Vision reader was silently never used there (Gemini 503 → failed, Vision called 0 times).
 */
describe("D-139: the immediate fallback without document jobs (the inline path)", () => {
  it("Gemini 503: Cloud Vision reads at once in the same reading; one save; provenance and cost of both providers", async () => {
    const { s, geminiSeen, visionSent, repo } = setup({ jobs: false, gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction).toMatchObject({ provider: "google-cloud-vision", fallbackFrom: { provider: "gemini", category: "provider_unavailable" } });
    expect(geminiSeen).toHaveLength(GEMINI_MAX_ATTEMPTS);
    expect(visionSent).toHaveLength(1);
    expect(await s.jobs(id)).toEqual([]); // no job: the inline path
    expect(view.issues.map((i) => i.code)).toContain("READ_BY_BACKUP_READER");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store", "Patel Kirana"]);
    const events = await understood(s, id);
    expect(events).toHaveLength(1);
    const reading = events[0].after!.reading as { attempts: { provider: string; outcome: string }[]; cost: { usd: number } | null; validation: { outcome: string } };
    expect(reading.attempts.map((a) => [a.provider, a.outcome])).toEqual([["gemini", "error"], ["gemini", "error"], ["gemini", "error"], ["google-cloud-vision", "answered"]]);
    expect(reading.validation.outcome).toBe("accepted");
    expect(reading.cost).toMatchObject({ usd: 0.0015 });
    expect(await repo.getExtraction(id)).toMatchObject({ provider: "google-cloud-vision" });
    expect(view.orders).toEqual([]);
  });

  it("Gemini succeeds: Cloud Vision is never called", async () => {
    const { s, visionSent } = setup({ jobs: false, gemini: [geminiOk] });
    const id = await readOnce(s);
    expect((await s.view(id)).batch.extraction).toMatchObject({ provider: "gemini" });
    expect(visionSent).toHaveLength(0);
  });

  it("invalid credentials: no fallback, one alert line", async () => {
    const { s, visionSent } = setup({ jobs: false, gemini: [gemini401] });
    const id = await readOnce(s);
    expect((await s.view(id)).batch.status).toBe("extraction_failed");
    expect(visionSent).toHaveLength(0);
    expect(alerts()).toEqual(["ALERT document-jobs provider_config gemini credentials"]);
  });

  it("a PDF over 5 pages: refused whole, nothing sent to Cloud Vision, both reasons stated", async () => {
    const { s, visionSent } = setup({ jobs: false, gemini: [gemini503, gemini503, gemini503] });
    const id = await readOnce(s, await pdfOf(6), "order.pdf");
    const view = await s.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/6 pages; the backup reader \(Cloud Vision\) reads at most 5/);
    expect(visionSent).toHaveLength(0);
    expect(view.canRetryExtraction).toBe(true);
  });

  it("the Preview test switch fails only the primary: Gemini is not called, Cloud Vision reads for real", async () => {
    const { s, geminiSeen, visionSent } = setup({ jobs: false, testFaults: true, gemini: [], vision: [() => json(visionAnswer(SLIP))] });
    const id = await readOnce(s, PNG(9), "slip__fail_gemini_503__.png");
    expect((await s.view(id)).batch.extraction).toMatchObject({ provider: "google-cloud-vision", fallbackFrom: { category: "provider_unavailable" } });
    expect(geminiSeen).toHaveLength(0);
    expect(visionSent).toHaveLength(1);
  });

  it("with document jobs on, the job's own step is the only fallback: Cloud Vision is called once, not twice", async () => {
    const { s, visionSent } = setup({ jobs: true, gemini: [gemini503, gemini503, gemini503], vision: [() => json(visionAnswer(SLIP)), () => json(visionAnswer(SLIP))] });
    const id = await readOnce(s);
    expect((await s.view(id)).batch.status).toBe("in_review");
    expect(visionSent).toHaveLength(1);
    expect((await s.jobs(id))[0].path).toBe("fallback");
  });
});
