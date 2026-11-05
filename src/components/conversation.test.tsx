// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import { ConversationPanel } from "./conversation";
import { confirmLabel, confirmQuestion, doneText, focusLabel, greeting, proposalFocus, workingOn } from "./conversation-text";

/**
 * D-075/D-078: the voice-first assistant. No text box or chat log: the employee speaks, the screen shows one state at a
 * time (ready, listening, processing, confirmation, done, error), narrates each server proposal in plain words, applies
 * it only on confirmation (a spoken number is re-entered on digit buttons), says what was saved, and points the tables
 * at the retailer and line it works on. It never approves orders.
 */
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

});

type Outcome = ActionOutcome;
const wav = new Uint8Array([1, 2, 3]);

function setup(overrides: Partial<Parameters<typeof ConversationPanel>[0]> = {}) {
  const mic = { level: undefined as ((l: number) => void) | undefined, autoStop: undefined as (() => void) | undefined, cancel: vi.fn() };
  const props = {
    review,
    issues: [] as Issue[],
    disabled: false,
    transcribe: vi.fn(async (_audio: Uint8Array, _requestId?: string) => ({ id: "t1", transcript: "Raju General Store mein Colgate ki quantity tees kar do" }) as Transcription),
    interpret: vi.fn(async (_id: string, _requestId?: string): Promise<Outcome> => ({ status: "proposal_created", proposal: colgate30() })),
    decide: vi.fn(async () => undefined as Proposal | void),
    resolveClarification: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: colgate30() })),
    cancelClarification: vi.fn(async () => ({})),
    command: vi.fn(async (_text: string, _extra?: object): Promise<Outcome> => ({ status: "unsupported", reason: "x", transcript: null })),
    startRecording: vi.fn(async (onAutoStop: () => void, onLevel?: (l: number) => void) => {
      mic.autoStop = onAutoStop;
      mic.level = onLevel;
      return { stop: async () => wav, cancel: mic.cancel };
    }),
    onFocus: vi.fn(),
    onAttention: vi.fn(),
    onNavigate: vi.fn(),
    browserVoice: false,
    initialLang: "english" as const,
    ...overrides,
  };
  render(<ConversationPanel {...props} />);
  return { ...props, mic };
}
const title = () => document.querySelector(".vf-title")!.textContent ?? "";
/** Tap the microphone, then stop: the recording goes to the speech service and the command interpreter. */
async function speakCommand(stopName = "Stop and send") {
  fireEvent.click(screen.getByRole("button", { name: /^(Speak|Boliye)$/ }));
  fireEvent.click((await screen.findAllByRole("button", { name: stopName }))[0]);
}
const pad = (digits: string) => {
  for (const d of digits) fireEvent.click(screen.getByRole("button", { name: d }));
};

