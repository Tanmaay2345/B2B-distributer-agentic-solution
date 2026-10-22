import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav, wavFromPcm16 } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { GnaniSpeechToText } from "./gnani";
import { MockSpeechToText, RuleBasedInterpreter } from "./offline";
import { biasVocabulary, SpeechError, wavDurationSeconds, type CommandInterpreter } from "./ports";

/**
 * Voice assistant end to end with the offline mock speech provider (no network):
 * audio → transcription → interpretation → validation → proposal → confirmation →
 * shared executor, for the seven supported commands and the safety requirements.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string | null, unit = "pkt") => ({
  product_name: f("present", name),
  quantity: qty === null ? f("missing") : f("present", qty),
  unit: f("present", unit),
  selling_rate: f("missing"),
  discount_or_scheme: f("missing"),
});
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Cooking Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Sharma Traders"), delivery_date_or_instructions: f("missing"), rows: [row("Lux Soap 100g", "4", "box"), row("Saffola Oil 1L", "2")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt 1kg", "20"), row("Parle-G 70g", null)] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const CLEAN: ExtractionOutput = { ...SLIP, retailer_groups: SLIP.retailer_groups.map((g) => ({ ...g, rows: g.rows.filter((r) => r.quantity.status === "present") })) };

const A = { userId: "anita", orgId: "org-a" };
const A2 = { userId: "arjun", orgId: "org-a" };
const B = { userId: "bharat", orgId: "org-b" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

let dir: string;
let speech: MockSpeechToText;
let interpretCalls: number;

function setup(slip = SLIP) {
  speech = new MockSpeechToText({}, { echo: true });
  interpretCalls = 0;
  const rules = new RuleBasedInterpreter();
  const interpreter: CommandInterpreter = { provider: "rules", interpret: (t, c) => (interpretCalls++, rules.interpret(t, c)) };
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(slip),
    speech,
    interpreter,
    now: () => new Date("2026-10-19T09:00:00Z"),
  });
  return { core, a: core.forActor(A), a2: core.forActor(A2), b: core.forActor(B) };
}
type Api = ReturnType<typeof setup>["a"];

async function reviewed(s: Api, n = 1) {
  const up = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  return s.runExtraction(up.id);
}

/** Speaks a command through the whole pipeline (mock speech, rules interpreter). */
async function say(s: Api, batchId: string, sentence: string, extra: { focusedRowId?: string; requestId?: string } = {}) {
  const t = await s.transcribe({ audio: textAsWav(sentence), batchId });
  return s.interpretCommand(batchId, { transcriptionId: t.id, requestId: extra.requestId, context: extra.focusedRowId ? { focusedRowId: extra.focusedRowId } : undefined });
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}

const proposalOf = (o: ActionOutcome) => {
  if (o.status !== "proposal_created") throw new Error(`expected proposal, got ${o.status}: ${JSON.stringify(o)}`);
  return o.proposal;
};
const line = (b: { review: { rows: { id: string; productName: { value: string | null }; groupId: string | null; quantity: { value: number | null } }[] } | null }, product: string) =>
  b.review!.rows.find((r) => r.productName.value === product)!;
