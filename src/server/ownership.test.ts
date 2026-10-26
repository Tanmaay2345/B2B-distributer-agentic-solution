import { textAsWav } from "@/lib/wav";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * Review v1.6: a request id or transcription belongs to the user who created it.
 * Another member of the same organisation must not replay, take over or be credited
 * with it (extends D-037). Synthetic data only; no network.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Maggi 70g", "10", "box"), row("Tata Salt 1kg", "20")] }],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const RAVI = { userId: "ravi", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
// A valid PCM WAV whose payload the echo mock reads back as the transcript (WAV checks, P-027).
const wav = textAsWav;

let dir: string;
let speech: MockSpeechToText;
let core: BatchService;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ownership-"));
  speech = new MockSpeechToText({}, { echo: true });
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    speech,
    interpreter: new RuleBasedInterpreter(),
  });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    return (e as { code?: string }).code ?? "THROWN";
  }
}
async function reviewed() {
  const a = core.forActor(ANITA);
  const b = await a.upload({ bytes: PNG, originalName: "slip.png" });
  return a.runExtraction(b.id);
}

describe("request ids are bound to the user who used them", () => {
  it("another user reusing an edit's requestId is refused, not told it was replayed", async () => {
    const b = await reviewed();
    const maggi = b.review!.rows[0];
    const op = { op: "set_row_field" as const, rowId: maggi.id, field: "quantity" as const, status: "present" as const, value: "12" };
    await core.forActor(ANITA).submitEdit(b.id, op, b.revision, "req-00000001");
    expect(await code(core.forActor(RAVI).submitEdit(b.id, op, b.revision + 1, "req-00000001"))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.requestId === "req-00000001").map((e) => e.actor.userId)).toEqual(["anita"]);
    // The original user's retry is still an idempotent replay.
    const retry = await core.forActor(ANITA).submitEdit(b.id, op, b.revision, "req-00000001");
    expect(retry).toMatchObject({ status: "applied", replayed: true });
  });

  it("another user reusing a destructive edit's requestId does not receive the first user's proposal", async () => {
    const b = await reviewed();
    const del = { op: "delete_row" as const, rowId: b.review!.rows[1].id };
    const first = await core.forActor(ANITA).submitEdit(b.id, del, b.revision, "req-00000002");
    expect(first.status).toBe("proposal_created");
    expect(await code(core.forActor(RAVI).submitEdit(b.id, del, b.revision, "req-00000002"))).toBe("IDEMPOTENCY_KEY_REUSED");
    const again = await core.forActor(ANITA).submitEdit(b.id, del, b.revision, "req-00000002");
    expect(again.status === "proposal_created" && first.status === "proposal_created" && again.proposal.id === first.proposal.id).toBe(true);
  });
});

describe("transcriptions belong to the user who recorded them", () => {
  it("another user cannot turn someone else's recording into a voice proposal", async () => {
    const b = await reviewed();
    const t = await core.forActor(ANITA).transcribe({ audio: wav("change the Maggi quantity for Sharma General Store to 12") });
    expect(await code(core.forActor(RAVI).interpretCommand(b.id, { transcriptionId: t.id }))).toBe("FORBIDDEN");
    const own = await core.forActor(ANITA).interpretCommand(b.id, { transcriptionId: t.id });
    expect(own.status).toBe("proposal_created");
  });

  it("another user reusing a transcription requestId gets neither the transcript nor a new provider call", async () => {
    const audio = wav("remove Maggi");
    await core.forActor(ANITA).transcribe({ audio, requestId: "req-00000003" });
    const calls = speech.calls;
    expect(await code(core.forActor(RAVI).transcribe({ audio, requestId: "req-00000003" }))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(speech.calls).toBe(calls);
    expect((await core.forActor(ANITA).transcribe({ audio, requestId: "req-00000003" })).transcript).toBe("remove Maggi");
  });
});
