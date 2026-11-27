import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textAsWav } from "@/lib/wav";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { ExtractorInput } from "./ports";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";
import { UPLOAD_ACTION_TTL_MS, issueUploadAction, uploadActionId, verifyUploadAction } from "./voice-upload";

/**
 * D-152, voice-command document upload, through the real routes: the spoken command (mock STT, rules interpreter),
 * the server-issued upload action, the file sent with it through the ordinary upload route, the real job (document
 * reader mocked), duplicates, expiry and tenant isolation. No paid provider is called.
 */
const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", "pcs"), selling_rate: f("missing"), discount_or_scheme: f("missing") });
/** The controlled synthetic document: one retailer, three products. */
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("present", "Raju General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Maggi 70g", "40"), row("Parle-G 100g", "24"), row("Tata Salt 1kg", "10")] }],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const RAVI = { userId: "ravi", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const g = globalThis as unknown as { batchService?: BatchService };

let dir: string;
let core: BatchService;
let repo: JsonFileRepository;
let clock: Date;
let extract: ReturnType<typeof vi.fn<(input: ExtractorInput) => Promise<ExtractionOutput>>>;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  background.length = 0;
  dir = await mkdtemp(path.join(tmpdir(), "voice-upload-"));
  clock = new Date("2026-11-27T09:00:00.000Z");
  extract = vi.fn(async (_input: ExtractorInput) => SLIP);
  repo = new JsonFileRepository(path.join(dir, "db.json"));
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor: { provider: "synthetic", model: null, demo: true, extract },
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
    documentJobs: true,
    sectionChecks: "all",
  });
  g.batchService = core;
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const headers = (actor: { userId: string; orgId: string }) => ({ "x-dev-user-id": actor.userId, "x-dev-org-id": actor.orgId });
async function command(body: unknown, actor = ANITA) {
  const { POST } = await import("@/app/api/commands/route");
  const res = await POST(new Request("http://localhost/api/commands", { method: "POST", headers: { "content-type": "application/json", ...headers(actor) }, body: JSON.stringify(body) }));
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}
async function upload(bytes: Uint8Array, token: string | null, actor = ANITA) {
  const { POST } = await import("@/app/api/batches/route");
  const form = new FormData();
  form.append("file", new Blob([bytes as BlobPart], { type: "image/png" }), "invoice.png");
  if (token) form.append("voiceAction", token);
  const res = await POST(new Request("http://localhost/api/batches", { method: "POST", headers: headers(actor), body: form }));
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), details: json.ok ? null : json.error, data: json.data };
}
async function acknowledge(body: unknown, actor = ANITA) {
  const { POST } = await import("@/app/api/voice/upload-actions/route");
  const res = await POST(new Request("http://localhost/api/voice/upload-actions", { method: "POST", headers: { "content-type": "application/json", ...headers(actor) }, body: JSON.stringify(body) }));
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}
/** The spoken command: recorded, transcribed by the mock STT, then interpreted. */
async function spoken(words: string, actor = ANITA, conversationId = "conv-12345678") {
  const t = await core.forActor(actor).transcribe({ audio: textAsWav(words) });
  return command({ transcriptionId: t.id, context: { conversationId } }, actor);
}
const runBackground = async () => {
  while (background.length) await background.shift()!();
};