const groupId = (b: { review: { groups: { id: string; retailerName: { value: string | null } }[] } | null }, name: string) => b.review!.groups.find((g) => g.retailerName.value === name)!.id;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-voice-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the seven supported commands, spoken through the mock provider", () => {
  it("1. changes a quantity only after confirmation, and audits it as a voice change", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await say(a, batch.id, "Change cooking oil quantity to 12 for Sharma General Store."));
    expect(p.action).toMatchObject({ action: "update_order_line", product: "cooking oil", field: "quantity", new_value: "12", retailer: "Sharma General Store" });
    expect(p.via).toBe("voice");
    expect(p.transcript).toBe("Change cooking oil quantity to 12 for Sharma General Store.");
    expect(line((await a.view(batch.id)).batch, "Fortune Cooking Oil 1L").quantity.value).toBe(6); // unchanged

    const done = await a.confirmProposal(batch.id, p.id, { confirmedValue: p.valueCheck!.value });
    expect(line(done.view.batch, "Fortune Cooking Oil 1L").quantity.value).toBe(12);
    const ev = (await a.audit(batch.id)).find((e) => e.action === "set_row_field")!;
    expect(ev).toMatchObject({ actor: { userId: "anita", via: "voice" }, proposalId: p.id, before: { value: "6" }, after: { value: "12" } });
  });

  it("2. lists the products that need review without changing anything", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await say(a, batch.id, "Show all products that need review");
    expect(o).toMatchObject({ status: "answer", query: "needs_review" });
    if (o.status !== "answer") throw new Error();
    expect(o.items.map((i) => i.message).join(" ")).toMatch(/Parle-G/);
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
  });

  it("3. moves a line to another retailer after confirmation", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await say(a, batch.id, "Move Tata Salt to Sharma Traders"));
    expect(p.preview.question).toMatch(/^Move the line "Tata Salt 1kg" from Gupta Kirana to Sharma Traders\?/);
    const done = await a.confirmProposal(batch.id, p.id);
    expect(line(done.view.batch, "Tata Salt 1kg").groupId).toBe(groupId(batch, "Sharma Traders"));
  });

  it("4. removes the selected line (\"this product\"), and cancelling keeps it", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const lux = line(batch, "Lux Soap 100g");
    const p = proposalOf(await say(a, batch.id, "Remove this product from the order.", { focusedRowId: lux.id }));
    expect(p.ops).toEqual([{ op: "delete_row", rowId: lux.id }]);
    expect(p.preview.question).toMatch(/^Delete the line "Lux Soap 100g" for Sharma Traders\?/);

    // Destructive-command cancellation: rejected → data unchanged, rejection audited.
    const rejected = await a.rejectProposal(batch.id, p.id);
    expect(rejected.status).toBe("rejected");
    expect(line(rejected.view.batch, "Lux Soap 100g")).toBeTruthy();
    expect(rejected.view.batch.revision).toBe(batch.revision);
    expect((await a.audit(batch.id)).some((e) => e.action === "proposal_rejected" && e.proposalId === p.id)).toBe(true);
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("PROPOSAL_CLOSED");
  });

  it("5. undoes the speaker's own last change (field, then move)", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    await a.confirmProposal(batch.id, proposalOf(await say(a, batch.id, "Set Maggi quantity to 15")).id, { confirmedValue: "15" });
    const undo = proposalOf(await say(a, batch.id, "Undo my last change."));
    expect(undo.action).toMatchObject({ action: "revert_change" });
    expect(undo.preview.question).toMatch(/^Undo the change to the quantity of "Maggi 70g"/);
    const v = await a.confirmProposal(batch.id, undo.id);
    expect(line(v.view.batch, "Maggi 70g").quantity.value).toBe(10);

    await a.confirmProposal(batch.id, proposalOf(await say(a, batch.id, "Move Tata Salt to Sharma Traders")).id);
    const back = proposalOf(await say(a, batch.id, "undo"));
    expect(back.action).toMatchObject({ action: "move_order_line", to_retailer: { id: groupId(batch, "Gupta Kirana") } });
    const moved = await a.confirmProposal(batch.id, back.id);
    expect(line(moved.view.batch, "Tata Salt 1kg").groupId).toBe(groupId(batch, "Gupta Kirana"));
  });

  it("5b. never undoes another user's change, and explains when there is nothing to undo", async () => {
    const { a, a2 } = setup();
    const batch = await reviewed(a);
    await a.confirmProposal(batch.id, proposalOf(await say(a, batch.id, "Set Maggi quantity to 15")).id, { confirmedValue: "15" });
    const o = await say(a2, batch.id, "Undo my last change");
    expect(o).toMatchObject({ status: "unsupported" });
    if (o.status !== "unsupported") throw new Error();
    expect(o.reason).toMatch(/not made any change/);
    expect((await a.audit(batch.id)).some((e) => e.action === "command_rejected" && e.actor.userId === "arjun")).toBe(true);
  });

  it("6. tells which information is missing", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await say(a, batch.id, "Tell me which information is missing.");
    expect(o).toMatchObject({ status: "answer", query: "missing_info", message: "1 required detail is missing." });
  });

  it("7. 'approve this order' never approves by itself: blocked documents are explained, clean ones wait for the approval step", async () => {
    const { a } = setup();
    const blocked = await reviewed(a);
    const o = await say(a, blocked.id, "Approve this order.");
    expect(o).toMatchObject({ status: "approval_requested", proposed: { canConfirm: false } });
    expect((await a.view(blocked.id)).batch.status).toBe("in_review");
    expect((await a.audit(blocked.id)).some((e) => e.action === "command_rejected" && (e.after as { outcome: string }).outcome === "approval_blocked")).toBe(true);

    const { a: c } = setup(CLEAN);
    const clean = await reviewed(c, 2);
    const ok = await say(c, clean.id, "Approve this order.");
    if (ok.status !== "approval_requested") throw new Error(ok.status);
    expect(ok.proposed.canConfirm).toBe(true);
    expect(ok.message).toMatch(/Nothing is invoiced, posted or charged/);
    expect((await c.view(clean.id)).batch.status).toBe("in_review"); // still waiting for the employee
    expect((await c.view(clean.id)).orders).toHaveLength(0);
    const approved = await c.confirm(clean.id, ok.proposed.revision); // the normal approval step
    expect(approved.batch.status).toBe("populated");
    expect(approved.orders).toHaveLength(3); // still one draft per retailer
  });
});