describe("voice-first screen (D-078)", () => {
  it("has no text box, no chat log and no typed suggestions; it greets with what was read and shows example commands", () => {
    setup();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("log")).toBeNull();
    expect(document.querySelector("form")).toBeNull();
    expect(title()).toBe("Ready — tap the microphone and speak");
    expect(screen.getByText(/^I've read your document and found 2 retailers and 3 products/)).toBeTruthy();
    expect(screen.getByText("“Undo the last change”")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo the last change" })).toBeNull();
    expect(screen.getByRole("button", { name: "Speak" })).toBeTruthy();
  });

  it("spoken update: listening with a live level meter → processing → what was heard → confirmation → exact number on digit buttons → done", async () => {
    let finish!: (t: Transcription) => void;
    const p = setup({ transcribe: vi.fn(() => new Promise<Transcription>((r) => (finish = r))) });
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await waitFor(() => expect(title()).toMatch(/^Listening…/));
    act(() => p.mic.level!(0.05));
    const bars = document.querySelectorAll(".vf-wave i");
    expect(bars.length).toBe(28);
    expect((bars[bars.length - 1] as HTMLElement).style.height).toBe("30px");
    fireEvent.click(screen.getAllByRole("button", { name: "Stop and send" })[0]);
    await waitFor(() => expect(title()).toMatch(/writing down what you said/));
    expect(p.interpret).not.toHaveBeenCalled();
    await act(async () => finish({ id: "t1", transcript: "change colgate quantity to thirty for raju general store" } as Transcription));
    expect(screen.getByText(/“change colgate quantity to thirty for raju general store”/)).toBeTruthy();
    expect(p.interpret).toHaveBeenCalledWith("t1", expect.any(String), { carry: undefined });
    await screen.findByText("I'm updating Colgate 100g's quantity for Raju General Store. Please check it — nothing changes until you confirm.");
    expect(title()).toBe("Waiting for your confirmation");
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g2", rowId: "r2", field: "quantity" });
    expect([...document.querySelectorAll(".vf-crumbs span")].map((e) => e.textContent)).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
    expect(document.querySelector(".vf-step.active")!.textContent).toMatch(/^Waiting for your confirmation/);
    // A possibly misheard number: nothing is pre-filled, Apply stays off until it is entered — on buttons, not a text box.
    expect(screen.queryByRole("textbox")).toBeNull();
    const apply = screen.getByRole("button", { name: "Apply change" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    pad("31");
    fireEvent.click(screen.getByRole("button", { name: "Delete last digit" }));
    pad("0");
    expect(document.querySelector(".number-pad-value")!.textContent).toBe("30");
    fireEvent.click(apply);
    await screen.findByText("I've updated the quantity from 24 to 30. It's saved.");
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, "30");
    expect(title()).toBe("Done!");
    expect(document.querySelector(".vf-check")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  });

  it("stops by itself after the speaker goes quiet", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await waitFor(() => expect(title()).toMatch(/^Listening…/));
    act(() => p.mic.level!(0.1)); // speech
    now += 200;
    act(() => p.mic.level!(0.002)); // quiet starts
    expect(p.transcribe).not.toHaveBeenCalled();
    now += 1600;
    act(() => p.mic.level!(0.002));
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
  });

  it("opening the screen starts listening (the browser asks for the microphone); after a fresh page load it waits for a tap", async () => {
    const p = setup({ autoListen: true });
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    expect(title()).toMatch(/^Listening…/);
    cleanup();
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { userActivation: { hasBeenActive: false } }));
    const q = setup({ autoListen: true });
    await act(async () => {});
    expect(q.startRecording).not.toHaveBeenCalled();
    expect(title()).toBe("Ready — tap the microphone and speak");
  });

  it("a blocked microphone is explained with how to allow it, and Try again asks again; nothing is sent", async () => {
    const startRecording = vi.fn(async () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })));
    const p = setup({ initialLang: undefined, startRecording });
    fireEvent.click(screen.getByRole("button", { name: "Boliye" }));
    await screen.findByText(/^Microphone shuru nahi ho paaya:/);
    expect(screen.getByText(/microphone allow kijiye/)).toBeTruthy();
    expect(title()).toBe("Kuch gadbad ho gayi");
    fireEvent.click(screen.getByRole("button", { name: "Phir se koshish kijiye" }));
    await waitFor(() => expect(startRecording).toHaveBeenCalledTimes(2));
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("discarding a recording sends nothing to the speech service", async () => {
    const p = setup({ initialLang: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Boliye" }));
    fireEvent.click(await screen.findByRole("button", { name: "Hataiye" }));
    await screen.findByText("Recording hata di. Kuch bhi bheja nahi gaya.");
    expect(p.mic.cancel).toHaveBeenCalled();
    expect(p.transcribe).not.toHaveBeenCalled();
    expect(p.interpret).not.toHaveBeenCalled();
  });

  it("nothing heard: says so and does not interpret", async () => {
    const p = setup({ transcribe: vi.fn(async () => ({ id: "t1", transcript: "  " }) as Transcription) });
    await speakCommand();
    await screen.findByText("Nothing was heard. Tap the microphone and say it again.");
    expect(p.interpret).not.toHaveBeenCalled();
  });

  it("a network failure while transcribing: Try again sends the same recording with the same request id", async () => {
    let fail = true;
    const transcribe = vi.fn(async (_a: Uint8Array, _r?: string) => {
      if (fail) throw Object.assign(new Error("offline"), { code: "NETWORK", message: "Could not reach the server." });
      return { id: "t1", transcript: "undo the last change" } as Transcription;
    });
    const p = setup({ transcribe });
    await speakCommand();
    await screen.findByText(/^Something went wrong: Could not reach the server\./);
    expect(title()).toBe("Something went wrong");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Apply change" });
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribe.mock.calls[0][0]).toBe(wav);
    expect(transcribe.mock.calls[1][0]).toBe(wav);
    expect(transcribe.mock.calls[1][1]).toBe(transcribe.mock.calls[0][1]);
    expect(p.startRecording).toHaveBeenCalledTimes(1);
  });

  it("a network failure while understanding: Try again re-sends the transcription only (no second recording or transcription)", async () => {
    let fail = true;
    const interpret = vi.fn(async (_id: string, _r?: string): Promise<Outcome> => {
      if (fail) throw Object.assign(new Error("offline"), { code: "NETWORK", message: "Could not reach the server." });
      return { status: "proposal_created", proposal: colgate30() };
    });
    const p = setup({ interpret });
    await speakCommand();
    await screen.findByRole("button", { name: "Try again" });
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Apply change" });
    expect(p.transcribe).toHaveBeenCalledTimes(1);
    expect(interpret.mock.calls.map((c) => c[0])).toEqual(["t1", "t1"]);
    expect(interpret.mock.calls[1][1]).toBe(interpret.mock.calls[0][1]);
  });

  it("a speech-service failure is said; Try again re-sends the recording", async () => {
    const transcribe = vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { code: "SPEECH_FAILED", message: "The speech service is temporarily unavailable (503). Try again." })));
    setup({ transcribe });
    await speakCommand();
    await screen.findByText(/^Something went wrong: The speech service is temporarily unavailable/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
  });

  it("a network failure while confirming keeps the change waiting, so it can be retried; nothing is claimed as saved", async () => {
    let fail = true;
    const decide = vi.fn(async () => {
      if (fail) throw Object.assign(new Error("offline"), { code: "NETWORK", message: "Could not reach the server." });
    });
    setup({ decide });
    await speakCommand();
    await screen.findByRole("button", { name: "Apply change" });
    pad("30");
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByText(/^Something went wrong: Could not reach the server\./);
    expect(screen.queryByText(/It's saved/)).toBeNull();
    expect(title()).toBe("Waiting for your confirmation");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByText("I've updated the quantity from 24 to 30. It's saved.");
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("declining changes nothing and says so", async () => {
    const p = setup();
    await speakCommand();
    fireEvent.click(await screen.findByRole("button", { name: "Don't apply" }));
    await screen.findByText("Okay, I left it as it was. Nothing was changed.");
    expect(p.decide).toHaveBeenCalledWith(expect.anything(), false, undefined);
    expect(p.onFocus).toHaveBeenLastCalledWith(null);
  });

  it("while a change waits for confirmation the microphone is off: decide first", async () => {
    setup();
    await speakCommand();
    await screen.findByRole("button", { name: "Apply change" });
    expect((screen.getByRole("button", { name: "Speak" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Confirm or cancel this change first, then say the next command.")).toBeTruthy();
  });

  it("an ambiguous name is asked about with choices; choosing prepares a change, nothing is applied", async () => {
    const p = setup({
      interpret: vi.fn(async (): Promise<Outcome> => ({
        status: "clarification_required",
        slot: "product",
        query: "soap",
        reason: "ambiguous",
        candidates: [{ id: "r3", label: "Dettol Soap 75g" }, { id: "r9", label: "Lux Soap 100g" }],
        message: 'More than one product matches "soap".',
        transcript: "soap quantity 2",
        understood: "change the quantity of soap to 2",
        action: {} as never,
        clarificationId: "c1",
        expiresAt: null,
      })),
    });
    await speakCommand();
    await screen.findByText(/More than one product matches "soap"\. Which one did you mean\?/);
    expect(title()).toBe("Which one? Choose one");
    fireEvent.click(screen.getByRole("button", { name: "Dettol Soap 75g" }));
    await screen.findByRole("button", { name: "Apply change" });
    expect(p.resolveClarification).toHaveBeenCalledWith("c1", "r3");
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("an unknown retailer is refused in Hinglish: nothing changes and the microphone is ready again", async () => {
    const p = setup({
      initialLang: undefined,
      interpret: vi.fn(async (): Promise<Outcome> => ({ status: "clarification_required", slot: "retailer", query: "Sharma Store", reason: "not_found", candidates: [], message: 'No retailer called "Sharma Store".', transcript: "", understood: "", action: {} as never, clarificationId: null, expiresAt: null })),
    });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText('"Sharma Store" naam ka koi retailer is document mein nahi mila. Kuch bhi change nahi hua — sahi naam ke saath dobara boliye.');
    expect(title()).toBe("Kuch bhi change nahi hua");
    expect((screen.getByRole("button", { name: "Boliye" }) as HTMLButtonElement).disabled).toBe(false);
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("an unclear quantity is refused: nothing changes", async () => {
    setup({ initialLang: undefined, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "unsupported", reason: "No clear quantity was heard. Nothing was changed.", transcript: "" })) });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText("Quantity saaf sunai nahi di, isliye kuch bhi change nahi hua. Number dobara boliye.");
  });

  it("show information: missing details are listed and the tables point at them", async () => {
    const p = setup({
      interpret: vi.fn(async (): Promise<Outcome> => ({
        status: "answer",
        query: "missing_info",
        message: "2 required details are missing.",
        items: [{ message: "Surf Excel 1kg: quantity is missing", severity: "blocking", rowId: "r1", field: "quantity" }, { message: "Raju General Store: delivery details missing", severity: "blocking", groupId: "g2", field: "deliveryOrInstructions" }],
        transcript: null,
      })),
    });
    await speakCommand();
    await screen.findByText(/^I'm checking whether any product information is missing\. I found 2 missing details/);
    expect(title()).toBe("Here is what I found");
    expect(p.onAttention).toHaveBeenLastCalledWith([{ groupId: "g1", rowId: "r1", field: "quantity" }, { groupId: "g2", rowId: undefined, field: "deliveryOrInstructions" }]);
    fireEvent.click(screen.getByRole("button", { name: "Surf Excel 1kg: quantity is missing" }));
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g1", rowId: "r1", field: "quantity" });
  });

  it("show information: the document's tables are shown retailer by retailer, nothing is added or merged", async () => {
    const p = setup({
      initialLang: undefined,
      interpret: vi.fn(async (): Promise<Outcome> => ({
        status: "answer",
        query: "populate",
        message: "",
        items: [],
        table: [{ retailer: "Annapurna Stores", lines: [{ product: "Surf Excel 1kg", quantity: "4", unit: "packet" }] }, { retailer: "Raju General Store", lines: [{ product: "Colgate 100g", quantity: "24", unit: "piece" }, { product: "Dettol Soap 75g", quantity: "1", unit: "box" }] }],
        transcript: null,
      })),
    });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText(/^Saare products pehle se apne-apne retailer ki alag table mein hain: Annapurna Stores \(1\), Raju General Store \(2\)/);
    expect(screen.getByRole("table", { name: "Raju General Store" })).toBeTruthy();
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("never approves: an approval request is answered with where the button is", async () => {
    const p = setup({ interpret: vi.fn(async (): Promise<Outcome> => ({ status: "approval_requested", proposed: {} as never, blocking: [], message: "Approving creates 2 draft orders.", transcript: null })) });
    await speakCommand();
    await screen.findByText(/I don't approve orders myself/);
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("a refusal is said in Hinglish; the exact reason stays visible", async () => {
    setup({ initialLang: undefined, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "unsupported", reason: 'I could not understand "xyz" as a supported command. Nothing was changed.', transcript: "xyz" })) });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText(/^Maaf kijiye, yeh command samajh mein nahi aayi, isliye kuch bhi change nahi hua\./);
    expect(screen.getByText(/I could not understand "xyz"/)).toBeTruthy();
  });

  it.each([
    ["add", { action: { action: "add_order_line", retailer: "annapurna stores", product_name: "Good Day", quantity: "2", unit: "case" }, preview: { summary: "", question: "", confirmLabel: "Add line", changes: [{ target: { kind: "row", id: "new" }, label: "Good Day", before: null, after: "2 case" }] } }, "Haan, add kijiye", "Maine Annapurna Stores mein Good Day ke 2 case add kar diye hain. Change save ho gaya hai.", ["Annapurna Stores", "Good Day"]],
    ["remove", { action: { action: "remove_order_line", retailer: "raju general store", product: "dettol" }, preview: { summary: "", question: "", confirmLabel: "Delete line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g", before: null, after: null }] } }, "Haan, remove kijiye", "Maine Dettol Soap 75g ko Raju General Store se remove kar diya hai. Change save ho gaya hai.", ["Raju General Store", "Dettol Soap 75g"]],
    ["move", { action: { action: "move_order_line", product: "dettol", to_retailer: "annapurna stores" }, preview: { summary: "", question: "", confirmLabel: "Move line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g — retailer", before: "Raju General Store", after: "Annapurna Stores" }] } }, "Haan, move kijiye", "Maine Dettol Soap 75g ko Annapurna Stores mein move kar diya hai. Change save ho gaya hai.", ["Raju General Store", "Dettol Soap 75g"]],
    ["undo after a removal", { action: { action: "revert_change", audit_event_id: "e1" }, ops: [{ op: "restore_row", index: 1, row: { ...review.rows[2] } }], preview: { summary: "", question: "", confirmLabel: "Restore line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g — line", before: "removed", after: "restored" }] } }, "Haan, undo kijiye", "Maine Dettol Soap 75g ki line Raju General Store mein wapas laa di hai. Change save ho gaya hai.", ["Raju General Store", "Dettol Soap 75g"]],
  ])("by voice: %s is shown for confirmation, applied only on the button, then said in Hinglish", async (_name, extra, button, done, crumbs) => {
    const proposal = colgate30({ ...(extra as Partial<Proposal>), valueCheck: null } as Partial<Proposal>);
    const p = setup({ initialLang: undefined, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal })) });
    await speakCommand("Rokiye aur bhejiye");
    const confirm = await screen.findByRole("button", { name: button });
    expect([...document.querySelectorAll(".vf-crumbs span")].map((e) => e.textContent)).toEqual(crumbs);
    expect(p.decide).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await screen.findByText(done);
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, undefined);
  });

  it("replies are spoken by the speech service; tapping the microphone while it speaks stops the reply and listens", async () => {
    const players: { src: string; paused: boolean }[] = [];
    vi.stubGlobal(
      "Audio",
      class {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        paused = false;
        constructor(public src: string) {
          players.push(this);
        }
        play() {
          return Promise.resolve(); // never ends by itself: still speaking
        }
        pause() {
          this.paused = true;
        }
      },
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:reply", revokeObjectURL: () => {} }));
    const speak = vi.fn(async () => new Blob([new Uint8Array([1])], { type: "audio/mpeg" }));
    const p = setup({ initialLang: undefined, speak });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText(/taiyaar hoon/);
    await waitFor(() => expect(speak).toHaveBeenCalledWith(expect.stringMatching(/^Main Raju General Store mein Colgate 100g ki quantity 24 se 30/)));
    await waitFor(() => expect(title()).toBe("Jawab bol rahe hain…"));
    fireEvent.click(screen.getByRole("button", { name: "Bolna band kijiye" }));
    await waitFor(() => expect(players[0].paused).toBe(true));
    // Decline, then speak over the next reply: the reply stops and the microphone opens.
    fireEvent.click(screen.getByRole("button", { name: "Nahi, rehne dijiye" }));
    await screen.findByText("Theek hai, maine kuch bhi change nahi kiya.");
    await waitFor(() => expect(players).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Boliye" }));
    await waitFor(() => expect(players[1].paused).toBe(true));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
  });

  it("muting stops spoken replies", async () => {
    const speak = vi.fn(async () => null);
    setup({ speak });
    fireEvent.click(screen.getByRole("button", { name: "Mute replies" }));
    await speakCommand();
    await screen.findByRole("button", { name: "Apply change" });
    expect(speak).not.toHaveBeenCalled();
  });

  it("when speech recognition is off here the microphone is disabled and says so", () => {
    const p = setup({ voiceEnabled: false, autoListen: true });
    expect((screen.getByRole("button", { name: "Speak" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Voice commands are turned off on this installation/)).toBeTruthy();
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  it("the language toggle switches the screen, including the greeting", () => {
    setup({ initialLang: undefined });
    expect(screen.getByText(/^Maine aapka document read kar liya hai\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect(screen.getByText(/^I've read your document/)).toBeTruthy();
    expect(title()).toBe("Ready — tap the microphone and speak");
  });

  it("names the retailer, line and field being changed", () => {
    expect(focusLabel(colgate30(), review, "english")).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
    expect(focusLabel(colgate30(), review, "hinglish")).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
  });
});


describe("direct application and questions (D-079)", () => {
  const applied = (proposal: Proposal): Outcome => ({ status: "applied", proposal: { ...proposal, status: "applied" } as Proposal, view: {} as never, transcript: "x", carry: { action: "update", retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" } });
  const colgate32 = () =>
    colgate30({
      action: { action: "update_order_line", retailer: "raju general store", product: "colgate", field: "quantity", new_value: "32", new_status: "present" },
      preview: { summary: "", question: "", confirmLabel: "Apply change", changes: [{ target: { kind: "row", id: "r2", field: "quantity" }, label: "Colgate 100g — quantity", before: snap("24"), after: snap("32") }] },
      valueCheck: null,
    } as unknown as Partial<Proposal>);

  it("a clear command is applied without a confirmation card or typing: 'Theek hai …' then 'Ho gaya! …', with Undo", async () => {
    const p = setup({ initialLang: undefined, interpret: vi.fn(async (): Promise<Outcome> => applied(colgate32())) });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText("Theek hai — Raju General Store mein Colgate 100g ki quantity 24 se 32 kar rahe hain…");
    expect(screen.queryByRole("button", { name: /Haan/ })).toBeNull();
    expect(document.querySelector(".number-pad")).toBeNull();
    await screen.findByText("Ho gaya! Maine Colgate 100g ki quantity 24 se 32 kar di hai. Change save ho gaya hai.", undefined, { timeout: 2000 });
    expect(title()).toBe("Ho gaya!");
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g2", rowId: "r2", field: "quantity" });
    expect([...document.querySelectorAll(".vf-step")].map((e) => e.textContent!.replace(/[✓…]/g, "").trim())).toEqual(["Suna", "Samjha", "Table mein mila", "Save ho gaya"]);
    expect(p.decide).not.toHaveBeenCalled();
    // Undo is one tap away, through the same server path.
    fireEvent.click(screen.getByRole("button", { name: "Undo kijiye" }));
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("undo", undefined));
  });

  it("the next command carries what the conversation was about", async () => {
    const interpret = vi.fn(async (): Promise<Outcome> => applied(colgate32()));
    setup({ interpret });
    await speakCommand();
    await screen.findByText(/^Done! /, undefined, { timeout: 2000 });
    await speakCommand();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect(interpret.mock.calls[1]).toEqual(["t1", expect.any(String), { carry: { action: "update", retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" } }]);
  });

  it("a number in doubt is offered as choices (never typed); choosing one sends it with the command's context", async () => {
    const carry = { action: "update" as const, retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" as const };
    const p = setup({
      initialLang: undefined,
      interpret: vi.fn(async (): Promise<Outcome> => ({ status: "ask", missing: "which_number", message: "Did you mean 30 or 13? Choose the number, or say it again.", options: ["30", "13"], carry, transcript: "x" })),
      command: vi.fn(async (): Promise<Outcome> => applied(colgate30({ valueCheck: null } as Partial<Proposal>))),
    });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText("Maine 30 suna — 30 ya 13? Sahi number chuniye ya dobara boliye.");
    expect(title()).toBe("Ek baat bataiye");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Boliye" }) as HTMLButtonElement).disabled).toBe(false); // or say it again
    fireEvent.click(screen.getByRole("button", { name: "13" }));
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("13", { carry, chosenValue: "13" }));
  });

  it("a missing part is one specific question, answered by voice with the context", async () => {
    const carry = { action: "update" as const, retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" as const };
    const interpret = vi
      .fn<(id: string, r?: string, extra?: { carry?: object }) => Promise<Outcome>>()
      .mockResolvedValueOnce({ status: "ask", missing: "value", message: "What should the quantity of Colgate 100g be? Say the number.", carry, transcript: "x" })
      .mockResolvedValueOnce(applied(colgate32()));
    setup({ initialLang: undefined, interpret });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText("Colgate 100g ki quantity kitni karni hai? Bas number boliye.");
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText(/^Theek hai — /);
    expect(interpret.mock.calls[1][2]).toEqual({ carry });
  });

  it("removing a line still asks once, with a single tap", async () => {
    const remove = colgate30({
      action: { action: "remove_order_line", retailer: "raju general store", product: "dettol" },
      preview: { summary: "", question: "", confirmLabel: "Delete line", changes: [{ target: { kind: "row", id: "r3" }, label: "Dettol Soap 75g", before: null, after: null }] },
      valueCheck: null,
    } as unknown as Partial<Proposal>);
    const p = setup({ initialLang: undefined, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: remove })) });
    await speakCommand("Rokiye aur bhejiye");
    fireEvent.click(await screen.findByRole("button", { name: "Haan, remove kijiye" }));
    await waitFor(() => expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, undefined));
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

describe("undo after removal wording (D-077)", () => {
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
  });});
