import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { MockSpeechToText, RuleBasedInterpreter } from "./offline";

/**
 * Every kind of spoken-command outcome (D-051/D-052), through the service with a mock recogniser that
 * "hears" the given sentence: success, incomplete, ambiguous, cancelled, rejected, another retailer's
 * line, an added line and a delivery instruction. After each, the stored document is read back.
 * Synthetic data, temporary files, no network.
 */

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f(name), quantity: f(qty), unit: f("pcs"), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Colgate 200g", "6"), row("Dettol Soap 75g", "1")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-outcomes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
    now: () => new Date("2026-10-24T09:00:00Z"),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const b = core.forActor({ userId: "bharat", orgId: "org-b" });
  const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]), originalName: "s.png" });
  const batch = await a.runExtraction(up.id);
  return { a, b, id: batch.id };
}
type Api = Awaited<ReturnType<typeof setup>>["a"];
const say = async (a: Api, batchId: string, sentence: string) => {
  const t = await a.transcribe({ audio: textAsWav(sentence), batchId });
  return a.interpretCommand(batchId, { transcriptionId: t.id });
};
const proposalOf = (o: ActionOutcome) => {
  if (o.status !== "proposal_created") throw new Error(`expected proposal, got ${JSON.stringify(o)}`);
  return o.proposal;
};
async function code(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}
/** Everything a command could change: quantities, rows, delivery instructions, orders. */
const snapshot = async (a: Api, id: string) => {
  const v = await a.view(id);
  return {
    rows: v.batch.review!.rows.map((r) => `${r.productName.value}=${r.quantity.value}`).sort(),
    delivery: v.batch.review!.groups.map((g) => g.deliveryOrInstructions.value),
    orders: v.orders.length,
    status: v.batch.status,
  };
};

