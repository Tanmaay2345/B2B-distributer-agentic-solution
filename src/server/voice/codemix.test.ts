import { describe, expect, it } from "vitest";
import { runVoiceCommandCheck } from "@/eval/voice-command-check";
import { fromCodeMixed } from "./codemix";
import { RuleBasedInterpreter } from "./offline";

/**
 * Code-mixed Hindi/Punjabi/English commands (D-050). The "real" transcripts are the ones Gnani en-IN
 * returned on 2026-10-24 for the synthetic Hindi-voice recordings c01–c04; the rest are hand-written.
 */
const ctx = { retailers: ["Raju General Store", "Annapurna Stores", "New Bharat Kirana"], products: [{ name: "Colgate 100g", retailer: "Raju General Store" }] };
const interpret = (t: string) => new RuleBasedInterpreter().interpret(t, ctx);

describe("code-mixed commands → the interpreter's English forms", () => {
  it("c01 'ke liye … quantity thirty kar do' → change quantity to 30, with what was understood", async () => {
    const r = await interpret("Raju General Store ke liye Colgate quantity thirty kar do.");
    expect(r).toMatchObject({ kind: "action", action: { action: "update_order_line", retailer: "raju general store", product: "colgate", field: "quantity", new_value: "30" } });
    expect(r.kind === "action" && r.notes?.[0]).toMatch(/Understood from mixed Hindi\/Punjabi\/English as: "change colgate quantity to 30 for raju general store"/);
  });

  it("c02 Punjabi 'lai … de thirty boxes add kar do' → add 30 boxes", async () => {
    expect(await interpret("Raju General Store lai Colgate de thirty boxes add kar do.")).toMatchObject({ kind: "action", action: { action: "add_order_line", quantity: "30", product_name: "colgate", retailer: "raju general store" } });
  });

  it("c03 the delivery clause is NOT saved with the quantity change; the note says how to save it", async () => {
    const r = await interpret("Raju General Store ke liye Colgate quantity thirty karo, te kal delivery rakhna.");
    expect(r).toMatchObject({ kind: "action", action: { action: "update_order_line", new_value: "30" } });
    expect(r.kind === "action" && r.notes?.join(" ")).toMatch(/Not saved: "kal delivery rakhna"\. A delivery instruction is saved as its own command — send "raju general store ke liye kal delivery rakhna" next/);
  });

  it("a delivery instruction on its own → the existing update_retailer action, stored exactly as spoken", async () => {
    const r = await interpret("Raju General Store ke liye kal delivery rakhna");
    expect(r).toMatchObject({ kind: "action", action: { action: "update_retailer", retailer: "raju general store", field: "delivery_instructions", new_value: "kal delivery rakhna" } });
    expect(r.kind === "action" && r.notes?.join(" ")).toMatch(/saved exactly as spoken .*"kal" is not turned into a date/);
  });

  it("missing parts are named, not filled in; an unmatched mixed sentence names what was and was not understood", async () => {
    expect(await interpret("Colgate quantity thirty kar do")).toMatchObject({ kind: "action", action: { action: "update_order_line", product: "colgate", new_value: "30" } }); // retailer resolved or asked by the server
    // D-079: a missing part is asked for (one question), not refused.
    expect(await interpret("Raju General Store ke liye quantity thirty kar do")).toMatchObject({ kind: "ask", missing: "product", reason: expect.stringMatching(/^Which product at Raju General Store\?/) });
    expect(await interpret("Raju General Store lai Colgate de thirty add kar do")).toMatchObject({ kind: "ask", missing: "unit", carry: { value: "30" } });
    expect(await interpret("Raju General Store ke liye Colgate ko dekh lo")).toMatchObject({ kind: "unsupported", reason: expect.stringMatching(/I understood the retailer as "raju general store" but could not understand "colgate ko dekh lo"\. Supported mixed-language commands:/) });
  });

  it("c04 'five cartons add karo' with no product → asks which product; nothing changes", async () => {
    expect(await interpret("Sharma Store mein five cartons add karo, baaki kal bhejna.")).toMatchObject({ kind: "unsupported", reason: expect.stringMatching(/^Which product\? "five cartons" for sharma store names no product\. Nothing was changed\./) });
  });

  it("real Gnani transcripts: a misheard product passes through unchanged (asked back by the server), never replaced", async () => {
    expect(await interpret("raju general store ke liye kalgat quantity 30 kar do")).toMatchObject({ kind: "action", action: { product: "kalgat", new_value: "30" } });
    expect(await interpret("raju general store lee kalgat de boxes add kar do")).toMatchObject({ kind: "ask", missing: "value", reason: expect.stringMatching(/How many should be added\?/) });
    expect(await interpret("sharma store mein five cartoons add karo baki kal bhejna")).toMatchObject({ kind: "unsupported", reason: expect.stringMatching(/^Which product\?/) });
  });

  it("numbers: Hindi and Punjabi words in the quantity slot only; 'kar do' is never read as 2; unclear numbers are refused", async () => {
    expect(await interpret("Raju General Store ke liye Colgate quantity tees kar do")).toMatchObject({ action: { new_value: "30" } });
    expect(await interpret("Raju General Store lai Colgate quantity tih karo")).toMatchObject({ action: { new_value: "30" } });
    // D-079: the number is asked for; two numbers are offered as a choice — never one picked.
    expect(await interpret("Raju General Store ke liye Colgate quantity kar do")).toMatchObject({ kind: "ask", missing: "value" });
    expect(await interpret("Raju General Store ke liye Colgate quantity thirty forty kar do")).toMatchObject({ kind: "ask", missing: "which_number", options: ["30", "40"] });
  });

  it("English commands are unchanged (no code-mix note); payments are still refused first", async () => {
    const english = await interpret("Change Colgate quantity to 30 for Raju General Store");
    expect(english).toMatchObject({ kind: "action", action: { new_value: "30" } });
    expect(english.kind === "action" && (english.notes ?? []).some((n) => n.includes("mixed"))).toBe(false);
    expect(await interpret("Raju General Store ke liye payment kar do")).toMatchObject({ kind: "unsupported", reason: expect.stringMatching(/payments/) });
    expect(fromCodeMixed("show documents that need review")).toBeNull();
  });
});

