// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import { ConversationPanel } from "./conversation";
import { confirmLabel, confirmQuestion, doneText, greeting, proposalFocus, workingOn } from "./conversation-text";

/**
 * D-075: the conversational workspace. The assistant greets with what was read, narrates each server proposal in
 * plain words, shows it as a card, applies it only on confirmation (with the exact-number check), says what was saved,
 * and points the tables at the retailer and line it works on. It never approves orders.
 */
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const f = <T,>(value: T | null, status: "present" | "missing" = value === null ? "missing" : "present") => ({ status, value, raw: null, source: "extracted" }) as never;
const review: ReviewState = {
  groups: [
    { id: "g1", retailerName: f("Annapurna Stores"), deliveryOrInstructions: f(null) },
    { id: "g2", retailerName: f("Raju General Store"), deliveryOrInstructions: f(null) },
  ],
  rows: [
    { id: "r1", groupId: "g1", productName: f("Surf Excel 1kg"), quantity: f(4), unit: f("packet"), rate: f(135), discountOrScheme: f(null) },
    { id: "r2", groupId: "g2", productName: f("Colgate 100g"), quantity: f(24), unit: f("piece"), rate: f(48), discountOrScheme: f(null) },
    { id: "r3", groupId: "g2", productName: f("Dettol Soap 75g"), quantity: f(1), unit: f("box"), rate: f(null), discountOrScheme: f("5%") },
  ],
  documentNotes: [],
};
const snap = (value: string) => ({ status: "present", value, raw: null }) as never;
const colgate30 = (extra: Partial<Proposal> = {}): Proposal =>
  ({
    id: "p1",
    via: "voice",
    transcript: "change colgate quantity to thirty for raju general store",
    action: { action: "update_order_line", retailer: "raju general store", product: "colgate", field: "quantity", new_value: "30", new_status: "present" },
    preview: {
      summary: 'Set quantity to "30"',
      question: 'Change the quantity of "Colgate 100g" for Raju General Store from "24" to "30"?',
      confirmLabel: "Apply change",
      changes: [{ target: { kind: "row", id: "r2", field: "quantity" }, label: "Colgate 100g — quantity", before: snap("24"), after: snap("30") }],
    },
    reasons: [],
    valueCheck: { field: "quantity", value: "30", before: "24", mustRetype: true, alternatives: ["13"] },
    expiresAt: "2026-11-04T16:00:00Z",
    ...extra,
  }) as unknown as Proposal;

describe("what the assistant says", () => {
  it("greets with what was read", () => {
    expect(greeting(review, [], "english")).toBe("I've read your document and found 2 retailers and 3 products. Nothing required is missing. What would you like me to do next?");
    const missing = [{ code: "QUANTITY_MISSING", severity: "blocking", message: "", rowId: "r1" }, { code: "RATE_MISSING", severity: "blocking", message: "", rowId: "r3" }] as Issue[];
    expect(greeting(review, missing, "english")).toMatch(/found 2 retailers and 3 products\. 2 details are missing\. What would you like me to do next\?$/);
    const unlinked = { ...review, rows: [...review.rows, { ...review.rows[0], id: "r9", groupId: null }] };
    expect(greeting(unlinked, [], "english")).toBe("I've read your document and found 2 retailers and 4 products. 1 product isn't linked to a retailer yet. What would you like me to do next?");
  });

  it("narrates a change from the server's proposal, never from the words typed", () => {
    expect(workingOn(colgate30(), review, "english")).toBe("I'm updating Colgate 100g's quantity for Raju General Store.");
    expect(doneText(colgate30(), null, "english")).toBe("I've updated the quantity from 24 to 30. It's saved.");
    expect(proposalFocus(colgate30(), review)).toEqual({ groupId: "g2", rowId: "r2", field: "quantity" });
  });

  it("names a moved or removed line from the document as it was", () => {
    const move = colgate30({
      action: { action: "move_order_line", product: "dettol", to_retailer: "annapurna stores" },
      preview: { summary: "", question: "", confirmLabel: "Move line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g — retailer", before: "Raju General Store", after: "Annapurna Stores" }] },
    } as Partial<Proposal>);
    expect(workingOn(move, review, "english")).toBe("I'm moving Dettol Soap 75g from Raju General Store to Annapurna Stores.");
    expect(doneText(move, review, "english")).toBe("I've moved Dettol Soap 75g to Annapurna Stores. It's saved.");
  });
});

