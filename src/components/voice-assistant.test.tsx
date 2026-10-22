// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textAsWav } from "@/lib/wav";
import { VoiceAssistant, type StartRecording } from "./voice-assistant";

/**
 * The voice control talks only to the existing endpoints and updates the screen
 * only with the view the server returns after a confirmed change.
 */

const PROPOSAL = {
  id: "p1",
  transcript: "Set Maggi quantity to 15",
  reasons: ["Spoken or typed commands are always confirmed before they change data."],
  preview: { summary: 'Set quantity of "Maggi 70g" to 15', question: 'Change the quantity of "Maggi 70g" for Sharma General Store from "10" to "15"?', confirmLabel: "Apply change", changes: [] },
};
const VIEW = { batch: { id: "b1", revision: 3 } };

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply | ((init: RequestInit) => Reply)>;
let calls: { url: string; init: RequestInit }[];

beforeEach(() => {
  calls = [];
  replies = {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[url];
    if (!r) throw new Error(`unexpected request ${url}`);
    const { status = 200, body } = typeof r === "function" ? r(init) : r;
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown): Reply => ({ body: { ok: true, data } });
const err = (status: number, code: string, message: string): Reply => ({ status, body: { ok: false, error: { code, message } } });
const bodyOf = (i: number) => JSON.parse(calls[i].init.body as string);

function setup(props: Partial<Parameters<typeof VoiceAssistant>[0]> = {}) {
  const onView = vi.fn();
  render(<VoiceAssistant batchId="b1" focusedRow={null} disabled={false} onView={onView} {...props} />);
  return { onView, user: userEvent.setup() };
}

async function typeCommand(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByLabelText("Or type it"), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
}

describe("voice assistant control", () => {
  it("starts ready to listen", () => {
    setup();
    expect(screen.getByRole("status").textContent).toContain("Ready to listen");
  });

  it("asks for confirmation and updates the screen only after the server applied the change", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: PROPOSAL });
    replies["/api/batches/b1/proposals/p1/confirm"] = ok({ status: "applied", view: VIEW });
    const { user, onView } = setup();
    await typeCommand(user, "Set Maggi quantity to 15");

    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Confirmation required");
    expect(screen.getByText(/Heard:/).closest("p")!.textContent).toContain("Set Maggi quantity to 15");
    expect(bodyOf(0)).toMatchObject({ text: "Set Maggi quantity to 15" });
    expect(bodyOf(0).requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(onView).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Completed successfully"));
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView).toHaveBeenCalledWith(VIEW);
  });

  it("cancelling rejects the proposal on the server and changes nothing on screen", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: PROPOSAL });
    replies["/api/batches/b1/proposals/p1/reject"] = ok({ status: "rejected" });
    const { user, onView } = setup();
    await typeCommand(user, "Set Maggi quantity to 15");
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/batches/b1/proposals/p1/reject"));
    expect(screen.getByText("Cancelled. Nothing was changed.")).toBeTruthy();
    expect(onView).not.toHaveBeenCalled();
  });

  it("shows a failure with retry and leaves the screen unchanged when applying fails", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: PROPOSAL });
    replies["/api/batches/b1/proposals/p1/confirm"] = err(409, "CONFLICT", "The document changed while this change was being applied.");
    const { user, onView } = setup();
    await typeCommand(user, "Set Maggi quantity to 15");
    await user.click(await screen.findByRole("button", { name: "Apply change" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed — retry available"));
    expect(screen.getByText(/document changed.*Nothing was changed\./)).toBeTruthy();
    expect(onView).not.toHaveBeenCalled();
  });

  it("retries a failed request with the same idempotency key", async () => {
    let n = 0;
    replies["/api/batches/b1/commands"] = () => (++n === 1 ? err(503, "INTERPRETER_FAILED", "The command service is busy.") : ok({ status: "proposal_created", proposal: PROPOSAL }));
    const { user } = setup();
    await typeCommand(user, "Set Maggi quantity to 15");
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByRole("alertdialog");
    expect(bodyOf(1).requestId).toBe(bodyOf(0).requestId);
  });

  it("records, transcribes and interprets with the selected line as context", async () => {
    const wav = textAsWav("Remove this product");
    const startRecording: StartRecording = async () => ({ stop: async () => wav, cancel: () => undefined });
    replies["/api/voice/transcriptions"] = ok({ transcription: { id: "t1", transcript: "Remove this product" } });
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: { ...PROPOSAL, transcript: "Remove this product" } });
    const { user, onView } = setup({ startRecording, focusedRow: { id: "r9", label: "Lux Soap — Sharma Traders" } });

    await user.click(screen.getByRole("button", { name: /Speak a command/ }));
    expect(screen.getByRole("status").textContent).toContain("Listening");
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    await screen.findByRole("alertdialog");

    const form = calls[0].init.body as FormData;
    expect((form.get("audio") as File).type).toBe("audio/wav");
    expect(form.get("batchId")).toBe("b1");
    expect(bodyOf(1)).toMatchObject({ transcriptionId: "t1", context: { focusedRowId: "r9" } });
    expect(onView).not.toHaveBeenCalled();
  });

  it("explains provider errors (e.g. timeout) without changing anything", async () => {
    const startRecording: StartRecording = async () => ({ stop: async () => textAsWav("x"), cancel: () => undefined });
    replies["/api/voice/transcriptions"] = err(502, "SPEECH_FAILED", "The speech service did not answer within 30 seconds. Try again or edit manually.");
    const { user, onView } = setup({ startRecording });
    await user.click(screen.getByRole("button", { name: /Speak a command/ }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed — retry available"));
    expect(screen.getByText(/did not answer within 30 seconds/)).toBeTruthy();
    expect(calls.some((c) => c.url.includes("/commands"))).toBe(false);
    expect(onView).not.toHaveBeenCalled();
  });

  it("offers the candidates of an ambiguous name and previews the chosen one by id", async () => {
    replies["/api/batches/b1/commands"] = ok({
      status: "clarification_required",
      slot: "to_retailer",
      query: "Sharma Store",
      reason: "ambiguous",
      message: '"Sharma Store" matches more than one retailer. Which one did you mean?',
      candidates: [{ id: "g1", label: "Sharma General Store" }, { id: "g2", label: "Sharma Traders" }],
      transcript: "Move Tata Salt to Sharma Store",
      action: { action: "move_order_line", product: "Tata Salt", to_retailer: "Sharma Store" },
    });
    replies["/api/batches/b1/actions/preview"] = ok({ status: "proposal_created", proposal: PROPOSAL });
    const { user } = setup();
    await typeCommand(user, "Move Tata Salt to Sharma Store");
    expect(screen.getByRole("status").textContent).toContain("Clarification required");
    // Nothing to confirm yet: the employee must first say which retailer.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Sharma Traders" }));
    await screen.findByRole("alertdialog");
    expect(bodyOf(1).action).toEqual({ action: "move_order_line", product: "Tata Salt", to_retailer: { id: "g2" } });
  });

  it("answers questions without opening a confirmation", async () => {
    replies["/api/batches/b1/commands"] = ok({
      status: "answer",
      query: "missing_info",
      message: "1 required detail is missing.",
      items: [{ message: "Quantity for Parle-G 70g is missing.", severity: "blocking" }],
      transcript: "what is missing",
    });
    const { user, onView } = setup();
    await typeCommand(user, "what is missing");
    expect(await screen.findByText("Quantity for Parle-G 70g is missing.")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onView).not.toHaveBeenCalled();
  });

  it("approval by voice still goes through the normal approval step with the shown revision", async () => {
    replies["/api/batches/b1/commands"] = ok({
      status: "approval_requested",
      proposed: { revision: 7, canConfirm: true, orders: [{}, {}], blockingCount: 0, warningCount: 0, message: "" },
      blocking: [],
      message: "Ready for your approval: this creates 2 draft orders (one per retailer). Nothing is invoiced, posted or charged.",
      transcript: "approve this order",
    });
    replies["/api/batches/b1/confirm"] = ok(VIEW);
    const { user, onView } = setup();
    await typeCommand(user, "approve this order");
    expect((await screen.findByRole("alertdialog")).textContent).toContain("create 2 draft order(s)");
    expect(onView).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Approve & populate" }));
    await waitFor(() => expect(onView).toHaveBeenCalledWith(VIEW));
    expect(bodyOf(1)).toEqual({ revision: 7 });
  });
});