describe("ambiguity, invalid values and out-of-scope requests", () => {
  it("asks which retailer when the spoken name matches several, and changes nothing", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await say(a, batch.id, "Change cooking oil quantity to 12 for Sharma Store");
    expect(o).toMatchObject({ status: "clarification_required", slot: "retailer", reason: "ambiguous" });
    if (o.status !== "clarification_required") throw new Error();
    expect(o.candidates.map((c) => c.label).sort()).toEqual(["Sharma General Store", "Sharma Traders"]);
    expect(o.action).toMatchObject({ action: "update_order_line", retailer: "Sharma Store" });
    // The employee picks one: previewing that id gives a normal proposal.
    const picked = proposalOf(await a.previewAction(batch.id, { ...o.action, retailer: { id: o.candidates.find((c) => c.label === "Sharma General Store")!.id } }));
    expect(picked.preview.changes[0]).toMatchObject({ after: { value: "12" } });
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
    expect((await a.audit(batch.id)).filter((e) => e.action === "command_rejected")).toHaveLength(1);
  });

  it("asks which product when a name is ambiguous or unknown", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    expect(await say(a, batch.id, "Remove Colgate toothpaste")).toMatchObject({ status: "clarification_required", slot: "product", reason: "not_found" });
    const o = await say(a, batch.id, "Remove oil");
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", reason: "ambiguous" });
    if (o.status !== "clarification_required") throw new Error();
    expect(o.candidates.map((c) => c.label).sort()).toEqual(["Fortune Cooking Oil 1L — Sharma General Store", "Saffola Oil 1L — Sharma Traders"]);
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
  });

  it("asks which product for 'this product' when no line is selected, or the selection is not on this document", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const other = await reviewed(a, 2);
    expect(await say(a, batch.id, "Remove this product")).toMatchObject({ status: "clarification_required", slot: "product" });
    expect(await say(a, batch.id, "Remove this product", { focusedRowId: line(other, "Lux Soap 100g").id })).toMatchObject({ status: "clarification_required" });
    expect((await a.view(batch.id)).batch.review!.rows).toHaveLength(6);
  });

  it.each([
    ["negative", "Set Maggi quantity to -3"],
    ["zero", "Set Maggi quantity to zero"],
    ["too large", "Set Maggi quantity to 1000000"],
  ])("refuses an invalid quantity (%s), audits the rejection and changes nothing", async (_, sentence) => {
    const { a } = setup();
    const batch = await reviewed(a);
    expect(await code(say(a, batch.id, sentence))).toBe("VALIDATION_FAILED");
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
    const ev = (await a.audit(batch.id)).find((e) => e.action === "command_rejected")!;
    expect(ev.after).toMatchObject({ outcome: "invalid", transcript: sentence });
  });

  it("refuses a quantity that is not a number before anything is proposed", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await say(a, batch.id, "Set Maggi quantity to lots");
    expect(o).toMatchObject({ status: "unsupported" });
    if (o.status !== "unsupported") throw new Error();
    expect(o.reason).toMatch(/did not hear a number/);
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
    expect((await a.audit(batch.id)).find((e) => e.action === "command_rejected")!.after).toMatchObject({ outcome: "unsupported" });
  });

  it.each(["Create an invoice for Sharma Traders", "Approve the order and post it", "Give Gupta Kirana 30 days credit", "Mark the payment as received"])(
    "refuses financial or posting requests: %j",
    async (sentence) => {
      const { a } = setup();
      const batch = await reviewed(a);
      expect(await say(a, batch.id, sentence)).toMatchObject({ status: "unsupported" });
      expect((await a.view(batch.id)).batch.status).toBe("in_review");
    },
  );
});