describe("the upload action token (D-152)", () => {
  const now = new Date("2026-11-27T09:00:00.000Z");
  it("is this user's in this organisation, genuine and expiring", () => {
    const { claims, token } = issueUploadAction({ ...ANITA, documentType: "retailer_invoice", requestId: "r-1", conversationId: "c-1" }, now);
    expect(claims).toMatchObject({ intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", orgId: "org-a", userId: "anita", conversationId: "c-1", requestId: "r-1", id: uploadActionId("org-a", "anita", "r-1") });
    expect(verifyUploadAction(token, ANITA, now)).toMatchObject({ ok: true });
    expect(verifyUploadAction(token, RAVI, now)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(verifyUploadAction(token, BHARAT, now)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(verifyUploadAction(token, ANITA, new Date(now.getTime() + UPLOAD_ACTION_TTL_MS))).toEqual({ ok: false, code: "ACTION_EXPIRED" });
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, orgId: "org-b", userId: "bharat" })).toString("base64url");
    expect(verifyUploadAction(`${forged}.${mac}`, BHARAT, now)).toEqual({ ok: false, code: "ACTION_INVALID" });
    expect(verifyUploadAction(`${body}.x${mac.slice(1)}`, ANITA, now)).toEqual({ ok: false, code: "ACTION_INVALID" });
    expect(verifyUploadAction("nonsense", ANITA, now)).toEqual({ ok: false, code: "ACTION_INVALID" });
  });

  it("is only issued for a type the reading workflow takes", () => {
    expect(() => issueUploadAction({ ...ANITA, documentType: "payment_invoice", requestId: "r", conversationId: null }, now)).toThrow();
  });
});

describe("voice command → upload action (D-152)", () => {
  it("Hinglish: 'Mere computer se retailer invoice upload karo' asks for a retailer invoice from this computer", async () => {
    const r = await spoken("Mere computer se retailer invoice upload karo");
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({
      status: "upload_requested",
      transcript: "Mere computer se retailer invoice upload karo",
      reply: { lang: "hinglish", text: expect.stringContaining("retailer invoice") },
      action: { intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish", userId: "anita", orgId: "org-a", conversationId: "conv-12345678", token: expect.any(String) },
    });
    expect(r.data.action.requestId).toMatch(/\S/);
    expect(Date.parse(r.data.action.expiresAt) - Date.parse(r.data.action.issuedAt)).toBe(UPLOAD_ACTION_TTL_MS);
    expect(extract).not.toHaveBeenCalled();
    expect(await repo.listBatches("org-a")).toEqual([]); // nothing uploaded yet
  });

  it("Hindi and English variants", async () => {
    expect((await spoken("मेरे कंप्यूटर से रिटेलर इनवॉइस अपलोड करो")).data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice" }, reply: { lang: "hi" } });
    expect((await spoken("Upload a retailer invoice from my computer.")).data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice" }, reply: { lang: "en" } });
    expect((await command({ text: "Retailer order slip upload karni hai." })).data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_order_slip" } });
  });

  it("an unclear or contradictory type is asked about; a payment invoice is refused; no action is issued", async () => {
    // An invoice of no other kind is a retailer invoice (the only invoices read here); only "a document" is asked about.
    expect((await spoken("Invoice upload karo")).data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice" } });
    expect((await spoken("computer se document upload karo")).data).toMatchObject({ status: "upload_clarification", options: ["retailer_invoice", "retailer_order_slip"], reply: { text: expect.stringContaining("kaunsa") } });
    expect((await command({ text: "retailer ka payment invoice upload karo" })).data).toMatchObject({ status: "upload_clarification" });
    const payment = await command({ text: "Computer se payment invoice select karo." });
    expect(payment.data).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/sirf retailer sales invoices support hote hain, payment invoice nahi/) });
    expect(payment.data).not.toHaveProperty("action");
    expect((await command({ text: "WhatsApp se retailer invoice upload karo" })).data).toMatchObject({ status: "unsupported", reason: expect.stringContaining("whatsapp") });
  });

  it("the same spoken command is the same action; another command is another action", async () => {
    const t = await core.forActor(ANITA).transcribe({ audio: textAsWav("Mere computer se retailer invoice upload karo") });
    const a = await command({ transcriptionId: t.id });
    const b = await command({ transcriptionId: t.id });
    expect(a.data.action.id).toBe(b.data.action.id);
    const c = await spoken("Mere computer se retailer invoice upload karo");
    expect(c.data.action.id).not.toBe(a.data.action.id);
  });
});

describe("the chosen file goes through the ordinary upload route (D-152)", () => {
  it("valid file: stored, a real job created and run (one retailer, three products, parallel checks), draft for review, audited as voice", async () => {
    const { data } = await spoken("Mere computer se retailer invoice upload karo");
    const up = await upload(PNG(1), data.action.token);
    expect(up.status).toBe(200);
    expect(up.data).toMatchObject({ status: "extracting", jobId: expect.any(String), voiceAction: { id: data.action.id, documentType: "retailer_invoice" } });
    await runBackground();
    const [{ job, steps }] = await repo.listJobs("org-a", up.data.batchId);
    expect(job.id).toBe(up.data.jobId);
    expect(steps.map((s) => `${s.step}:${s.status}`).sort()).toEqual(["consolidate:succeeded", "identify_retailer:succeeded", "read_document:succeeded", "recognise_products:succeeded", "save_reading:succeeded"]);
    const checks = steps.filter((s) => s.step === "identify_retailer" || s.step === "recognise_products");
    expect(new Set(checks.map((s) => s.seq)).size).toBe(1); // the same position in the graph: claimable together
    const view = await core.forActor(ANITA).view(up.data.batchId);
    expect(view.batch.status).toBe("in_review"); // a draft for human review; nothing approved
    expect(view.batch.population).toBeNull();
    expect(view.workflow).toBe("agents");
    const events = await core.forActor(ANITA).audit(up.data.batchId);
    expect(events.find((e) => e.action === "document_uploaded")).toMatchObject({ actor: { via: "voice" }, after: { voiceAction: data.action.id, documentType: "retailer_invoice" } });
    expect(events.some((e) => e.action === "order_approved" || e.action === "batch_confirmed")).toBe(false);
  });

  it("an invalid file format is refused by the same checks, and nothing is stored", async () => {
    const { data } = await spoken("Mere computer se retailer invoice upload karo");
    const r = await upload(new TextEncoder().encode("not an image"), data.action.token);
    expect(r).toMatchObject({ status: 415, code: "UNSUPPORTED_TYPE" });
    expect(await repo.listBatches("org-a")).toEqual([]);
  });

  it("an expired, someone else's or forged action is refused before anything is stored", async () => {
    const { data } = await spoken("Mere computer se retailer invoice upload karo");
    expect(await upload(PNG(2), data.action.token, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await upload(PNG(2), data.action.token, BHARAT)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await upload(PNG(2), "bad.token")).toMatchObject({ status: 400, code: "ACTION_INVALID" });
    clock = new Date(clock.getTime() + UPLOAD_ACTION_TTL_MS + 1);
    expect(await upload(PNG(2), data.action.token)).toMatchObject({ status: 410, code: "ACTION_EXPIRED" });
    expect(await repo.listBatches("org-a")).toEqual([]);
    expect(await repo.listBatches("org-b")).toEqual([]);
  });

  it("a duplicate is the existing document: nothing stored again, no second job, no second read", async () => {
    const first = await spoken("Mere computer se retailer invoice upload karo");
    const up = await upload(PNG(3), first.data.action.token);
    await runBackground();
    const again = await spoken("Mere computer se retailer invoice upload karo");
    const dup = await upload(PNG(3), again.data.action.token);
    expect(dup).toMatchObject({ status: 409, code: "DUPLICATE_DOCUMENT", details: { details: { batchId: up.data.batchId } } });
    await runBackground();
    expect((await repo.listBatches("org-a")).length).toBe(1);
    expect((await repo.listJobs("org-a", up.data.batchId)).length).toBe(1);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("repeated voice commands never create duplicate jobs: the same file sent twice with the same action", async () => {
    const { data } = await spoken("Mere computer se retailer invoice upload karo");
    const a = await upload(PNG(4), data.action.token);
    const b = await upload(PNG(4), data.action.token);
    expect(b).toMatchObject({ status: 409, code: "DUPLICATE_DOCUMENT" });
    await runBackground();
    expect((await repo.listJobs("org-a", a.data.batchId)).length).toBe(1);
  });

  it("tenant isolation: another organisation's identical file is its own document, and neither sees the other's", async () => {
    const a = await upload(PNG(5), (await spoken("Mere computer se retailer invoice upload karo")).data.action.token);
    const b = await upload(PNG(5), (await spoken("Mere computer se retailer invoice upload karo", BHARAT)).data.action.token, BHARAT);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    await runBackground();
    expect((await repo.listBatches("org-a")).map((x) => x.id)).toEqual([a.data.batchId]);
    expect((await repo.listBatches("org-b")).map((x) => x.id)).toEqual([b.data.batchId]);
    expect(await repo.listJobs("org-b", a.data.batchId)).toEqual([]);
  });

  it("an upload without an action is exactly the ordinary upload", async () => {
    const r = await upload(PNG(6), null);
    expect(r.status).toBe(200);
    expect(r.data).not.toHaveProperty("voiceAction");
  });
});

describe("acknowledgements (D-152)", () => {
  it("picker opened, file selected, cancelled and timed out are confirmed for the action's owner only; nothing changes", async () => {
    const { data } = await spoken("Mere computer se retailer invoice upload karo");
    const token = data.action.token;
    expect((await acknowledge({ token, event: "picker_opened" })).data).toEqual({ actionId: data.action.id, event: "picker_opened", state: "open" });
    expect((await acknowledge({ token, event: "cancelled" })).data).toEqual({ actionId: data.action.id, event: "cancelled", state: "ended" });
    expect(await acknowledge({ token, event: "picker_opened" }, BHARAT)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await acknowledge({ token: "x".repeat(20), event: "cancelled" })).toMatchObject({ status: 400, code: "ACTION_INVALID" });
    clock = new Date(clock.getTime() + UPLOAD_ACTION_TTL_MS + 1);
    expect((await acknowledge({ token, event: "timed_out" })).data).toMatchObject({ state: "ended" }); // ending is allowed late
    expect(await acknowledge({ token, event: "file_selected" })).toMatchObject({ status: 410, code: "ACTION_EXPIRED" });
    expect(await repo.listBatches("org-a")).toEqual([]);
  });
});

describe("D-153: date, find mode and the payment-invoice rule, through the real routes", () => {
  it("'Aaj ka retailer invoice upload kar do': the day in the person's timezone goes with the action; retailer hints are this org's", async () => {
    clock = new Date("2026-11-27T19:00:00.000Z"); // 00:30 IST on 28 Nov
    const t = await core.forActor(ANITA).transcribe({ audio: textAsWav("Aaj ka retailer invoice upload kar do") });
    const r = await command({ transcriptionId: t.id, context: { conversationId: "conv-12345678", timeZone: "Asia/Kolkata" } });
    expect(r.data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice", uploadable: true, criteria: { mode: "upload", date: { from: "2026-11-28", to: "2026-11-28", timeZone: "Asia/Kolkata" } } }, retailerHints: [] });
    const ny = await command({ text: "Today's retailer invoice upload karo", context: { timeZone: "America/New_York" } });
    expect(ny.data.action.criteria.date).toMatchObject({ from: "2026-11-27", timeZone: "America/New_York" });
    const bad = await command({ text: "Today's retailer invoice upload karo", context: { timeZone: "Not/AZone" } });
    expect(bad.data.action.criteria.date.timeZone).toBe("Asia/Kolkata");
  });

  it("payment invoices are not searched for or uploaded: only retailer sales invoices are supported in this workflow", async () => {
    for (const text of ["Kal ka payment invoice dhoondo.", "Payment invoice upload karo", "Find the payment invoice from yesterday.", "Supplier ka purchase invoice upload karo"]) {
      const r = await command({ text });
      expect(r.data, text).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/retailer sales invoices/) });
      expect(r.data, text).not.toHaveProperty("action");
    }
    // A forged find-only token for a payment invoice still uploads nothing.
    const { token } = issueUploadAction({ ...ANITA, documentType: "payment_invoice", requestId: "r-pay", conversationId: null, criteria: { mode: "find", date: null } }, clock);
    expect(await upload(PNG(10), token)).toMatchObject({ status: 422, code: "DOCUMENT_TYPE_NOT_PROCESSED" });
    expect(await repo.listBatches("org-a")).toEqual([]);
  });

  it("retailer invoices: searched (discover), with the retailer and the folder said; order slips: the file picker, no search", async () => {
    expect((await command({ text: "Mere computer mein aaj ke retailer invoices search karo." })).data).toMatchObject({ action: { documentType: "retailer_invoice", criteria: { mode: "find", discover: true, date: { from: "2026-11-27" }, retailer: null, folder: null } } });
    expect((await command({ text: "Kal ka Gupta Traders ka retailer invoice dhoondo." })).data).toMatchObject({ action: { criteria: { mode: "find", retailer: "gupta traders", retailerKnown: false, date: { from: "2026-11-26" } } } });
    expect((await command({ text: "Download folder mein jo retailer invoice hai, use upload karo." })).data).toMatchObject({ action: { criteria: { mode: "upload", folder: "downloads", discover: true } }, reply: { text: expect.stringContaining("Downloads folder mein") } });
    expect((await command({ text: "Upload Sharma General Store's invoice from today" })).data).toMatchObject({ action: { criteria: { retailer: "sharma general store", date: { from: "2026-11-27" } } }, reply: { lang: "en" } });
    const slip = await command({ text: "Kal ke retailer orders upload karo." });
    expect(slip.data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_order_slip", uploadable: true, criteria: { discover: false, date: null } }, reply: { text: expect.stringMatching(/order slip aap khud chun/) }, retailerHints: [] });
    expect((await command({ text: "order slip dhoondo" })).data).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/sirf retailer invoices search/) });
  });

  it("the retailer said is matched to this organisation's own retailer, never another organisation's", async () => {
    // Raju General Store is on a document of org-a; org-b has none.
    const up = await upload(PNG(20), null);
    await runBackground();
    expect(up.status).toBe(200);
    const a = await command({ text: "Aaj ka Raju ka invoice upload karo" });
    expect(a.data).toMatchObject({ action: { criteria: { retailer: "Raju General Store", retailerKnown: true } }, retailerHints: expect.arrayContaining(["Raju General Store"]) });
    expect(a.data.reply.text).toContain("Raju General Store ka invoice");
    const b = await command({ text: "Aaj ka Raju ka invoice upload karo" }, BHARAT);
    expect(b.data).toMatchObject({ action: { criteria: { retailer: "raju", retailerKnown: false } }, retailerHints: [] });
  });

  it("a future 'kal' is asked about, not assumed", async () => {
    expect((await command({ text: "kal ka retailer invoice aayega, upload karo" })).data).toMatchObject({ status: "upload_clarification", about: "date" });
  });

  it("a found and confirmed file: the ordinary upload and job; the audit keeps the asked day and the fixed evidence labels only", async () => {
    const { data } = await command({ text: "Aaj ka retailer invoice upload kar do" });
    const { POST } = await import("@/app/api/batches/route");
    const form = new FormData();
    form.append("file", new Blob([PNG(11) as BlobPart], { type: "image/png" }), "Invoice_Raju_27-11-2026.png");
    form.append("voiceAction", data.action.token);
    form.append("discovery", "type_words,filename_date,<script>,retailer_name");
    const res = await POST(new Request("http://localhost/api/batches", { method: "POST", headers: headers(ANITA), body: form }));
    const json = await res.json();
    expect(json.data).toMatchObject({ status: "extracting", jobId: expect.any(String) });
    await runBackground();
    expect((await repo.listJobs("org-a", json.data.batchId)).length).toBe(1);
    const entry = (await core.forActor(ANITA).audit(json.data.batchId)).find((e) => e.action === "document_uploaded");
    expect(entry?.after).toMatchObject({ askedDate: { from: "2026-11-27", to: "2026-11-27" }, discovery: ["type_words", "filename_date", "retailer_name"] });
  });

  it("the search report: counts only; anything else is refused", async () => {
    const { data } = await command({ text: "Aaj ka retailer invoice upload kar do" });
    const summary = { folders: 2, filesVisited: 140, candidates: 1, decision: "one", truncated: false };
    expect((await acknowledge({ token: data.action.token, event: "search_completed", summary })).data).toMatchObject({ event: "search_completed", state: "open" });
    expect(await acknowledge({ token: data.action.token, event: "search_completed", summary: { ...summary, fileName: "Invoice.pdf" } })).toMatchObject({ status: 400 });
  });
});

describe("D-153 retailer invoices: audit, duplicates and the real job", () => {
  const sendFound = async (bytes: Uint8Array, token: string, selected: Record<string, unknown> | string, name = "Invoice_Raju_27-11-2026.png", actor = ANITA) => {
    const { POST } = await import("@/app/api/batches/route");
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], { type: "image/png" }), name);
    form.append("voiceAction", token);
    form.append("discovery", "asked_retailer,filename_date,type_words");
    form.append("selected", typeof selected === "string" ? selected : JSON.stringify(selected));
    const res = await POST(new Request("http://localhost/api/batches", { method: "POST", headers: headers(actor), body: form }));
    const json = await res.json();
    return { status: res.status, code: json.ok ? null : json.error.code, data: json.data, error: json.error };
  };

  it("the upload's audit keeps the search intent, the chosen file (no path), the confirmation and the outcome", async () => {
    const { data } = await command({ text: "Aaj ka Raju General Store ka invoice upload karo" });
    const bytes = PNG(30);
    const up = await sendFound(bytes, data.action.token, { how: "found", folderKind: "downloads", size: bytes.length, type: "image/png", lastModified: 1795_000_000_000 });
    expect(up.data).toMatchObject({ status: "extracting", jobId: expect.any(String) });
    await runBackground();
    const entry = (await core.forActor(ANITA).audit(up.data.batchId)).find((e) => e.action === "document_uploaded");
    expect(entry).toMatchObject({
      actor: { via: "voice" },
      after: {
        voiceAction: data.action.id,
        documentType: "retailer_invoice",
        voiceSearch: { mode: "upload", date: { from: "2026-11-27", to: "2026-11-27", phrase: "aaj" }, retailer: "raju general store", folder: null, searched: true },
        discovery: ["asked_retailer", "filename_date", "type_words"],
        selected: { how: "found", folderKind: "downloads", name: "Invoice_Raju_27-11-2026.png", size: bytes.length, type: "image/png" },
        outcome: "uploaded",
      },
    });
    expect(JSON.stringify(entry)).not.toMatch(/Downloads\//); // no path
  });

  it("metadata that does not describe the uploaded file is dropped, never trusted", async () => {
    const { data } = await command({ text: "Aaj ka retailer invoice upload karo" });
    const up = await sendFound(PNG(31), data.action.token, { how: "found", folderKind: "downloads", size: 999, type: "image/png", lastModified: 1 });
    await runBackground();
    const entry = (await core.forActor(ANITA).audit(up.data.batchId)).find((e) => e.action === "document_uploaded");
    expect(entry?.after).not.toHaveProperty("selected");
    const bad = await sendFound(PNG(32), (await command({ text: "Aaj ka retailer invoice upload karo" })).data.action.token, "{not json");
    expect(bad.status).toBe(200);
  });

  it("a duplicate: nothing stored again, no second job; the existing document's audit records the voice attempt", async () => {
    const first = await sendFound(PNG(33), (await command({ text: "Aaj ka retailer invoice upload karo" })).data.action.token, { how: "found", folderKind: "downloads", size: 9, type: "image/png", lastModified: 1 });
    await runBackground();
    const again = await command({ text: "Aaj ka retailer invoice upload karo" });
    const dup = await sendFound(PNG(33), again.data.action.token, { how: "found", folderKind: "documents", size: 9, type: "image/png", lastModified: 1 }, "copy of invoice.png");
    expect(dup).toMatchObject({ status: 409, code: "DUPLICATE_DOCUMENT" });
    expect((await repo.listBatches("org-a")).length).toBe(1);
    expect((await repo.listJobs("org-a", first.data.batchId)).length).toBe(1);
    const events = await core.forActor(ANITA).audit(first.data.batchId);
    expect(events.find((e) => e.action === "voice_upload_duplicate")).toMatchObject({ actor: { via: "voice" }, after: { voiceAction: again.data.action.id, outcome: "duplicate", selected: { name: "copy of invoice.png", folderKind: "documents" } } });
  });

  it("the Retailer page after a voice upload: the job's own events (reading, retailer and product checks in parallel, saved), a draft for review, nothing approved", async () => {
    const { data } = await command({ text: "Aaj ka Raju General Store ka invoice upload karo" });
    const up = await sendFound(PNG(34), data.action.token, { how: "found", folderKind: "downloads", size: 9, type: "image/png", lastModified: 1 });
    await runBackground();
    const view = await core.forActor(ANITA).view(up.data.batchId);
    expect(view.workflow).toBe("agents");
    const kinds = view.progress.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["reading_started", "document_read", "checks_started", "retailer_checked", "products_checked", "consolidated", "saved"]));
    expect(kinds.indexOf("document_read")).toBeLessThan(kinds.indexOf("checks_started"));
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.population).toBeNull();
    expect(view.orders).toEqual([]);
  });

  it("organisation isolation: org-b cannot use org-a's action, and sees none of org-a's documents or audit", async () => {
    const { data } = await command({ text: "Aaj ka retailer invoice upload karo" });
    expect(await sendFound(PNG(35), data.action.token, { how: "found", folderKind: "downloads", size: 9, type: "image/png", lastModified: 1 }, "x.png", BHARAT)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await repo.listBatches("org-b")).toEqual([]);
  });
});