describe("microphone problems", () => {
  it.each([
    ["NotAllowedError", /Microphone access is blocked/],
    ["NotFoundError", /No microphone was found/],
    ["NotReadableError", /may be in use by another app/],
  ])("explains %s in plain words and changes nothing", async (name, text) => {
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error("Permission denied"), { name }); } } });
    const { user, onView } = setup();
    await user.click(screen.getByRole("button", { name: /Speak a command/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed — retry available"));
    expect(screen.getByText(text).textContent).toMatch(/Nothing was changed\.$/);
    expect(calls).toHaveLength(0);
    expect(onView).not.toHaveBeenCalled();
  });
});

describe("interpreted command shown before applying", () => {
  it("shows the exact line, retailer, old and new value and any warning, and applies nothing until confirmed", async () => {
    const warned = {
      ...PROPOSAL,
      transcript: "change colgate quantity to 34 raju general store",
      reasons: ['No "for" was heard between 34 and the retailer name. Check that the quantity is right.', 'Speech recognition can hear "thirty for …" as "34". Check that you meant 34.'],
      preview: { ...PROPOSAL.preview, question: 'Change the quantity of "Colgate 100g" for Raju General Store from "24" to "34"?' },
    };
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: warned });
    replies["/api/batches/b1/proposals/p1/reject"] = ok({ status: "rejected" });
    const { user, onView } = setup();
    await typeCommand(user, "change colgate quantity to 34 raju general store");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain('Change the quantity of "Colgate 100g" for Raju General Store from "24" to "34"?');
    expect(dialog.textContent).toContain('"thirty for …" as "34"');
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/batches/b1/proposals/p1/reject"));
    expect(calls.some((c) => c.url.endsWith("/confirm"))).toBe(false);
    expect(onView).not.toHaveBeenCalled();
  });
});