function setup(overrides: Partial<Parameters<typeof ConversationPanel>[0]> = {}) {
  const props = {
    review,
    issues: [] as Issue[],
    disabled: false,
    send: vi.fn<(text: string, requestId: string) => Promise<ActionOutcome>>(async () => ({ status: "proposal_created", proposal: colgate30({ via: "text_command" } as Partial<Proposal>) })),
    transcribe: vi.fn(async () => ({ id: "t1", transcript: "change colgate quantity to thirty for raju general store" }) as Transcription),
    interpret: vi.fn(async (): Promise<ActionOutcome> => ({ status: "proposal_created", proposal: colgate30() })),
    decide: vi.fn(async () => undefined as Proposal | void),
    resolveClarification: vi.fn(async (): Promise<ActionOutcome> => ({ status: "proposal_created", proposal: colgate30() })),
    cancelClarification: vi.fn(async () => ({})),
    onFocus: vi.fn(),
    onAttention: vi.fn(),
    onNavigate: vi.fn(),
    browserVoice: false,
    initialLang: "english" as const,
    ...overrides,
  };
  render(<ConversationPanel {...props} />);
  return props;
}
const log = () => screen.getByRole("log", { name: "Conversation" });
const status = () => screen.getByRole("status").textContent;

describe("conversation", () => {
  it("typed: says what it is doing, shows the change, applies only the confirmed exact number, then says it is saved", async () => {
    const p = setup();
    expect(within(log()).getByText(/^I've read your document and found 2 retailers/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "change Colgate quantity to 30 for Raju General Store" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText("I'm updating Colgate 100g's quantity for Raju General Store. Please check it — nothing changes until you confirm.");
    expect(within(log()).getByText("change Colgate quantity to 30 for Raju General Store")).toBeTruthy();
    expect(within(log()).getByText("You typed")).toBeTruthy();
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g2", rowId: "r2", field: "quantity" });
    expect(status()).toMatch(/Waiting for your decision/);
    // Possibly misheard: Apply stays off until the number is typed.
    const apply = screen.getByRole("button", { name: "Apply change" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    expect(p.decide).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/quantity/i, { selector: "input#value-p1" }), { target: { value: "30" } });
    fireEvent.click(apply);
    await screen.findByText("I've updated the quantity from 24 to 30. It's saved.");
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, "30");
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  });

  it("spoken: listening, then what was heard appears before it is interpreted", async () => {
    let finishTranscription!: (t: Transcription) => void;
    const p = setup({
      startRecording: async () => ({ stop: async () => new Uint8Array([1, 2, 3]), cancel: () => {} }),
      transcribe: vi.fn(() => new Promise<Transcription>((r) => (finishTranscription = r))),
    });
    fireEvent.click(screen.getByRole("button", { name: "Speak a command" }));
    await screen.findByRole("button", { name: "Stop and send" });
    expect(status()).toMatch(/^Listening…/);
    fireEvent.click(screen.getByRole("button", { name: "Stop and send" }));
    await waitFor(() => expect(status()).toMatch(/Writing down what you said/));
    expect(p.interpret).not.toHaveBeenCalled();
    await act(async () => finishTranscription({ id: "t1", transcript: "change colgate quantity to thirty for raju general store" } as Transcription));
    expect(within(log()).getByText("You said")).toBeTruthy();
    expect(within(log()).getByText("change colgate quantity to thirty for raju general store")).toBeTruthy();
    expect(p.interpret).toHaveBeenCalledWith("t1");
    await screen.findByText(/I'm updating Colgate 100g's quantity/);
    expect(screen.getByText("30 or 13? Type the exact quantity:")).toBeTruthy();
  });

  it("declining changes nothing and says so", async () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Undo the last change" }));
    await screen.findByRole("button", { name: "Don't apply" });
    fireEvent.click(screen.getByRole("button", { name: "Don't apply" }));
    await screen.findByText("Okay, I left it as it was. Nothing was changed.");
    expect(p.decide).toHaveBeenCalledWith(expect.anything(), false, undefined);
    expect(p.onFocus).toHaveBeenLastCalledWith(null);
  });

  it("an ambiguous name is asked about with choices; choosing prepares a change, nothing is applied", async () => {
    const p = setup({
      send: vi.fn(async (): Promise<ActionOutcome> => ({
        status: "clarification_required",
        slot: "product",
        query: "soap",
        reason: "ambiguous",
        candidates: [{ id: "r3", label: "Dettol Soap 75g" }, { id: "r9", label: "Lux Soap 100g" }],
        message: 'More than one product matches "soap".',
        transcript: null,
        understood: "change the quantity of soap to 2",
        action: {} as never,
        clarificationId: "c1",
        expiresAt: null,
      })),
    });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "change soap quantity to 2" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText(/More than one product matches "soap"\. Which one did you mean\?/);
    fireEvent.click(screen.getByRole("button", { name: "Dettol Soap 75g" }));
    await screen.findByRole("button", { name: "Apply change" });
    expect(p.resolveClarification).toHaveBeenCalledWith("c1", "r3");
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("missing information: says it is checking, what it found, and points the tables at it", async () => {
    const p = setup({
      send: vi.fn(async (): Promise<ActionOutcome> => ({
        status: "answer",
        query: "missing_info",
        message: "2 required details are missing.",
        items: [{ message: "Surf Excel 1kg: quantity is missing", severity: "blocking", rowId: "r1", field: "quantity" }, { message: "Raju General Store: delivery details missing", severity: "blocking", groupId: "g2", field: "deliveryOrInstructions" }],
        transcript: null,
      })),
    });
    fireEvent.click(screen.getByRole("button", { name: "Show missing information" }));
    await screen.findByText("I'm checking whether any product information is missing.");
    await screen.findByText(/^I found 2 missing details\. Let's resolve them/);
    expect(p.onAttention).toHaveBeenLastCalledWith([{ groupId: "g1", rowId: "r1", field: "quantity" }, { groupId: "g2", rowId: undefined, field: "deliveryOrInstructions" }]);
    fireEvent.click(screen.getByRole("button", { name: "Surf Excel 1kg: quantity is missing" }));
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g1", rowId: "r1", field: "quantity" });
  });

  it("never approves: an approval request is answered with where the button is", async () => {
    const p = setup({ send: vi.fn(async (): Promise<ActionOutcome> => ({ status: "approval_requested", proposed: {} as never, blocking: [], message: "Approving creates 2 draft orders.", transcript: null })) });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "approve the order" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText(/I don't approve orders myself/);
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("a refusal says nothing was changed, once", async () => {
    setup({ send: vi.fn(async (): Promise<ActionOutcome> => ({ status: "unsupported", reason: "Changing many lines at once is not supported. Nothing was changed.", transcript: null })) });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "update all quantities" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    const msg = await screen.findByText(/^Changing many lines at once/);
    expect(msg.textContent!.match(/Nothing was changed/g)).toHaveLength(1);
  });

  it("an error is said in the conversation and the input is usable again", async () => {
    setup({ send: vi.fn(async () => Promise.reject(Object.assign(new Error("Network down"), { code: "NETWORK", message: "Could not reach the server." }))) });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "change Colgate quantity to 30" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText(/^Something went wrong: Could not reach the server\./);
    expect((screen.getByLabelText("Message to the assistant") as HTMLInputElement).disabled).toBe(false);
  });
});

describe("Hinglish (D-076)", () => {
  it("greets in Hinglish with what the document holds, retailer by retailer", () => {
    expect(greeting(review, [])).toBe(
      "Maine aapka document read kar liya hai. Ismein 2 retailers aur 3 products mile hain: Annapurna Stores (1), Raju General Store (2). Koi zaroori detail missing nahi hai. Ab bataiye, aap kya karwana chahenge?",
    );
  });

  it("says what it is doing and what changed, with names and numbers exactly as stored", () => {
    expect(workingOn(colgate30(), review)).toBe("Main Raju General Store mein Colgate 100g ki quantity 24 se 30 karne ke liye taiyaar hoon.");
    expect(confirmQuestion(colgate30(), review)).toBe("Raju General Store mein Colgate 100g ki quantity 24 se 30 kar dein?");
    expect(doneText(colgate30(), review)).toBe("Maine Colgate 100g ki quantity 24 se 30 kar di hai. Change save ho gaya hai.");
    const add = colgate30({
      action: { action: "add_order_line", retailer: "annapurna stores", product_name: "Good Day", quantity: "2", unit: "case" },
      preview: { summary: "", question: "", confirmLabel: "Add line", changes: [{ target: { kind: "row", id: "new" }, label: "Good Day", before: null, after: "2 case" }] },
    } as Partial<Proposal>);
    expect(workingOn(add, review)).toBe("Main Annapurna Stores mein Good Day ke 2 case add karne ke liye taiyaar hoon.");
    expect(confirmLabel(add, "hinglish")).toBe("Haan, add kijiye");
    const remove = colgate30({
      action: { action: "remove_order_line", retailer: "raju general store", product: "dettol" },
      preview: { summary: "", question: "", confirmLabel: "Delete line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g", before: null, after: null }] },
    } as Partial<Proposal>);
    expect(workingOn(remove, review)).toBe("Main Raju General Store se Dettol Soap 75g remove karne ke liye taiyaar hoon.");
    expect(doneText(remove, review)).toBe("Maine Dettol Soap 75g ko Raju General Store se remove kar diya hai. Change save ho gaya hai.");
  });

  it("the conversation runs in Hinglish by default: narration, Hinglish card, exact-number prompt, Hinglish done", async () => {
    const p = setup({ initialLang: undefined });
    expect(within(log()).getByText(/^Maine aapka document read kar liya hai\./)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "Raju General Store mein Colgate ki quantity 30 kar do" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText(/^Main Raju General Store mein Colgate 100g ki quantity 24 se 30 karne ke liye taiyaar hoon\. Pehle check kar lijiye/);
    expect(screen.getByText("Raju General Store mein Colgate 100g ki quantity 24 se 30 kar dein?")).toBeTruthy();
    expect(screen.getByText("30 ya 13? Sahi quantity type kijiye:")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/quantity/i, { selector: "input#value-p1" }), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Haan, change kijiye" }));
    await screen.findByText("Maine Colgate 100g ki quantity 24 se 30 kar di hai. Change save ho gaya hai.");
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, "30");
  });

  it("the language toggle switches the conversation, including the greeting", async () => {
    setup({ initialLang: undefined });
    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect(within(log()).getByText(/^I've read your document/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show missing information" })).toBeTruthy();
  });

  it("'saare products retailer tables mein daal do': explains the separate tables; nothing is added or merged", async () => {
    const p = setup({
      initialLang: undefined,
      send: vi.fn(async (): Promise<ActionOutcome> => ({
        status: "answer",
        query: "populate",
        message: "3 product lines are already in 2 separate retailer tables; nothing was added or merged.",
        items: [],
        table: [{ retailer: "Annapurna Stores", lines: [{ product: "Surf Excel 1kg", quantity: "4", unit: "packet" }] }, { retailer: "Raju General Store", lines: [{ product: "Colgate 100g", quantity: "24", unit: "piece" }, { product: "Dettol Soap 75g", quantity: "1", unit: "box" }] }],
        transcript: null,
      })),
    });
    fireEvent.click(screen.getByRole("button", { name: "Saare products retailer tables mein daal do" }));
    await screen.findByText(/^Saare products pehle se apne-apne retailer ki alag table mein hain: Annapurna Stores \(1\), Raju General Store \(2\)\. Maine kuch add ya merge nahi kiya/);
    expect(screen.getByRole("table", { name: "Raju General Store" })).toBeTruthy();
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("a refusal is said in Hinglish; the exact reason stays visible", async () => {
    setup({ initialLang: undefined, send: vi.fn(async (): Promise<ActionOutcome> => ({ status: "unsupported", reason: 'I could not understand "xyz" as a supported command. Nothing was changed.', transcript: null })) });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "xyz" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText(/^Maaf kijiye, yeh command samajh mein nahi aayi, isliye kuch bhi change nahi hua\./);
    expect(screen.getByText(/I could not understand "xyz"/)).toBeTruthy();
  });

  it("an ambiguous product is asked about in Hinglish, with choices", async () => {
    setup({
      initialLang: undefined,
      send: vi.fn(async (): Promise<ActionOutcome> => ({ status: "clarification_required", slot: "product", query: "soap", reason: "ambiguous", candidates: [{ id: "r3", label: "Dettol Soap 75g" }, { id: "r9", label: "Lux Soap 100g" }], message: 'More than one product matches "soap".', transcript: null, understood: "", action: {} as never, clarificationId: "c1", expiresAt: null })),
    });
    fireEvent.change(screen.getByLabelText("Message to the assistant"), { target: { value: "soap ki quantity 2 kar do" } });
    fireEvent.submit(screen.getByLabelText("Message to the assistant").closest("form")!);
    await screen.findByText('"soap" se ek se zyada products milte hain. Aapka matlab kaunsa tha?');
    expect(screen.getByRole("button", { name: "Inmein se koi nahi" })).toBeTruthy();
  });

  it("replies are read aloud by the speech service when it is on, and by the browser voice when it fails", async () => {
    const played: string[] = [];
    vi.stubGlobal("Audio", class { onended: (() => void) | null = null; onerror: (() => void) | null = null; constructor(public src: string) {} play() { played.push(this.src); setTimeout(() => this.onended?.(), 0); return Promise.resolve(); } });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:reply", revokeObjectURL: () => {} }));
    const speak = vi.fn(async () => new Blob([new Uint8Array([1])], { type: "audio/mpeg" }));
    setup({ initialLang: undefined, speak });
    fireEvent.click(screen.getByLabelText("Jawab bol kar sunaiye"));
    fireEvent.click(screen.getByRole("button", { name: "Pichla change undo kar do" }));
    await screen.findByText(/taiyaar hoon/);
    await waitFor(() => expect(speak).toHaveBeenCalledWith(expect.stringMatching(/^Main Raju General Store mein Colgate 100g ki quantity 24 se 30/)));
    await waitFor(() => expect(played).toEqual(["blob:reply"]));
    vi.unstubAllGlobals();
  });
});

describe("undo refusals in Hinglish (live test 2026-11-04)", () => {
  it("an undo of a removal says why, not that the command was not understood", async () => {
    const { refusal } = await import("./conversation-text");
    const r = refusal('Your last change ("Deleted "Dettol Soap 75g"") removed data and cannot be undone automatically. Add the line or retailer again instead.', "hinglish");
    expect(r.text).toMatch(/^Pichla change apne aap undo nahi ho sakta/);
    expect(r.text).not.toMatch(/samajh mein nahi aayi/);
    expect(refusal("You have not made any change on this document yet, so there is nothing to undo.", "hinglish").text).toBe("Undo karne ke liye koi change nahi hai. Kuch bhi change nahi hua.");
  });

  it("an add marks the retailer it is added to", async () => {
    const add = { action: { action: "add_order_line", retailer: "annapurna stores", product_name: "Good Day", quantity: "2", unit: "case" }, preview: { changes: [{ target: { kind: "row", id: "new" } }] } } as unknown as Proposal;
    expect(proposalFocus(add, review)).toEqual({ groupId: "g1" });
  });
});

describe("interruptions and failures (edge-case round, 2026-11-04)", () => {
  it("discarding a recording sends nothing to the speech service", async () => {
    const cancel = vi.fn();
    const p = setup({ initialLang: undefined, startRecording: async () => ({ stop: async () => new Uint8Array([1]), cancel }) });
    fireEvent.click(screen.getByRole("button", { name: "Speak a command" }));
    fireEvent.click(await screen.findByRole("button", { name: "Hataiye" }));
    await screen.findByText("Recording hata di. Kuch bhi bheja nahi gaya.");
    expect(cancel).toHaveBeenCalled();
    expect(p.transcribe).not.toHaveBeenCalled();
    expect(p.interpret).not.toHaveBeenCalled();
  });

  it("a blocked microphone is explained; nothing is sent", async () => {
    const p = setup({ initialLang: undefined, startRecording: async () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })) });
    fireEvent.click(screen.getByRole("button", { name: "Speak a command" }));
    await screen.findByText(/^Microphone shuru nahi ho paaya:/);
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("a network failure while confirming keeps the change waiting, so it can be retried; nothing is claimed as saved", async () => {
    let fail = true;
    const decide = vi.fn(async () => {
      if (fail) throw Object.assign(new Error("offline"), { code: "NETWORK", message: "Could not reach the server." });
    });
    setup({ decide });
    fireEvent.click(screen.getByRole("button", { name: "Undo the last change" }));
    fireEvent.change(await screen.findByLabelText(/quantity/i, { selector: "input#value-p1" }), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByText(/^Something went wrong: Could not reach the server\./);
    expect(screen.queryByText(/It's saved/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByText("I've updated the quantity from 24 to 30. It's saved.");
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("a speech-service failure is said and the conversation goes on", async () => {
    setup({ startRecording: async () => ({ stop: async () => new Uint8Array([1]), cancel: () => {} }), transcribe: vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { code: "SPEECH_FAILED", message: "The speech service is temporarily unavailable (503). Try again." }))) });
    fireEvent.click(screen.getByRole("button", { name: "Speak a command" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop and send" }));
    await screen.findByText(/^Something went wrong: The speech service is temporarily unavailable/);
    expect((screen.getByLabelText("Message to the assistant") as HTMLInputElement).disabled).toBe(false);
  });

  it("an undo of a removal is said as putting the line back, in Hinglish", () => {
    const restore = colgate30({
      action: { action: "revert_change", audit_event_id: "e1" },
      ops: [{ op: "restore_row", index: 1, row: { ...review.rows[2] } }],
      preview: { summary: "", question: "", confirmLabel: "Restore line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g — line", before: "removed", after: "restored" }] },
    } as unknown as Partial<Proposal>);
    expect(workingOn(restore, review)).toBe("Main Raju General Store mein Dettol Soap 75g ki hataayi gayi line wapas laane ke liye taiyaar hoon.");
    expect(confirmQuestion(restore, review)).toBe("Raju General Store mein Dettol Soap 75g ki hataayi gayi line wapas laa dein (undo)?");
    expect(doneText(restore, review)).toBe("Maine Dettol Soap 75g ki line Raju General Store mein wapas laa di hai. Change save ho gaya hai.");
    expect(proposalFocus(restore, review)).toEqual({ groupId: "g2" });
  });
});
