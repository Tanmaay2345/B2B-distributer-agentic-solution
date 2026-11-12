import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { GeminiExtractor, type GeminiClient } from "./extractors/gemini";
import type { Extractor } from "./ports";
import { BatchService } from "./service";

/**
 * D-114: each reading keeps, in its audit trail, every request it sent (status, wait, timing, tokens) and the model
 * that really answered; and every reader's answer passes the same validation in the service before anything is saved.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const OUTPUT: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reading-attempts-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
const service = (extractor: Extractor) => new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor });
const answered = (model: string) => ({ status: "completed", output_text: JSON.stringify(OUTPUT), model, usage: { total_input_tokens: 1900, total_output_tokens: 4200, total_tokens: 6100 } });
const busy = () => Object.assign(new Error('{"error":{"code":503,"status":"UNAVAILABLE","message":"high demand"}}'), { status: 503, error: { error: { code: 503, status: "UNAVAILABLE", message: "high demand" } } });

async function readOnce(extractor: Extractor, n = 0) {
  const a = service(extractor).forActor(ANITA);
  const b = await a.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await a.runExtraction(b.id);
  return { a, id: b.id, events: (await a.audit(b.id)) as { action: string; after: Record<string, unknown> | null }[] };
}

describe("every request of a reading is in the audit trail (D-114)", () => {
  it("a 503 then an answer: both requests, the wait, the model asked for and the one that answered, with tokens", async () => {
    let calls = 0;
    const client = { interactions: { create: async () => (++calls === 1 ? Promise.reject(busy()) : answered("gemini-3.6-flash")) } } as unknown as GeminiClient;
    const { a, id, events } = await readOnce(new GeminiExtractor({ apiKey: "test-key", model: "gemini-3.5-flash", client, sleep: async () => {}, random: () => 0.5 }));
    expect((await a.view(id)).batch.status).toBe("in_review");
    const reading = events.find((e) => e.action === "document_understood")!.after!.reading as { model: string; servedModel: string; attempts: Record<string, unknown>[] };
    expect(reading.model).toBe("gemini-3.5-flash");
    expect(reading.servedModel).toBe("gemini-3.6-flash"); // the retired alias was routed to another model, and the audit says so
    expect(reading.attempts).toMatchObject([
      { n: 1, outcome: "error", httpStatus: 503, providerStatus: "UNAVAILABLE", waitSeconds: 4, stopReason: null, tokens: null },
      { n: 2, outcome: "answered", httpStatus: null, servedModel: "gemini-3.6-flash", tokens: { inputTokens: 1900, outputTokens: 4200, totalTokens: 6100 } },
    ]);
    expect(JSON.stringify(events)).not.toContain("test-key");
    expect(JSON.stringify(reading)).not.toContain("high demand"); // codes only, never the provider's message text
  });

  it("a permanent error (401) is one request, not retried, and recorded as such; nothing is saved", async () => {
    const create = vi.fn(async () => Promise.reject(Object.assign(new Error("denied"), { status: 401, error: { error: { code: 401, status: "UNAUTHENTICATED", message: "bad key test-key" } } })));
    const { a, id, events } = await readOnce(new GeminiExtractor({ apiKey: "test-key", client: { interactions: { create } } as unknown as GeminiClient, sleep: async () => {} }));
    expect(create).toHaveBeenCalledTimes(1);
    const view = await a.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.review).toBeNull();
    const after = events.find((e) => e.action === "extraction_failed")!.after as { attempts: { httpStatus: number; stopReason: string }[] };
    expect(after.attempts).toEqual([expect.objectContaining({ httpStatus: 401, stopReason: "not a transient error" })]);
    expect(JSON.stringify(events)).not.toContain("test-key");
  });

  it("two readings at the same time keep their own attempts", async () => {
    let gate!: () => void;
    const opened = new Promise<void>((r) => (gate = r));
    let n = 0;
    const client = {
      interactions: {
        create: async () => {
          const mine = ++n;
          if (mine === 1) {
            await opened; // the first reading is still waiting while the second fails and retries
            return answered("gemini-3.6-flash");
          }
          if (mine === 2) throw busy();
          return answered("gemini-3.6-flash");
        },
      },
    } as unknown as GeminiClient;
    const extractor = new GeminiExtractor({ apiKey: "k", client, sleep: async () => {} });
    const s = service(extractor).forActor(ANITA);
    const one = await s.upload({ bytes: PNG(1), originalName: "one.png" });
    const two = await s.upload({ bytes: PNG(2), originalName: "two.png" });
    const first = s.runExtraction(one.id);
    await new Promise((r) => setTimeout(r, 20));
    await s.runExtraction(two.id);
    gate();
    await first;
    const attemptsOf = async (id: string) => ((await s.audit(id)) as { action: string; after: { reading?: { attempts: unknown[] } } }[]).find((e) => e.action === "document_understood")!.after.reading!.attempts.length;
    expect(await attemptsOf(one.id)).toBe(1);
    expect(await attemptsOf(two.id)).toBe(2);
  });
});

describe("every reader's answer passes the same validation in the service (D-114)", () => {
  it("a reader that returns malformed data: rejected, nothing saved, document can be retried or entered manually", async () => {
    const sloppy: Extractor = { provider: "other-reader", model: "x-1", demo: false, extract: async () => ({ is_sales_document: true, retailer_groups: [{ retailer_name: "Raju" }] }) as unknown as ExtractionOutput };
    const { a, id, events } = await readOnce(sloppy);
    const view = await a.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.review).toBeNull();
    expect(view.batch.extraction!.error).toMatch(/other-reader reading did not match the expected structure\. Nothing was saved/);
    expect(view.canRetryExtraction).toBe(true);
    expect(view.orders).toEqual([]);
    expect(events.find((e) => e.action === "extraction_failed")!.after).toMatchObject({ provider: "other-reader", model: "x-1", attempts: [] });
  });

  it("a valid answer from any reader is saved as before", async () => {
    const plain: Extractor = { provider: "other-reader", model: "x-1", demo: false, extract: async () => OUTPUT };
    const { a, id } = await readOnce(plain);
    const view = await a.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store"]);
    expect(view.orders).toEqual([]); // reading never approves or populates
  });
});
