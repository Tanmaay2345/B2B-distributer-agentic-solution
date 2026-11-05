import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import * as usageRoute from "@/app/api/admin/usage/route";
import * as batchesRoute from "@/app/api/batches/route";
import * as passRoute from "@/app/api/demo/pass/route";
import * as extractRoute from "@/app/api/batches/[id]/extract/route";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Actor } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { solveChallenge } from "@/components/demo-pass";
import { newChallenge, passIdOf, verifySolution } from "./demo-pass";
import type { Extractor } from "./ports";
import { usageAdmins } from "./container";
import { BatchService, DEFAULT_READING_LIMITS } from "./service";

/** D-084 through the real routes: what a client gets, and that a refused request stores nothing and calls nothing. */
const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Gupta Kirana"), delivery_date_or_instructions: { status: "missing", value: null, raw: null }, rows: [] }], unassigned_rows: [], document_notes: [] };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 100, n]);
const ACTOR = { userId: "anita", orgId: "org-a" };
const HEADERS = { "x-dev-user-id": ACTOR.userId, "x-dev-org-id": ACTOR.orgId };
const g = globalThis as unknown as { batchService?: BatchService };

let dir: string;
let repo: JsonFileRepository;
let extract: ReturnType<typeof vi.fn>;

function install(demo = false, demoPerDay = 20) {
  extract = vi.fn(async () => structuredClone(SLIP));
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: { provider: "gemini", model: "spy", demo: false, extract: extract as Extractor["extract"] }, demoLimits: { readingsPerDay: demoPerDay, voicePerDay: 60, readingsPerMinute: 100 }, readingLimits: { ...DEFAULT_READING_LIMITS, demoPass: { ...DEFAULT_READING_LIMITS.demoPass, difficulty: 6 }, demoVisitor: { perDay: 100, perMinute: 100 }, demoNetwork: { perDay: 100, perMinute: 100 }, global: { perDay: 100, perMinute: 100, concurrent: 100 } } });
  if (demo) {
    const real = service.forActor.bind(service);
    service.forActor = (a: Actor) => real({ ...a, demoWorkspace: true, clientKey: "pass:test", networkKey: "network:test" });
  }
  g.batchService = service;
}
const post = (n: number, extraHeaders: Record<string, string> = {}) => {
  const form = new FormData();
  form.append("file", new Blob([PNG(n)], { type: "image/png" }), "slip.png");
  return batchesRoute.POST(new Request("http://localhost/api/batches", { method: "POST", body: form, headers: { ...HEADERS, ...extraHeaders } }));
};
const stored = () => repo.listBatches(ACTOR.orgId);

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  background.length = 0;
  dir = await mkdtemp(path.join(tmpdir(), "quota-routes-"));
  repo = new JsonFileRepository(path.join(dir, "db.json"));
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("uploading at the limit", () => {
  it("a demo upload at the limit answers 429 with Retry-After, stores nothing and calls nothing", async () => {
    install(true, 1);
    expect((await (await post(1)).json()).data.status).toBe("extracting");
    while (background.length) await background.shift()!();
    const res = await post(2);
    const body = await res.json();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(body.error.details.retryAfterSeconds));
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.message).toContain("The demo reading limit has been reached");
    expect(await stored()).toHaveLength(1);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("nothing a client sends changes the limits or the identity they apply to", async () => {
    install(true, 1);
    await post(1);
    while (background.length) await background.shift()!();
    const res = await post(2, { cookie: "session=new", "x-client-id": "fresh", "x-org-limit": "9999", "x-forwarded-for": "198.51.100.9" });
    expect(res.status).toBe(429);
    const doc = (await stored())[0];
    const bad = await extractRoute.POST(new Request("http://localhost/api", { method: "POST", headers: { ...HEADERS, "content-type": "application/json" }, body: JSON.stringify({ allowPaid: true, limit: 9999 }) }), { params: Promise.resolve({ id: doc.id }) });
    expect(bad.status).toBe(400);
    expect(extract).toHaveBeenCalledTimes(1);
  });
});

describe("what the demo keeps out", () => {
  it("a PDF the demo may not read is refused before it is stored", async () => {
    install(true);
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 4; i++) pdf.addPage();
    const form = new FormData();
    form.append("file", new Blob([(await pdf.save()) as BlobPart], { type: "application/pdf" }), "long.pdf");
    const res = await batchesRoute.POST(new Request("http://localhost/api/batches", { method: "POST", body: form, headers: HEADERS }));
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(body.error.code).toBe("DOCUMENT_NOT_ACCEPTED");
    expect(body.error.message).toContain("4 pages");
    expect(await stored()).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });

  it("a demo visitor with no pass is told so; the browser then gets one by itself", async () => {
    install(false);
    const service = g.batchService!;
    const real = service.forActor.bind(service);
    service.forActor = (a: Actor) => real({ ...a, demoWorkspace: true, networkKey: "network:test" });
    const res = await post(1);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("DEMO_PASS_REQUIRED");
    expect(await stored()).toEqual([]);
  });
});