describe("retries, duplicates and authorization", () => {
  it("a retried command returns the same proposal without interpreting it again; confirming twice applies once", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const t = await a.transcribe({ audio: textAsWav("Set Maggi quantity to 15"), requestId: "rec-000001" });
    const again = await a.transcribe({ audio: textAsWav("Set Maggi quantity to 15"), requestId: "rec-000001" });
    expect(again.id).toBe(t.id);
    expect(speech.calls).toBe(1);

    const first = proposalOf(await a.interpretCommand(batch.id, { transcriptionId: t.id, requestId: "cmd-000001" }));
    const retry = await a.interpretCommand(batch.id, { transcriptionId: t.id, requestId: "cmd-000001" });
    expect(retry).toMatchObject({ status: "proposal_created", replayed: true, proposal: { id: first.id } });
    expect(interpretCalls).toBe(1);
    expect(await code(a.interpretCommand(batch.id, { text: "Set Maggi quantity to 99", requestId: "cmd-000001" }))).toBe("IDEMPOTENCY_KEY_REUSED");

    await a.confirmProposal(batch.id, first.id, { confirmedValue: first.valueCheck!.value });
    const twice = await a.confirmProposal(batch.id, first.id);
    expect(twice.alreadyDecided).toBe(true);
    expect((await a.audit(batch.id)).filter((e) => e.action === "set_row_field")).toHaveLength(1);
  });

  it("another organisation cannot use a transcription, a document or a proposal", async () => {
    const { a, b } = setup();
    const batch = await reviewed(a);
    const t = await a.transcribe({ audio: textAsWav("Set Maggi quantity to 15") });
    const p = proposalOf(await a.interpretCommand(batch.id, { transcriptionId: t.id }));
    const theirs = await reviewed(b, 9);
    expect(await code(b.interpretCommand(theirs.id, { transcriptionId: t.id }))).toBe("NOT_FOUND");
    expect(await code(b.interpretCommand(batch.id, { text: "Set Maggi quantity to 1" }))).toBe("NOT_FOUND");
    expect(await code(b.transcribe({ audio: textAsWav("hello"), batchId: batch.id }))).toBe("NOT_FOUND");
    expect(await code(b.confirmProposal(batch.id, p.id))).toBe("NOT_FOUND");
    expect(line((await a.view(batch.id)).batch, "Maggi 70g").quantity.value).toBe(10);
  });
});