describe("real Chrome + Gnani transcripts (2026-11-27)", () => {
  it.each([
    ["Retail invoice, koi bhi ek retail invoice ka upload kar do.", { documentType: "retailer_invoice", criteria: { mode: "upload", retailer: null, showOptions: false } }],
    ["Mujhe Verma Kirana Store ka invoice chahiye.", { documentType: "retailer_invoice", criteria: { mode: "find", retailer: "verma kirana store" } }],
    ["Aaj ka invoice dhoondo aur mujhe options dikhao.", { documentType: "retailer_invoice", criteria: { mode: "find", showOptions: true, date: { from: "2026-11-27" } } }],
  ])("%s", async (words, action) => {
    const r = await spoken(words);
    expect(r.data).toMatchObject({ status: "upload_requested", action });
  });
});


describe("retailer names said by voice → this organisation's records (Production audit, 2026-11-27)", () => {
  it("every word counts: a different retailer with the same first word is never taken", async () => {
    const { matchRetailerName } = await import("./service");
    const b = ["Sharma Kirana Store", "Gupta Brothers", "Gupta General Store", "Raju General Store", "Laxmi Provision", "Laxmi Provisions", "Verma Kirana Store"];
    expect(matchRetailerName("sharma general store", b)).toBeNull(); // not Sharma Kirana Store
    expect(matchRetailerName("sharma general store", [...b, "Sharma General Store"])).toBe("Sharma General Store");
    expect(matchRetailerName("gupta", b)).toBeNull(); // two Guptas: never guessed
    expect(matchRetailerName("gupta traders", b)).toBeNull();
    expect(matchRetailerName("gupta brothers", b)).toBe("Gupta Brothers");
    expect(matchRetailerName("raju", b)).toBe("Raju General Store");
    expect(matchRetailerName("verma kirana store", b)).toBe("Verma Kirana Store");
    expect(matchRetailerName("laxmi provisions", b)).toBe("Laxmi Provision"); // the same name, plural ignored
    expect(matchRetailerName("raju kirana", b)).toBeNull();
  });
});