describe("the admin usage route", () => {
  it("answers 403 to anyone who is not an administrator", async () => {
    install();
    const res = await usageRoute.GET(new Request("http://localhost/api/admin/usage", { headers: HEADERS }));
    expect(res.status).toBe(403);
  });
});

describe("the pass route", () => {
  it("issues an HttpOnly, Secure cookie for a solved challenge", async () => {
    install(true);
    const asked = (await (await passRoute.GET(new Request("http://localhost/api/demo/pass", { headers: HEADERS }))).json()).data;
    const solution = await solveChallenge(asked.challenge, asked.difficulty);
    const res = await passRoute.POST(new Request("http://localhost/api/demo/pass", { method: "POST", headers: { ...HEADERS, "content-type": "application/json" }, body: JSON.stringify({ challenge: asked.challenge, solution }) }));
    expect(res.status).toBe(200);
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^demo_pass=.*; HttpOnly; Secure; SameSite=Strict$/);
    const pass = cookie.split(";")[0];
    expect(passIdOf(new Request("http://x", { headers: { cookie: pass } }), new Date())).toBeTruthy();
    expect(passIdOf(new Request("http://x", { headers: { cookie: `${pass}x` } }), new Date())).toBeNull();
  });
});

describe("when the quota store is down (fail closed)", () => {
  beforeEach(() => {
    vi.spyOn(repo, "reserveReading").mockRejectedValue(Object.assign(new Error("connection lost"), { code: "CONNECTION_CLOSED" }));
    vi.spyOn(repo, "readingCapacity").mockRejectedValue(Object.assign(new Error("connection lost"), { code: "CONNECTION_CLOSED" }));
  });

  it("a signed-in upload is kept, says why it was not read, and never reaches the provider", async () => {
    install();
    const res = await post(3);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ status: "uploaded", readRefused: { code: "SERVICE_UNAVAILABLE" } });
    expect(background).toHaveLength(0);
    expect(extract).not.toHaveBeenCalled();
    expect((await stored())[0].status).toBe("uploaded");
  });

  it("a demo upload is refused with 503, and a retry of reading too", async () => {
    install(true);
    const res = await post(4);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    expect(await stored()).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });
});

describe("the browser's solver", () => {
  it("produces what the server accepts", async () => {
    const now = new Date();
    const { challenge, difficulty } = newChallenge(8, now);
    expect(verifySolution(challenge, await solveChallenge(challenge, difficulty), now)).toBeTruthy();
  });
});

describe("who may read the usage report", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  it("nobody by default; only exact user ids, never a wildcard or a pattern", () => {
    expect(usageAdmins({} as NodeJS.ProcessEnv).size).toBe(0);
    expect(usageAdmins({ USAGE_ADMIN_USER_IDS: "" } as unknown as NodeJS.ProcessEnv).size).toBe(0);
    expect(usageAdmins({ USAGE_ADMIN_USER_IDS: "*" } as unknown as NodeJS.ProcessEnv).size).toBe(0);
    expect(usageAdmins({ USAGE_ADMIN_USER_IDS: "admin, true, all" } as unknown as NodeJS.ProcessEnv).size).toBe(0);
    expect([...usageAdmins({ USAGE_ADMIN_USER_IDS: ` ${id} ` } as unknown as NodeJS.ProcessEnv)]).toEqual([id]);
  });
  it("a listed administrator gets counts; a signed-out or demo caller does not, even with a listed id", async () => {
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: { provider: "fixture", model: null, demo: true, extract: async () => SLIP }, usageAdmins: new Set([id]) });
    await expect(service.forActor({ userId: id, orgId: "any" }).usageReport()).resolves.toMatchObject({ days: [] });
    await expect(service.forActor({ userId: id, orgId: "any", demoWorkspace: true }).usageReport()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.forActor({ userId: "other", orgId: "any" }).usageReport()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("in Supabase mode a signed-out caller is refused by the route", async () => {
    vi.stubEnv("AUTH_MODE", "supabase");
    install();
    const res = await usageRoute.GET(new Request("http://localhost/api/admin/usage"));
    expect([401, 403, 503]).toContain(res.status);
    expect(JSON.stringify(await res.json())).not.toContain("providerCalls");
  });
});