describe("misheard products (D-051): suggested for the person to choose, never chosen by the app", () => {
  it("'kalgat' for Raju General Store → offers Colgate 100g as a choice; nothing proposed or changed yet", async () => {
    const r = await runVoiceCommandCheck({ transcript: "raju general store ke liye kalgat quantity 30 kar do" });
    expect(r).toMatchObject({ outcome: "clarification_required", proposal: null, applied: null, ordersCreated: 0, clarification: { candidates: ["Colgate 100g"], answerable: true } });
    expect(r.clarification!.message).toMatch(/Did you mean "Colgate 100g"\? Choose it to continue; nothing is changed until you confirm/);
  });

  it("choosing Colgate 100g leads to the normal proposal 24 → 30, which still needs the number confirmed", async () => {
    const r = await runVoiceCommandCheck({ transcript: "raju general store ke liye kalgat quantity 30 kar do", choose: "Colgate 100g", confirmValue: "30" });
    expect(r.chosen).toEqual({ label: "Colgate 100g", outcome: "proposal_created" });
    expect(r.proposal?.valueCheck).toMatchObject({ before: "24", value: "30", mustRetype: true }); // the choice does not remove the doubt about the number
    expect(r.target).toMatchObject({ op: "set_row_field", product: "Colgate 100g", retailer: "Raju General Store", field: "quantity", value: "30" });
    expect(r.applied).toEqual({ confirmedValue: "30", status: "applied" });
    expect(r.ordersCreated).toBe(0);
  });

  it("an unknown product gets no suggestion; a product that only exists for another retailer is not offered as a choice", async () => {
    expect((await runVoiceCommandCheck({ transcript: "change pepsodent quantity to 30 for raju general store" })).clarification).toMatchObject({ candidates: [], answerable: false });
    const elsewhere = await runVoiceCommandCheck({ transcript: "change kalgat quantity to 30 for annapurna stores" });
    expect(elsewhere.clarification).toMatchObject({ candidates: [], answerable: false }); // Colgate is not on Annapurna's order
  });

  it("when a variant fits several lines, all are offered and none is picked", async () => {
    const { suggestByVariant } = await import("@/domain/spoken-variants");
    const lines = [{ id: "a", name: "Colgate 100g" }, { id: "b", name: "Colgate Max Fresh 150g" }, { id: "c", name: "Dettol Soap 75g" }];
    expect(suggestByVariant("kalgat", lines).map((l) => l.id)).toEqual(["a", "b"]);
    expect(suggestByVariant("colgate", lines)).toEqual([]); // not a variant: normal matching applies, no suggestion step
    expect(suggestByVariant("pepsodent", lines)).toEqual([]);
  });
});

describe("delivery instruction through the app's confirmation flow", () => {
  it("proposed, applied only after confirmation, audited as a voice change; no orders", async () => {
    const r = await runVoiceCommandCheck({ transcript: "Raju General Store ke liye kal delivery rakhna" });
    expect(r).toMatchObject({ outcome: "proposal_created", applied: null });
    expect(r.proposal!.summary).toBe('Set delivery / instructions to "kal delivery rakhna"');
    const done = await runVoiceCommandCheck({ transcript: "Raju General Store ke liye kal delivery rakhna", confirmValue: "" });
    expect(done.applied).toMatchObject({ status: "applied" });
    expect(done.audit.at(-1)).toBe("set_group_field (voice)");
    expect(done.ordersCreated).toBe(0);
  });
});

describe("through the app's command pipeline (synthetic slip s02, throwaway store, nothing approved)", () => {
  it("c01: proposal 24 → 30 with the number to be TYPED; confirming 30 applies only that change; no orders", async () => {
    const r = await runVoiceCommandCheck({ transcript: "Raju General Store ke liye Colgate quantity thirty kar do.", confirmValue: "30" });
    expect(r.proposal?.valueCheck).toMatchObject({ before: "24", value: "30", mustRetype: true });
    expect(r.applied).toEqual({ confirmedValue: "30", status: "applied" });
    expect(r.ordersCreated).toBe(0);
  });

  it("c03: the unapplied delivery clause is shown with the proposal; real 'kalgat' transcript is asked back", async () => {
    const r = await runVoiceCommandCheck({ transcript: "Raju General Store ke liye Colgate quantity thirty karo, te kal delivery rakhna." });
    expect(r.proposal?.valueCheck?.value).toBe("30");
    const real = await runVoiceCommandCheck({ transcript: "raju general store ke liye kalgat quantity 30 karo thi kal delivery rakhna", confirmValue: "30" });
    expect(real).toMatchObject({ outcome: "clarification_required", applied: null, ordersCreated: 0 });
  });
});