describe("D-156: a voice upload said in a document's assistant (Voice Assistant, Retailer page) — the live Production failure", () => {
  const docCommand = async (batchId: string, body: unknown, actor = ANITA) => {
    const { POST } = await import("@/app/api/batches/[id]/commands/route");
    const res = await POST(new Request(`http://localhost/api/batches/${batchId}/commands`, { method: "POST", headers: { "content-type": "application/json", ...headers(actor) }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: batchId }) });
    const json = await res.json();
    return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
  };
  const reviewDoc = async () => {
    const up = await upload(PNG(40), null);
    await runBackground();
    expect((await core.forActor(ANITA).view(up.data.batchId)).batch.status).toBe("in_review");
    return up.data.batchId as string;
  };

  it("the spoken command (as Gnani heard it in Production) is an upload request, not 'go to the Upload page'", async () => {
    const id = await reviewDoc();
    const t = await core.forActor(ANITA).transcribe({ audio: textAsWav("Aaj ka retail ka invoice upload karto.") });
    const r = await docCommand(id, { transcriptionId: t.id, context: { conversationId: "conv-12345678", timeZone: "Asia/Kolkata" } });
    expect(r.data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice", criteria: { mode: "upload", discover: true, date: { from: "2026-11-27" } }, conversationId: "conv-12345678" } });
    expect(r.data.status).not.toBe("navigate");
    const sharma = await docCommand(id, { text: "Aaj ka Sharma General Store ka invoice upload karo." });
    expect(sharma.data).toMatchObject({ status: "upload_requested", action: { criteria: { retailer: "sharma general store" } } });
  });

  it("an edit that mentions the invoice stays an edit of this document", async () => {
    const id = await reviewDoc();
    const r = await docCommand(id, { text: "is invoice mein Maggi 10 add karo" });
    expect(r.data.status).not.toMatch(/^upload_/);
  });

  it("the Documents route with a document in review open answers the upload too; another organisation's document is refused", async () => {
    const id = await reviewDoc();
    expect((await command({ text: "Raju ka kal wala invoice upload karna hai.", context: { batchId: id } })).data).toMatchObject({ status: "upload_requested", action: { criteria: { retailer: "Raju General Store", retailerKnown: true, date: { from: "2026-11-26" } } } });
    expect(await docCommand(id, { text: "Aaj ka invoice upload karo" }, BHARAT)).toMatchObject({ status: 404 });
  });
});


