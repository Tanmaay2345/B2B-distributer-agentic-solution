import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { createExtractor, createInterpreter } from "./container";
import { GeminiExtractor, type GeminiClient } from "./extractors/gemini";
import { ExtractionError } from "./ports";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";
import { InterpreterError } from "./voice/ports";

/**
 * When Gemini is unavailable (D-047/D-048): a reading fails cleanly with an actionable message and
 * the document stays recoverable (retry or manual entry); an invalid model setting does not stop
 * the app. Offline: a fake Gemini client, a temp store, no network.
 */
const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

const FAKE_KEY = "fake-unavailable-key-0000";
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const headers = { "x-dev-user-id": ANITA.userId, "x-dev-org-id": ANITA.orgId };
const g = globalThis as unknown as { batchService?: BatchService };
/** What the SDK throws for Google's "high demand" answer (status-based classification, D-047). */
const busy503 = () => Object.assign(new Error("503 high demand"), { status: 503, headers: new Headers(), error: { error: { code: 503, status: "UNAVAILABLE", message: "This model is currently experiencing high demand." } } });

let dir: string;
let create: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "gemini-down-"));
  background.length = 0;
  create = vi.fn(async () => {
    throw busy503();
  });
  g.batchService = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new GeminiExtractor({ apiKey: FAKE_KEY, client: { interactions: { create } } as unknown as GeminiClient, sleep: async () => {} }),
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const json = async (res: Response) => {
  const body = await res.json();
  return { status: res.status, code: body.ok ? null : (body.error.code as string), data: body.data };
};
const post = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

describe("Gemini busy (503) during a reading", () => {
  it("the document ends 'extraction_failed' with the busy message, after a bounded number of requests, and can be retried or entered manually", async () => {
    const batches = await import("@/app/api/batches/route");
    const batch = await import("@/app/api/batches/[id]/route");
    const extract = await import("@/app/api/batches/[id]/extract/route");
    const manual = await import("@/app/api/batches/[id]/manual/route");

    const form = new FormData();
    form.append("file", new Blob([PNG], { type: "image/png" }), "slip.png");
    const id = (await json(await batches.POST(new Request("http://localhost/api/batches", { method: "POST", headers, body: form })))).data.batchId as string;

    // The upload itself starts reading, the paid reader included (D-083).
    while (background.length) await background.shift()!();

    expect(create).toHaveBeenCalledTimes(3); // first request + two bounded retries (D-114), then stop
    const view = (await json(await batch.GET(new Request("http://localhost/api", { headers }), params({ id })))).data;
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction.error).toMatch(/temporarily unavailable \(503\): the model is busy at Google \(high demand\)\. Nothing was read\. Retry in a few minutes, or enter the order manually\./);
    expect(view.batch.extraction.error).not.toContain(FAKE_KEY);
    expect(view.canRetryExtraction).toBe(true);
    expect(view.orders).toEqual([]); // nothing created
    expect(view.batch.review).toBeNull(); // no retailer or product line was saved

    // D-114: every request is in the audit trail with its status and wait, and nothing secret.
    const audit = await import("@/app/api/batches/[id]/audit/route");
    const events = (await json(await audit.GET(new Request("http://localhost/api", { headers }), params({ id })))).data.events as { action: string; after: { attempts: { n: number; outcome: string; httpStatus: number; providerStatus: string; waitSeconds: number | null; stopReason: string | null }[]; model: string } }[];
    const failed = events.find((e) => e.action === "extraction_failed")!;
    expect(failed.after.model).toBe("gemini-3.8-flash");
    expect(failed.after.attempts.map((a) => [a.n, a.outcome, a.httpStatus, a.providerStatus])).toEqual([
      [1, "error", 503, "UNAVAILABLE"],
      [2, "error", 503, "UNAVAILABLE"],
      [3, "error", 503, "UNAVAILABLE"],
    ]);
    expect(failed.after.attempts[0].waitSeconds).toBeGreaterThanOrEqual(3);
    expect(failed.after.attempts[2].stopReason).toMatch(/attempt limit reached \(3\)/);
    expect(JSON.stringify(events)).not.toContain(FAKE_KEY);

    // Manual entry still works while Gemini is down.
    const after = await json(await manual.POST(post({}), params({ id })));
    expect(after.status).toBe(200);
    expect(after.data.batch.status).toBe("in_review");
  });
});

describe("invalid Gemini model setting", () => {
  it("does not stop the app: readings and commands fail with an actionable configuration message", async () => {
    vi.stubEnv("GEMINI_API_KEY", FAKE_KEY);
    vi.stubEnv("GEMINI_MODEL", "Gemini 3.8 Flash");
    const extractor = createExtractor("gemini");
    expect(extractor.provider).toBe("gemini");
    const error = await extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error.message).toMatch(/not configured correctly on the server: GEMINI_MODEL "Gemini 3\.8 Flash" is not a valid Gemini model id\. Use an API model code such as "gemini-3\.8-flash", not the display name\. Retrying will not help/);
    expect(error.message).not.toContain(FAKE_KEY);

    const interpreter = createInterpreter("gemini");
    const cmd = await interpreter.interpret("change the oil to 3", { retailers: [], products: [] }).catch((e) => e);
    expect(cmd).toBeInstanceOf(InterpreterError);
    expect(cmd.message).toMatch(/command service is not configured correctly on the server: GEMINI_MODEL "Gemini 3\.8 Flash"/);
  });

  it("a valid model id still builds the real adapters (nothing is sent: no reading is started)", () => {
    vi.stubEnv("GEMINI_API_KEY", FAKE_KEY);
    vi.stubEnv("GEMINI_MODEL", "gemini-3.8-flash");
    expect(createExtractor("gemini")).toBeInstanceOf(GeminiExtractor);
    expect(createInterpreter("gemini").provider).toBe("gemini");
  });
});
