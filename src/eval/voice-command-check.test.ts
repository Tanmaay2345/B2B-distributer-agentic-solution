import { describe, expect, it } from "vitest";
import { runVoiceCommandCheck } from "./voice-command-check";

/** Voice milestone step 2 (offline): one transcript through the app's own command pipeline on synthetic slip s02. */
describe("voice command check", () => {
  const colgate = "Change Colgate quantity to 30 for Raju General Store.";

  it("a clear command becomes a proposal with the number to confirm; nothing is applied without it", async () => {
    const r = await runVoiceCommandCheck({ transcript: colgate });
    expect(r).toMatchObject({ outcome: "proposal_created", proposal: { valueCheck: { field: "quantity", before: "24", value: "30" } }, applied: null, ordersCreated: 0, batchStatus: "in_review" });
    expect(r.audit).toEqual(["document_uploaded (manual)", "extraction_completed (system)", "document_understood (system)", "proposal_created (voice)"]);
  });

  it("confirming with the exact number applies it as a voice change, audited; still no orders", async () => {
    const r = await runVoiceCommandCheck({ transcript: colgate, confirmValue: "30" });
    expect(r.applied).toEqual({ confirmedValue: "30", status: "applied" });
    expect(r.audit.at(-1)).toBe("set_row_field (voice)");
    expect(r.ordersCreated).toBe(0);
  });

  it("a different number than the one heard is refused (D-033): nothing is applied", async () => {
    const r = await runVoiceCommandCheck({ transcript: colgate, confirmValue: "31" });
    expect(r.applied).toBeNull();
    expect(r.refused?.code).toBeTruthy();
    expect(r.audit).not.toContain("set_row_field (voice)");
  });

  it("a misheard product (Gnani's real Stage A transcript) is asked back, never guessed", async () => {
    const r = await runVoiceCommandCheck({ transcript: "change colagate quantity to 34 raju general store", confirmValue: "30" });
    expect(r).toMatchObject({ outcome: "clarification_required", proposal: null, applied: null, ordersCreated: 0 });
    expect(r.audit.at(-1)).toBe("command_rejected (voice)");
  });

  it("an unknown retailer is asked back", async () => {
    const r = await runVoiceCommandCheck({ transcript: "Change Colgate quantity to 30 for Store." });
    expect(r.outcome).toBe("clarification_required");
    expect(r.understood).toMatch(/No retailer matching "Store"/);
  });

  describe("a misheard number (Stage B boosted v01: \"change colgate quantity to 34 raju general store\")", () => {
    const misheard = "change colgate quantity to 34 raju general store";

    it("is proposed with a must-type warning and is never applied by itself", async () => {
      const r = await runVoiceCommandCheck({ transcript: misheard });
      expect(r.proposal?.valueCheck).toMatchObject({ before: "24", value: "34", mustRetype: true });
      expect(r.applied).toBeNull();
    });

    it("confirming the intended 30 against the heard 34 is refused: nothing changes", async () => {
      const r = await runVoiceCommandCheck({ transcript: misheard, confirmValue: "30" });
      expect(r.refused).toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      expect(r.refused!.message).toMatch(/not the proposed quantity \(34\)/);
      expect(r.audit).not.toContain("set_row_field (voice)");
    });

    it("correcting to 30 supersedes the misheard proposal; confirming 30 applies 30, fully audited, no orders", async () => {
      const r = await runVoiceCommandCheck({ transcript: misheard, correctValue: "30", confirmValue: "30" });
      expect(r.corrected).toEqual({ from: "34", to: "30" });
      expect(r.applied).toEqual({ confirmedValue: "30", status: "applied" });
      expect(r.audit).toEqual(["document_uploaded (manual)", "extraction_completed (system)", "document_understood (system)", "proposal_created (voice)", "proposal_created (voice)", "proposal_superseded (voice)", "set_row_field (voice)"]);
      expect(r.ordersCreated).toBe(0);
    });
  });

  it.each([
    ["thirty for", "change colgate quantity to thirty for raju general store", "30", true], // spoken: always typed (D-052)
    ["thirty four", "change colgate quantity to thirty four raju general store", "34", true],
  ])("verbatim-style number words (%s) are read safely", async (_n, transcript, value, mustRetype) => {
    const r = await runVoiceCommandCheck({ transcript });
    expect(r.proposal?.valueCheck?.value).toBe(value);
    expect(r.proposal?.valueCheck?.mustRetype).toBe(mustRetype);
  });

  it("a request to approve only asks: no orders are created by voice", async () => {
    const r = await runVoiceCommandCheck({ transcript: "Prepare the draft orders." });
    expect(r.outcome).toBe("approval_requested");
    expect(r.ordersCreated).toBe(0);
    expect(r.batchStatus).toBe("in_review");
  });
});