describe("spoken command outcomes", () => {
  it("success: the spoken number is never pre-filled; applied only with that number typed; audited as voice", async () => {
    const { a, id } = await setup();
    const p = proposalOf(await say(a, id, "Change Dettol quantity to 9 for Raju General Store"));
    expect(p.valueCheck).toEqual({ field: "quantity", value: "9", before: "1", mustRetype: true });
    expect(await code(a.confirmProposal(id, p.id))).toBe("CONFIRMATION_REQUIRED");
    expect(await code(a.confirmProposal(id, p.id, { confirmedValue: "8" }))).toBe("CONFIRMATION_REQUIRED");
    expect((await snapshot(a, id)).rows).toContain("Dettol Soap 75g=1");
    await a.confirmProposal(id, p.id, { confirmedValue: "9" });
    expect((await snapshot(a, id)).rows).toContain("Dettol Soap 75g=9");
    const audit = await a.audit(id);
    expect(audit.filter((e) => e.action === "confirmation_refused")).toHaveLength(2);
    expect(audit.find((e) => e.action === "set_row_field")?.actor.via).toBe("voice");
  });

  it("incomplete: missing quantity, product or unit is refused with the missing part named; nothing changes", async () => {
    const { a, id } = await setup();
    const before = await snapshot(a, id);
    expect(await say(a, id, "Raju General Store ke liye Dettol quantity kar do")).toMatchObject({ status: "unsupported" });
    expect(await say(a, id, "Raju General Store ke liye quantity thirty kar do")).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/^Which product\?/) });
    expect(await say(a, id, "Raju General Store lai Vim Bar de 30 add kar do")).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/No unit was heard/) });
    expect(await say(a, id, "Raju General Store lai Vim Bar de boxes add kar do")).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/No quantity was heard/) });
    expect(await snapshot(a, id)).toEqual(before);
  });

  it("ambiguous: two Colgate lines → asked, none picked; the chosen line's number must still be typed", async () => {
    const { a, id } = await setup();
    const o = await say(a, id, "Change Colgate quantity to 30 for Raju General Store");
    if (o.status !== "clarification_required") throw new Error(JSON.stringify(o));
    expect(o.candidates.map((c) => c.label).sort()).toEqual(["Colgate 100g", "Colgate 200g"]);
    expect(o.clarificationId).toBeTruthy();
    const chosen = proposalOf(await a.resolveClarification(id, o.clarificationId!, o.candidates.find((c) => c.label === "Colgate 200g")!.id));
    expect(chosen.valueCheck).toMatchObject({ before: "6", value: "30", mustRetype: true });
    expect((await snapshot(a, id)).rows).toEqual(expect.arrayContaining(["Colgate 100g=24", "Colgate 200g=6"]));
  });

  it("cancelled: a cancelled question cannot be answered later; nothing changes", async () => {
    const { a, id } = await setup();
    const before = await snapshot(a, id);
    const o = await say(a, id, "Change Colgate quantity to 30 for Raju General Store");
    if (o.status !== "clarification_required") throw new Error(JSON.stringify(o));
    await a.cancelClarification(id, o.clarificationId!);
    expect(await code(a.resolveClarification(id, o.clarificationId!, o.candidates[0].id))).toBe("CLARIFICATION_CLOSED");
    expect(await snapshot(a, id)).toEqual(before);
    expect((await a.audit(id)).map((e) => e.action)).toContain("clarification_cancelled");
  });

  it("rejected: a rejected proposal cannot be confirmed afterwards, even with the right number; nothing changes", async () => {
    const { a, id } = await setup();
    const before = await snapshot(a, id);
    const p = proposalOf(await say(a, id, "Change Dettol quantity to 9 for Raju General Store"));
    await a.rejectProposal(id, p.id);
    expect(await code(a.confirmProposal(id, p.id, { confirmedValue: "9" }))).toBe("PROPOSAL_CLOSED");
    expect(await snapshot(a, id)).toEqual(before);
  });

  it("another retailer: a line on Raju's order is not changed by a command naming Annapurna, and is not offered as a choice", async () => {
    const { a, b, id } = await setup();
    const before = await snapshot(a, id);
    const o = await say(a, id, "Change Dettol quantity to 9 for Annapurna Stores");
    expect(o).toMatchObject({ status: "clarification_required", clarificationId: null });
    expect(await snapshot(a, id)).toEqual(before);
    // Another organisation cannot command this document at all.
    expect(await code(b.interpretCommand(id, { text: "Change Dettol quantity to 9 for Raju General Store" }))).toBe("NOT_FOUND");
  });

  it("added line: the spoken quantity must be typed; it can be corrected, and only the corrected number is saved", async () => {
    const { a, id } = await setup();
    const p = proposalOf(await say(a, id, "Raju General Store lai Vim Bar de 30 pcs add kar do"));
    expect(p.valueCheck).toEqual({ field: "quantity", value: "30", before: null, mustRetype: true, alternatives: ["13"] });
    expect(await code(a.confirmProposal(id, p.id))).toBe("CONFIRMATION_REQUIRED");
    expect((await snapshot(a, id)).rows.some((r) => r.startsWith("vim bar"))).toBe(false);
    const corrected = proposalOf(await a.correctProposal(id, p.id, "20"));
    expect(corrected.valueCheck).toMatchObject({ value: "20", mustRetype: false }); // the employee typed it
    expect(await code(a.confirmProposal(id, p.id, { confirmedValue: "30" }))).toBe("PROPOSAL_CLOSED"); // superseded
    await a.confirmProposal(id, corrected.id, { confirmedValue: "20" });
    const rows = (await snapshot(a, id)).rows;
    expect(rows).toContain("vim bar=20"); // named as heard (lower-case transcript); not matched to a catalogue
    expect(rows.filter((r) => r.startsWith("vim bar"))).toHaveLength(1);
  });

  it("delivery instruction: saved to the retailer's delivery field exactly as spoken, only after confirmation", async () => {
    const { a, id } = await setup();
    const p = proposalOf(await say(a, id, "Raju General Store ke liye kal delivery rakhna"));
    expect(p.valueCheck).toBeNull(); // text, not a number
    expect((await snapshot(a, id)).delivery).toEqual([null, null]);
    await a.confirmProposal(id, p.id);
    expect((await snapshot(a, id)).delivery).toEqual([null, "kal delivery rakhna"]);
  });

  it("a delivery clause attached to a change is reported as not saved, and is not saved", async () => {
    const { a, id } = await setup();
    const p = proposalOf(await say(a, id, "Raju General Store ke liye Dettol quantity nau kar do, te kal delivery rakhna"));
    expect(p.reasons.join(" ")).toMatch(/Not saved: "kal delivery rakhna"/);
    await a.confirmProposal(id, p.id, { confirmedValue: "9" });
    expect(await snapshot(a, id)).toMatchObject({ delivery: [null, null] });
    expect((await snapshot(a, id)).rows).toContain("Dettol Soap 75g=9");
  });
});