describe("spoken quantities must be confirmed or corrected", () => {
  const withCheck = (mustRetype: boolean, value = "34") => ({
    ...PROPOSAL,
    id: "p1",
    transcript: "change colgate quantity to 34 raju general store",
    reasons: mustRetype ? ['Speech recognition can hear "thirty for …" as "34". Check that you meant 34.'] : [],
    valueCheck: { field: "quantity", value, before: "24", mustRetype },
    preview: { ...PROPOSAL.preview, question: `Change the quantity of "Colgate 100g" for Raju General Store from "24" to "${value}"?` },
  });

  it("a possibly misheard number is not pre-filled: Apply stays disabled until the employee types it", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(true) });
    const { user, onView } = setup();
    await typeCommand(user, "change colgate quantity to 34 raju general store");
    const field = await screen.findByLabelText(/Type the quantity you meant/);
    expect((field as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: "Apply change" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alertdialog").textContent).toContain("was 24");
    expect(onView).not.toHaveBeenCalled();
  });

  it("typing 30 corrects the proposal on the server, then applies it with 30 confirmed", async () => {
    const corrected = { ...withCheck(false, "30"), id: "p2" };
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(true) });
    replies["/api/batches/b1/proposals/p1/correct"] = ok({ status: "proposal_created", proposal: corrected });
    replies["/api/batches/b1/proposals/p2/confirm"] = ok({ status: "applied", view: VIEW });
    const { user, onView } = setup();
    await typeCommand(user, "change colgate quantity to 34 raju general store");
    await user.type(await screen.findByLabelText(/Type the quantity you meant/), "30");
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await waitFor(() => expect(onView).toHaveBeenCalledWith(VIEW));
    const urls = calls.map((c) => c.url);
    expect(urls).toEqual(["/api/batches/b1/commands", "/api/batches/b1/proposals/p1/correct", "/api/batches/b1/proposals/p2/confirm"]);
    expect(bodyOf(1)).toEqual({ value: "30" });
    expect(bodyOf(2)).toEqual({ confirmedValue: "30" });
    expect(screen.getByRole("status").textContent).toContain("Completed successfully");
  });

  it("a clearly heard number is pre-filled and confirmed as shown", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(false, "30") });
    replies["/api/batches/b1/proposals/p1/confirm"] = ok({ status: "applied", view: VIEW });
    const { user, onView } = setup();
    await typeCommand(user, "Change Colgate quantity to 30 for Raju General Store");
    expect(((await screen.findByLabelText(/New quantity/)) as HTMLInputElement).value).toBe("30");
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await waitFor(() => expect(onView).toHaveBeenCalledTimes(1));
    expect(bodyOf(1)).toEqual({ confirmedValue: "30" });
    expect(calls.some((c) => c.url.endsWith("/correct"))).toBe(false);
  });

  it("an impossible correction keeps the dialog open with the server's reason and changes nothing", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(false, "30") });
    replies["/api/batches/b1/proposals/p1/correct"] = err(422, "VALIDATION_FAILED", "Quantity must be greater than zero.");
    const { user, onView } = setup();
    await typeCommand(user, "Change Colgate quantity to 30 for Raju General Store");
    const field = await screen.findByLabelText(/New quantity/);
    await user.clear(field);
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Quantity must be greater than zero. Nothing was changed.");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/confirm"))).toBe(false);
    expect(onView).not.toHaveBeenCalled();
  });

  it("Cancel rejects the proposal and never confirms, whatever was typed", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(true) });
    replies["/api/batches/b1/proposals/p1/reject"] = ok({ status: "rejected" });
    const { user, onView } = setup();
    await typeCommand(user, "change colgate quantity to 34 raju general store");
    await user.type(await screen.findByLabelText(/Type the quantity you meant/), "30");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/batches/b1/proposals/p1/reject"));
    expect(calls.some((c) => c.url.endsWith("/confirm") || c.url.endsWith("/correct"))).toBe(false);
    expect(onView).not.toHaveBeenCalled();
  });

  it("the number field is reachable by keyboard inside the dialog", async () => {
    replies["/api/batches/b1/commands"] = ok({ status: "proposal_created", proposal: withCheck(false, "30") });
    const { user } = setup();
    await typeCommand(user, "Change Colgate quantity to 30 for Raju General Store");
    await screen.findByRole("alertdialog");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    // Page order: number field, Cancel, Apply — Tab cycles through all three without leaving the dialog.
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Apply change" }));
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(screen.getByLabelText(/New quantity/));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Apply change" }));
  });
});

describe("recording can be discarded", () => {
  it("Discard recording stops the microphone and sends nothing", async () => {
    const cancel = vi.fn();
    const startRecording: StartRecording = async () => ({ stop: async () => textAsWav("x"), cancel });
    const { user } = setup({ startRecording });
    await user.click(screen.getByRole("button", { name: /Speak a command/ }));
    await user.click(screen.getByRole("button", { name: "Discard recording" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("Ready to listen");
    expect(screen.getByText("Recording discarded. Nothing was sent.")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});