describe("audio and provider failures leave data unchanged", () => {
  it("refuses WAV recordings over 30 seconds before calling the provider", async () => {
    const { a } = setup();
    const long = wavFromPcm16(new Uint8Array(31 * 32_000));
    expect(wavDurationSeconds(long)).toBeCloseTo(31);
    expect(await code(a.transcribe({ audio: long }))).toBe("AUDIO_TOO_LONG");
    expect(speech.calls).toBe(0);
  });

  it.each([
    ["timeout", new SpeechError("TIMEOUT", "The speech service did not answer within 30 seconds.")],
    ["unavailable", new SpeechError("UNAVAILABLE", "The speech service is temporarily unavailable (503).")],
    ["empty", new SpeechError("EMPTY_TRANSCRIPT", "No speech was recognised.")],
  ])("maps a provider %s to SPEECH_FAILED with a reason", async (_, err) => {
    const { core, a } = setup();
    const batch = await reviewed(a);
    (core as unknown as { deps: { speech: unknown } }).deps.speech = new MockSpeechToText({ "*": err });
    const e = await a.transcribe({ audio: textAsWav("x") }).catch((x) => x);
    expect(e).toBeInstanceOf(ServiceError);
    expect(e).toMatchObject({ code: "SPEECH_FAILED", details: { reason: err.code } });
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
  });
});

describe("Gnani adapter (fake fetch, no network)", () => {
  const KEY = "test-key-not-real-0000";
  const ok = () => new Response(JSON.stringify({ success: true, request_id: "r1", transcript: "set maggi quantity to 5" }), { status: 200 });

  it("sends the documented fields, the key only as X-API-Key-ID, and the document's names as bias_list", async () => {
    let seen: { url: string; headers: Record<string, string>; form: FormData } | null = null;
    const g = new GnaniSpeechToText({
      apiKey: KEY,
      fetchFn: (async (url: string, init: RequestInit) => {
        seen = { url, headers: init.headers as Record<string, string>, form: init.body as FormData };
        return ok();
      }) as unknown as typeof fetch,
    });
    const vocabulary = biasVocabulary(["Sharma General Store", "Parle-G 70g", "Tata Salt 1kg"]);
    expect(vocabulary).toEqual(["Sharma", "General", "Store", "Parle", "Tata", "Salt"]);
    const r = await g.transcribe({ audio: textAsWav("x"), mimeType: "audio/wav", language: "en-IN", requestId: "q", vocabulary });
    expect(r.transcript).toBe("set maggi quantity to 5");
    expect(seen!.url).toBe("https://api.vachana.ai/stt/v3");
    expect(seen!.headers).toEqual({ "X-API-Key-ID": KEY });
    expect(seen!.form.get("language_code")).toBe("en-IN");
    expect(seen!.form.get("format")).toBe("transcribe");
    expect(JSON.parse(seen!.form.get("bias_list") as string)).toEqual(vocabulary);
  });

  it("reports a timeout clearly and never includes the key in errors", async () => {
    const g = new GnaniSpeechToText({
      apiKey: KEY,
      fetchFn: (async () => {
        throw Object.assign(new Error(`aborted ${KEY}`), { name: "TimeoutError" });
      }) as unknown as typeof fetch,
    });
    const e = await g.transcribe({ audio: textAsWav("x"), mimeType: "audio/wav", language: "en-IN", requestId: "q" }).catch((x) => x);
    expect(e).toMatchObject({ code: "TIMEOUT" });
    expect(e.message).toMatch(/did not answer within 30 seconds/);
    expect(e.message).not.toContain(KEY);
  });
});

describe("a product named under the wrong retailer", () => {
  it("says where the product actually is and offers it, instead of a bare 'not found'", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await say(a, batch.id, "Change Tata Salt quantity to 5 for Sharma Traders");
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", message: `"Tata Salt" is not on the order for Sharma Traders. Which line did you mean?` });
    if (o.status !== "clarification_required") throw new Error();
    expect(o.candidates).toEqual([{ id: line(batch, "Tata Salt 1kg").id, label: "Tata Salt 1kg — Gupta Kirana" }]);
    const { retailer: _ignored, ...rest } = o.action as { retailer?: unknown };
    const picked = proposalOf(await a.previewAction(batch.id, { ...rest, product: { id: o.candidates[0].id } }));
    expect(picked.ops).toEqual([{ op: "set_row_field", rowId: line(batch, "Tata Salt 1kg").id, field: "quantity", status: "present", value: "5" }]);
  });
});