describe("D-157: misheard retailer names and Gnani vocabulary (from the live Production transcript)", () => {
  it("a Gnani spelling of a retailer is matched to the record, and the reply says what was heard; a different retailer never is", async () => {
    const { resolveRetailerName } = await import("./service");
    const b = ["Sharma General Store", "Sharma Kirana Store", "Gupta Brothers", "Gupta General Store", "Raju General Store", "Verma Kirana Store"];
    expect(resolveRetailerName("sarma general stor", b)).toEqual({ name: "Sharma General Store", how: "similar" });
    expect(resolveRetailerName("sharma genral store", b)).toEqual({ name: "Sharma General Store", how: "similar" });
    expect(resolveRetailerName("verma kirana", b)).toEqual({ name: "Verma Kirana Store", how: "contains" });
    expect(resolveRetailerName("sharma general store", b)).toEqual({ name: "Sharma General Store", how: "exact" });
    expect(resolveRetailerName("sharma store", b)).toBeNull(); // two Sharmas: never guessed
    expect(resolveRetailerName("sharma general store", ["Sharma Kirana Store"])).toBeNull();
    expect(resolveRetailerName("bansal stores", b)).toBeNull();
  });

  it("the reply names the record and what Gnani heard", async () => {
    await upload(PNG(50), null); // Raju General Store on record
    await runBackground();
    const r = await command({ text: "Aaj ka Raaju Genral Store ka invoice upload karo" });
    expect(r.data).toMatchObject({ status: "upload_requested", action: { criteria: { retailer: "Raju General Store", retailerKnown: true, retailerHeardAs: "raaju genral store" } } });
    expect(r.data.reply.text).toContain("Raju General Store ka invoice");
    expect(r.data.reply.text).toContain("maine “raaju genral store” suna");
  });

  it("Gnani gets the organisation's retailer names and the invoice words as vocabulary, with and without a document open", async () => {
    await upload(PNG(51), null);
    await runBackground();
    const seen: (string[] | undefined)[] = [];
    const speech = { provider: "mock", transcribe: async (i: { vocabulary?: string[] }) => (seen.push(i.vocabulary), { transcript: "aaj ka invoice upload karo", providerRequestId: null }) };
    const spy = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: { provider: "synthetic", model: null, demo: true, extract }, speech: speech as never, interpreter: new RuleBasedInterpreter(), now: () => clock, documentJobs: true });
    await spy.forActor(ANITA).transcribe({ audio: textAsWav("x") });
    expect(seen[0]).toEqual(expect.arrayContaining(["Raju", "General", "Store", "invoice", "retailer", "upload"]));
    const other = await spy.forActor(BHARAT).transcribe({ audio: textAsWav("x") });
    expect(other.transcript).toBeTruthy();
    expect(seen[1]).not.toContain("Raju"); // another organisation's names are never sent
  });

  it("'Upload today's invoice' is today's retailer invoice", async () => {
    expect((await command({ text: "Upload today's invoice" })).data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice", criteria: { retailer: null, date: { from: "2026-11-27" } } } });
  });
});

describe("D-158: the live Listening-button transcripts reach the upload request (no more 'No product matching Upload')", () => {
  it.each(["retailer ka ek document upload kar do.", "ek document upload kar do retailer ka."])("%s", async (words) => {
    const up = await upload(PNG(60), null);
    await runBackground();
    const { POST } = await import("@/app/api/batches/[id]/commands/route");
    const t = await core.forActor(ANITA).transcribe({ audio: textAsWav(words) });
    const res = await POST(new Request(`http://localhost/api/batches/${up.data.batchId}/commands`, { method: "POST", headers: { "content-type": "application/json", ...headers(ANITA) }, body: JSON.stringify({ transcriptionId: t.id, directApply: true }) }), { params: Promise.resolve({ id: up.data.batchId }) });
    const json = await res.json();
    expect(json.data).toMatchObject({ status: "upload_requested", action: { documentType: "retailer_invoice", criteria: { discover: true } } });
    // Nothing was applied to the open document.
    const events = await core.forActor(ANITA).audit(up.data.batchId);
    expect(events.some((e) => e.action === "command_rejected" || e.action === "set_row_field")).toBe(false);
  });
});

