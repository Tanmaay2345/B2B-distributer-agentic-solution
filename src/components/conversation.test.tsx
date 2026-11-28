// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import type { ReplyLanguage } from "@/server/voice/language";
import { ApiError } from "./api";
import { ConversationPanel } from "./conversation";
import type { KnownMicPermission, MicrophoneAccess } from "./microphone-permission";
import type { VoiceScene } from "./voice-scene";
import { confirmLabel, confirmQuestion, doneText, focusLabel, greeting, isEndPhrase, proposalFocus, workingOn } from "./conversation-text";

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
    // A move goes to the retailer's heading, because that is the field it changes (D-093).
    const base = colgate30();
    const moved = { ...base, preview: { ...base.preview, changes: [{ target: { kind: "row", id: "r2" }, label: "", before: "a", after: "b", moved: { fromGroupId: "g2", toGroupId: "g1" } }] } } as Proposal;
    expect(proposalFocus(moved, review)).toEqual({ groupId: "g2", rowId: "r2", field: "productName", heading: true });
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

const allowed: MicrophoneAccess = { known: "granted", current: async () => "granted", subscribe: () => () => {}, request: async () => {} };

function setup(overrides: Partial<Parameters<typeof ConversationPanel>[0]> = {}) {
  const mic = {
    level: undefined as ((l: number, atMs: number) => void) | undefined,
    autoStop: undefined as (() => void) | undefined,
    interrupted: undefined as (() => void) | undefined,
    cancel: vi.fn(),
    stop: vi.fn(async (_parts?: { startMs: number; endMs: number }[]) => wav),
  };
  const props = {
    review,
    issues: [] as Issue[],
    disabled: false,
    nextTurnMs: 3_600_000, // one turn at a time here; the tests of the conversation set it (D-101)
    transcribe: vi.fn(async (_audio: Uint8Array, _requestId?: string) => ({ id: "t1", transcript: "Raju General Store mein Colgate ki quantity tees kar do" }) as Transcription),
    interpret: vi.fn(async (_id: string | string[], _requestId?: string, _extra?: object): Promise<Outcome> => ({ status: "proposal_created", proposal: colgate30() })),
    decide: vi.fn(async () => undefined as Proposal | void),
    resolveClarification: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: colgate30() })),
    cancelClarification: vi.fn(async () => ({})),
    command: vi.fn(async (_text: string, _extra?: object): Promise<Outcome> => ({ status: "unsupported", reason: "x", transcript: null })),
    startRecording: vi.fn(async (onAutoStop: () => void, onLevel?: (l: number, atMs: number) => void, onInterrupted?: () => void) => {
      mic.autoStop = onAutoStop;
      mic.level = onLevel;
      mic.interrupted = onInterrupted;
      return { stop: mic.stop, cancel: mic.cancel };
    }),
    microphone: allowed,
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
/** The change is saved: the table and the spoken reply carry it, so there is nothing to read in a card (D-102). */
const doneNow = () => waitFor(() => expect(document.querySelector(".vf-done, .vf-ready")).toBeTruthy(), { timeout: 2000 });
const endConversation = async (name = "End conversation") => fireEvent.click(await screen.findByRole("button", { name }));
/** Background noise and speech loudness (RMS), fed as ~85 ms microphone readings on the recording's clock. */
const NOISE = 0.004;
const SPEECH = 0.08;
function feeder(p: { mic: { level?: (l: number, atMs: number) => void } }) {
  let t = 0;
  return (level: number, ms: number) => {
    for (let e = 0; e < ms; e += 85) {
      t += 85;
      act(() => p.mic.level?.(level, t));
    }
  };
}
/** Tap the microphone, then stop: the recording goes to the speech service and the command interpreter. */
async function speakCommand(stopName = "Stop and send") {
  fireEvent.click(screen.getByRole("button", { name: /, (Speak|Boliye)$/ }));
  fireEvent.click(await screen.findByRole("button", { name: (name) => name.endsWith(`, ${stopName}`) }));
}
const pad = (digits: string) => {
  for (const d of digits) fireEvent.click(screen.getByRole("button", { name: d }));
};

describe("voice-first screen (D-078)", () => {
  it("has no text box, no chat log and no suggestions: the Listening button alone until something is said", () => {
    setup();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("log")).toBeNull();
    expect(document.querySelector("form")).toBeNull();
    expect(title()).toBe("Ready — tap the microphone and speak");
    expect(document.querySelector(".vf-card")).toBeNull();
    expect(screen.queryByText(/^I've read your document/)).toBeNull();
    expect(screen.getByRole("button", { name: "Listening, Speak" })).toBeTruthy();
  });

  it("spoken update: listening → processing → what was heard → confirmation → exact number on digit buttons → done", async () => {
    let finish!: (t: Transcription) => void;
    const p = setup({ transcribe: vi.fn(() => new Promise<Transcription>((r) => (finish = r))) });
    fireEvent.click(screen.getByRole("button", { name: "Listening, Speak" }));
    await waitFor(() => expect(title()).toMatch(/^Listening…/));
    act(() => p.mic.level!(0.05, 85));
    expect(document.querySelector(".vf-pill.recording")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /, Stop and send$/ }));
    await waitFor(() => expect(title()).toMatch(/writing down what you said/));
    expect(p.interpret).not.toHaveBeenCalled();
    await act(async () => finish({ id: "t1", transcript: "change colgate quantity to thirty for raju general store" } as Transcription));
    expect(screen.getByText(/“change colgate quantity to thirty for raju general store”/)).toBeTruthy();
    expect(p.interpret).toHaveBeenCalledWith("t1", expect.any(String), { carry: undefined });
    await screen.findByText("I'm updating Colgate 100g's quantity for Raju General Store. Please check it — nothing changes until you confirm.");
    expect(title()).toBe("Waiting for your confirmation");
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g2", rowId: "r2", field: "quantity" });
    expect([...document.querySelectorAll(".vf-crumbs span")].map((e) => e.textContent)).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
    expect((document.querySelector(".vf-pill") as HTMLButtonElement).disabled).toBe(true);
    // A possibly misheard number: nothing is pre-filled, Apply stays off until it is entered — on buttons, not a text box.
    expect(screen.queryByRole("textbox")).toBeNull();
    const apply = screen.getByRole("button", { name: "Apply change" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    pad("31");
    fireEvent.click(screen.getByRole("button", { name: "Delete last digit" }));
    pad("0");
    expect(document.querySelector(".number-pad-value")!.textContent).toBe("30");
    fireEvent.click(apply);
    await doneNow();
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, "30");
    expect(title()).toBe("Done!");
    expect(document.querySelector("section.vf-done")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  });

  it("stops by itself only after the speaker has finished (a long quiet), not at a short pause", async () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Listening, Speak" }));
    await waitFor(() => expect(title()).toMatch(/^Listening…/));
    const feed = feeder(p);
    feed(NOISE, 300);
    feed(SPEECH, 1500);
    feed(NOISE, 3000);
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(NOISE, 3200);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
  });

  it("opening the screen never starts the microphone: only the Listening button does", async () => {
    const p = setup();
    await act(async () => {});
    expect(p.startRecording).not.toHaveBeenCalled();
    const pill = screen.getByRole("button", { name: "Listening, Speak" });
    expect(pill.textContent).toBe("Listening");
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(pill);
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    expect((await screen.findByRole("button", { name: "Listening..., Stop and send" })).getAttribute("aria-pressed")).toBe("true");
  });

  // D-107: allowed for the site and still refused is the computer's setting, not the site's: the steps say so.
  it("refused although the site is allowed: the computer's microphone setting is explained, and Try again asks again; nothing is sent", async () => {
    const startRecording = vi.fn(async () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })));
    const p = setup({ initialLang: undefined, startRecording });
    fireEvent.click(screen.getByRole("button", { name: /, Boliye$/ }));
    await screen.findByText("Aapke computer ne browser ke liye microphone band kiya hua hai, isliye website use nahi kar sakti.");
    expect(screen.getByText("Microphone permission chahiye")).toBeTruthy();
    expect(screen.getByText(/^Mac: System Settings > Privacy & Security > Microphone/)).toBeTruthy();
    expect(title()).toBe("Kuch gadbad ho gayi");
    fireEvent.click(screen.getByRole("button", { name: "Phir se koshish kijiye" }));
    await waitFor(() => expect(startRecording).toHaveBeenCalledTimes(2));
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("ending while recording sends nothing to the speech service", async () => {
    const p = setup({ initialLang: undefined });
    fireEvent.click(screen.getByRole("button", { name: /, Boliye$/ }));
    await endConversation("Baat khatam kijiye");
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

  // Found in the end-to-end journey (D-105): the server's "Record again, or type the command." reached the screen,
  // though there is nothing to type into here.
  it("an empty recording is explained without advising to type, and nothing is interpreted", async () => {
    const transcribe = vi.fn(async () => {
      throw Object.assign(new Error("empty"), { code: "EMPTY_FILE", message: "The recording contains no sound. Record again, or type the command." });
    });
    const p = setup({ transcribe });
    await speakCommand();
    await screen.findByText(/The recording contains no sound\. Record again\./);
    expect(document.body.textContent).not.toMatch(/type the command/i);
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
    const interpret = vi.fn(async (_id: string | string[], _r?: string): Promise<Outcome> => {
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
    await doneNow();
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
    expect((screen.getByRole("button", { name: "Waiting for your confirmation" }) as HTMLButtonElement).disabled).toBe(true);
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
    expect((screen.getByRole("button", { name: /, Boliye$/ }) as HTMLButtonElement).disabled).toBe(false);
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
    void done;
    await doneNow();
    expect(p.decide).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), true, undefined);
  });

  it("replies are spoken by the speech service; the button waits for them, and stopping one brings it back", async () => {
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
    // Decline: nothing can be recorded over the reply; stopping it brings the button back.
    fireEvent.click(screen.getByRole("button", { name: "Nahi, rehne dijiye" }));
    await screen.findByText("Theek hai, maine kuch bhi change nahi kiya.");
    await waitFor(() => expect(players).toHaveLength(2));
    expect(document.querySelector(".vf-pill")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Bolna band kijiye" }));
    await waitFor(() => expect(players[1].paused).toBe(true));
    fireEvent.click(await screen.findByRole("button", { name: /, Boliye$/ }));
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
    const p = setup({ voiceEnabled: false });
    expect((screen.getByRole("button", { name: "Voice is turned off" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Voice commands are turned off on this installation/)).toBeTruthy();
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  it("there is nothing to choose: no language control of any kind", () => {
    setup({ initialLang: undefined });
    expect(document.querySelector(".chip, .vf-lang, [aria-label='Language']")).toBeNull();
    for (const name of ["Auto", "English", "हिंदी", "ਪੰਜਾਬੀ", "Hinglish", "Punjabi-English"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(localStorage.getItem("assistant-reply-language")).toBeNull();
  });

  it("names the retailer, line and field being changed", () => {
    expect(focusLabel(colgate30(), review, "english")).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
    expect(focusLabel(colgate30(), review, "hinglish")).toEqual(["Raju General Store", "Colgate 100g", "quantity"]);
  });
});



describe("pause-tolerant listening (D-080)", () => {
  async function listen(overrides: Parameters<typeof setup>[0] = {}) {
    const p = setup(overrides);
    fireEvent.click(screen.getByRole("button", { name: /, (Speak|Boliye)$/ }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalled());
    return { p, feed: feeder(p) };
  }

  it("a sentence without pauses is sent once, trimmed to the speech, after the speaker stops", async () => {
    const { p, feed } = await listen();
    feed(NOISE, 400);
    feed(SPEECH, 2500);
    feed(NOISE, 5900);
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(NOISE, 300);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
    const parts = p.mic.stop.mock.calls[0][0]!;
    expect(parts).toHaveLength(1);
    expect(parts[0].startMs).toBeGreaterThanOrEqual(0);
    expect(parts[0].startMs).toBeLessThan(500);
    expect(parts[0].endMs).toBeGreaterThan(2800);
    expect(parts[0].endMs).toBeLessThan(3800); // the trailing quiet is not sent
  });

  it.each([
    ["2-second pauses", 2000],
    ["5-second pauses", 5000],
  ])("%s between retailer, product and quantity do not end the command", async (_name, pause) => {
    const { p, feed } = await listen();
    feed(NOISE, 300);
    feed(SPEECH, 1200); // "Raju General Store mein"
    feed(NOISE, pause);
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(SPEECH, 900); // "Colgate"
    feed(NOISE, pause);
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(SPEECH, 900); // "32 kar do"
    feed(NOISE, 6200);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
    expect(p.interpret).toHaveBeenCalledTimes(1);
    // The whole sentence, in its three spoken parts; the long pauses are not sent (they garble recognition).
    const parts = p.mic.stop.mock.calls[0][0]!;
    expect(parts).toHaveLength(3);
    const sent = parts.reduce((n, x) => n + (x.endMs - x.startMs), 0);
    expect(sent).toBeGreaterThan(3000);
    expect(sent).toBeLessThan(3000 + 2500); // speech plus short joins, whatever the pauses were
  });

  it("during a pause it says it is still listening, then when it will send; the button holds still", async () => {
    const { feed } = await listen({ initialLang: undefined });
    feed(NOISE, 300);
    feed(SPEECH, 1000);
    expect(title()).toMatch(/^Sun rahe hain…/);
    feed(NOISE, 1800);
    expect(title()).toMatch(/^Hum abhi bhi sun rahe hain…/);
    expect(document.querySelector(".vf-pill.held")).toBeTruthy();
    feed(NOISE, 2000);
    feed(SPEECH, 500); // they continue: back to listening, no countdown
    expect(title()).toMatch(/^Sun rahe hain…/);
  });

  it("a slow speaker with short gaps inside words and a soft voice is one command", async () => {
    const { p, feed } = await listen();
    feed(NOISE, 300);
    for (let i = 0; i < 12; i++) {
      feed(0.03, 500);
      feed(NOISE, 350);
    }
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(NOISE, 6200);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
  });

  it("steady background noise is learned: pauses at the noise level still end the command; speech above it is heard", async () => {
    const { p, feed } = await listen();
    feed(0.02, 400); // shop noise
    feed(0.15, 1500);
    feed(0.022, 3000); // pause, noise only
    expect(p.transcribe).not.toHaveBeenCalled();
    feed(0.15, 1000);
    feed(0.021, 6200);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
  });

  it("nobody speaks: listening stops after the safeguard and NOTHING is sent", async () => {
    const { p, feed } = await listen({ initialLang: undefined });
    feed(NOISE, 12200);
    await screen.findByText("Kuch sunai nahi diya, isliye sunna band kar diya.");
    expect(p.mic.cancel).toHaveBeenCalled();
    expect(p.mic.stop).not.toHaveBeenCalled();
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("a click or cough is not a command", async () => {
    const { p, feed } = await listen();
    feed(NOISE, 300);
    feed(0.2, 85); // one loud reading
    feed(NOISE, 12000);
    await waitFor(() => expect(p.mic.cancel).toHaveBeenCalled());
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("the microphone stopping mid-sentence sends nothing and offers to try again", async () => {
    const { p, feed } = await listen({ initialLang: undefined });
    feed(NOISE, 300);
    feed(SPEECH, 1000);
    act(() => p.mic.interrupted?.());
    await screen.findByText("Microphone beech mein band ho gaya, isliye recording bheji nahi gayi. Phir se koshish kijiye.");
    expect(p.transcribe).not.toHaveBeenCalled();
    expect(p.mic.cancel).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Phir se koshish kijiye" }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
  });

  it("Stop during a pause sends at once — and only once, even if the end-of-speech decision follows", async () => {
    const { p, feed } = await listen();
    feed(NOISE, 300);
    feed(SPEECH, 1500);
    feed(NOISE, 2000);
    fireEvent.click(screen.getByRole("button", { name: /, Stop and send$/ }));
    feed(NOISE, 7000); // late readings after stopping change nothing
    act(() => p.mic.autoStop?.());
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(p.mic.stop).toHaveBeenCalledTimes(1);
  });

  it("someone talking for the whole limit is stopped by the safeguard and sent once", async () => {
    const { p, feed } = await listen({ endpoint: { maxRecordingMs: 10000 } });
    feed(NOISE, 300);
    feed(SPEECH, 10000);
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
  });

  it("nothing is interpreted while the person is still speaking or pausing", async () => {
    const { p, feed } = await listen();
    feed(NOISE, 300);
    for (let i = 0; i < 3; i++) {
      feed(SPEECH, 800);
      feed(NOISE, 4000);
    }
    expect(p.transcribe).not.toHaveBeenCalled();
    expect(p.interpret).not.toHaveBeenCalled();
    expect(p.decide).not.toHaveBeenCalled();
  });
});


describe("fast end of speech (D-081): sent as soon as the command is complete, never mid-sentence", () => {
  /** A recorder that can hand over parts while recording (as the browser recorder does). */
  async function listenWithParts(answers: { transcript: string; complete: boolean }[], overrides: Parameters<typeof setup>[0] = {}) {
    const calls: { audioParts: unknown; prefix?: string }[] = [];
    let n = 0;
    const transcribe = vi.fn(async (_audio: Uint8Array, _r?: string, prefix?: string) => {
      const a = answers[n++] ?? { transcript: "", complete: false };
      calls.push({ audioParts: null, prefix });
      return { id: `t${n}`, transcript: a.transcript, complete: a.complete } as Transcription & { complete: boolean };
    });
    const p = setup({ transcribe, ...overrides });
    const snapshot = vi.fn(async (_parts: { startMs: number; endMs: number }[]) => wav);
    (p.startRecording as ReturnType<typeof vi.fn>).mockImplementation(async (onAutoStop: () => void, onLevel?: (l: number, atMs: number) => void, onInterrupted?: () => void) => {
      p.mic.autoStop = onAutoStop;
      p.mic.level = onLevel;
      p.mic.interrupted = onInterrupted;
      return { stop: p.mic.stop, cancel: p.mic.cancel, snapshot };
    });
    fireEvent.click(screen.getByRole("button", { name: /, (Speak|Boliye)$/ }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalled());
    let t = 0;
    const feed = (level: number, ms: number) => {
      for (let e = 0; e < ms; e += 85) {
        t += 85;
        act(() => p.mic.level?.(level, t));
      }
    };
    const settle = () => act(async () => {});
    return { p, feed, snapshot, transcribe, calls, now: () => t, settle };
  }

  it("no pause: sent about 0.7–0.9 s after the last word (not 6 s), interpreted once", async () => {
    const { p, feed, snapshot, transcribe, now, settle } = await listenWithParts([{ transcript: "Raju store mein Colgate 32 kar do", complete: true }]);
    feed(NOISE, 300);
    feed(SPEECH, 2500);
    const lastWord = now();
    let sentAt = -1;
    for (let i = 0; i < 30 && sentAt < 0; i++) {
      feed(NOISE, 85);
      if (snapshot.mock.calls.length) sentAt = now();
    }
    expect(sentAt - lastWord).toBeGreaterThanOrEqual(700);
    expect(sentAt - lastWord).toBeLessThanOrEqual(900);
    await settle();
    // Complete — but nothing is acted on before 1.2 s of quiet after the last word (someone may still go on).
    expect(p.interpret).not.toHaveBeenCalled();
    feed(NOISE, 500);
    await settle();
    expect(now() - lastWord).toBeLessThanOrEqual(1500);
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(p.interpret).toHaveBeenCalledWith("t1", expect.any(String), expect.anything());
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(p.mic.stop).not.toHaveBeenCalled(); // nothing left to send
    expect(p.mic.cancel).toHaveBeenCalled();
  });

  it.each([
    ["short (1 s)", 1000],
    ["medium (2 s)", 2000],
    ["long (4.5 s)", 4500],
  ])("'Raju store mein… [%s pause] Colgate ki quantity 32 kar do': the first part is checked but not interpreted; the whole sentence is", async (_n, pause) => {
    const { p, feed, snapshot, transcribe, calls, settle } = await listenWithParts([
      { transcript: "Raju store mein", complete: false },
      { transcript: "Colgate ki quantity 32 kar do", complete: true },
    ], { initialLang: undefined });
    feed(NOISE, 300);
    feed(SPEECH, 1200);
    feed(NOISE, pause);
    await settle();
    expect(p.interpret).not.toHaveBeenCalled();
    feed(SPEECH, 1800);
    feed(NOISE, 1000);
    await settle();
    feed(NOISE, 400);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(p.interpret).toHaveBeenCalledWith(["t1", "t2"], expect.any(String), expect.anything());
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(calls[1].prefix).toBe("Raju store mein");
    // Each part was sent once, and the parts do not overlap.
    const [a] = snapshot.mock.calls[0];
    const [b] = snapshot.mock.calls[1];
    expect(b[0].startMs).toBeGreaterThanOrEqual(a[a.length - 1].endMs); // contiguous at most: no audio sent twice
  });

  it("the person goes on while a part is being checked: nothing is interpreted until they finish", async () => {
    let release!: (v: Transcription & { complete: boolean }) => void;
    const transcribe = vi
      .fn<(a: Uint8Array, r?: string, prefix?: string) => Promise<Transcription & { complete?: boolean | null }>>()
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockResolvedValueOnce({ id: "t2", transcript: "32 karni hai", complete: true } as Transcription & { complete: boolean });
    const { p, feed, snapshot, settle } = await listenWithParts([], { transcribe });
    feed(NOISE, 300);
    feed(SPEECH, 1500); // "Colgate ki quantity 24 se"
    feed(NOISE, 900);
    expect(snapshot).toHaveBeenCalledTimes(1);
    feed(SPEECH, 1000); // goes on before the first part is back
    await settle();
    await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
    await act(async () => release({ id: "t1", transcript: "Colgate ki quantity 24 se", complete: true } as Transcription & { complete: boolean }));
    expect(p.interpret).not.toHaveBeenCalled();
    feed(NOISE, 1000);
    await settle();
    feed(NOISE, 400);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledWith(["t1", "t2"], expect.any(String), expect.anything()));
    expect(p.interpret).toHaveBeenCalledTimes(1);
  });

  it("live 2026-11-05 (F3): a part that looks complete is not acted on if the person goes on within 1.2 s", async () => {
    const { p, feed, transcribe, settle } = await listenWithParts([
      { transcript: "Colgate ki quantity chaalis kar do", complete: true }, // a mishearing that reads as complete
      { transcript: "nahi battees kar do", complete: true },
    ]);
    feed(NOISE, 300);
    feed(SPEECH, 1500);
    feed(NOISE, 1100); // checked at ~0.7 s; the answer is back; quiet not yet 1.2 s
    await settle();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(p.interpret).not.toHaveBeenCalled();
    feed(SPEECH, 1000); // they go on
    feed(NOISE, 1400);
    await settle();
    feed(NOISE, 300);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(p.interpret).toHaveBeenCalledWith(["t1", "t2"], expect.any(String), expect.anything());
  });

  it("an unfinished sentence and then silence: after the long pause the parts are interpreted once (the server asks the missing part)", async () => {
    const { p, feed, transcribe, settle } = await listenWithParts([{ transcript: "Raju store mein Colgate", complete: false }]);
    feed(NOISE, 300);
    feed(SPEECH, 1500);
    feed(NOISE, 5000);
    await settle();
    expect(p.interpret).not.toHaveBeenCalled();
    feed(NOISE, 1200);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(transcribe).toHaveBeenCalledTimes(1); // the silence was not sent again
  });

  it("Stop while a part is being checked: the rest is sent once and the command interpreted once", async () => {
    const { p, feed, transcribe, settle } = await listenWithParts([
      { transcript: "Annapurna mein Maggi", complete: false },
      { transcript: "5 packet add kar do", complete: true },
    ]);
    feed(NOISE, 300);
    feed(SPEECH, 1200);
    feed(NOISE, 900);
    feed(SPEECH, 1200);
    fireEvent.click(screen.getByRole("button", { name: /, Stop and send$/ }));
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    expect(p.interpret).toHaveBeenCalledWith(["t1", "t2"], expect.any(String), expect.anything());
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(p.mic.stop).toHaveBeenCalledTimes(1);
  });

  it("a slow speaker: the quiet that ends a command grows with their own gaps between words", async () => {
    const { p, feed, snapshot, settle } = await listenWithParts([
      { transcript: "Raju store mein", complete: false },
      { transcript: "Colgate battees kar do", complete: true },
    ]);
    feed(NOISE, 300);
    for (let i = 0; i < 6; i++) {
      feed(0.03, 400);
      feed(NOISE, 600); // 0.6 s between words
    }
    // After the first gaps the threshold adapts above the speaker's 0.6 s gaps (550 + 1.5 × 600 = 1.4 s).
    const checks = snapshot.mock.calls.length;
    feed(0.03, 400);
    feed(NOISE, 1200);
    expect(snapshot.mock.calls.length).toBe(checks); // 1.2 s is still within this speaker's rhythm
    feed(NOISE, 400);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
  });

  it("a very short command ('undo kar do') is sent quickly too", async () => {
    const { p, feed, snapshot, now, settle } = await listenWithParts([{ transcript: "undo kar do", complete: true }]);
    feed(NOISE, 300);
    feed(SPEECH, 700);
    const last = now();
    for (let i = 0; i < 20 && snapshot.mock.calls.length === 0; i++) feed(NOISE, 85);
    expect(now() - last).toBeLessThanOrEqual(900);
    await settle();
    feed(NOISE, 500);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
  });

  it("low-volume speech in a noisy room is still detected and sent early", async () => {
    const { p, feed, snapshot, settle } = await listenWithParts([{ transcript: "Raju store mein Colgate 32 kar do", complete: true }]);
    feed(0.012, 400); // noise
    feed(0.045, 2000); // soft voice, ~3.7× the noise
    feed(0.013, 1000);
    expect(snapshot).toHaveBeenCalledTimes(1);
    await settle();
    feed(0.013, 400);
    await settle();
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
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
    const p = setup({ initialLang: undefined, doneMs: 0, interpret: vi.fn(async (): Promise<Outcome> => applied(colgate32())) });
    await speakCommand("Rokiye aur bhejiye");
    expect(screen.queryByRole("button", { name: /Haan/ })).toBeNull();
    expect(document.querySelector(".number-pad")).toBeNull();
    await doneNow();
    expect(title()).toBe("Ho gaya!");
    expect(p.onFocus).toHaveBeenLastCalledWith({ groupId: "g2", rowId: "r2", field: "quantity" });
    expect(p.decide).not.toHaveBeenCalled();
    // Undo is one tap away once the conversation ends, through the same server path.
    await endConversation("Baat khatam kijiye");
    fireEvent.click(await screen.findByRole("button", { name: "Undo kijiye" }));
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("undo", undefined));
  });

  it("a saved change closes its subject: the next command carries nothing from it (D-103)", async () => {
    const interpret = vi.fn(async (): Promise<Outcome> => applied(colgate32()));
    setup({ interpret, doneMs: 0 });
    await speakCommand();
    await doneNow();
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    await speakCommand();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect((interpret.mock.calls[1] as unknown[])[2]).toEqual({ carry: undefined });
  });

  it("a question keeps its subject until it is answered", async () => {
    const carried = { action: "update" as const, product: "Colgate 100g", field: "quantity" as const };
    const interpret = vi.fn(async (): Promise<Outcome> => ({ status: "ask", missing: "value", message: "How many?", carry: carried, transcript: "x" }));
    setup({ interpret });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    await speakCommand();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect((interpret.mock.calls[1] as unknown[])[2]).toMatchObject({ carry: carried });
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
    expect((screen.getByRole("button", { name: /, Boliye$/ }) as HTMLButtonElement).disabled).toBe(false); // or say it again
    fireEvent.click(screen.getByRole("button", { name: "13" }));
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("13", { carry, chosenValue: "13" }));
  });

  it("a missing part is one specific question, answered by voice with the context", async () => {
    const carry = { action: "update" as const, retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" as const };
    const interpret = vi
      .fn<(id: string | string[], r?: string, extra?: { carry?: object }) => Promise<Outcome>>()
      .mockResolvedValueOnce({ status: "ask", missing: "value", message: "What should the quantity of Colgate 100g be? Say the number.", carry, transcript: "x" })
      .mockResolvedValueOnce(applied(colgate32()));
    setup({ initialLang: undefined, interpret });
    await speakCommand("Rokiye aur bhejiye");
    await screen.findByText("Colgate 100g ki quantity kitni karni hai? Bas number boliye.");
    await speakCommand("Rokiye aur bhejiye");
    await waitFor(() => expect(screen.getAllByText(/^Ho gaya!/).length).toBeGreaterThan(0));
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

describe("language of the conversation (D-082)", () => {
  const reply = (language: ReplyLanguage, text: string, working?: string) => ({ text, language, speech: { language: "pa-IN", voice: "Mehuli" }, ...(working ? { working } : {}) });
  const appliedIn = (language: ReplyLanguage, text: string, working?: string): Outcome => ({ status: "applied", proposal: colgate30({ status: "applied", valueCheck: null } as Partial<Proposal>), view: {} as never, transcript: "x", reply: reply(language, text, working) });
  const listenButton = () => screen.getByRole("button", { name: /, (Speak|Boliye)$/ });
  const speakHinglish = () => speakCommand("Rokiye aur bhejiye");
  const speakPlayer = () => {
    vi.stubGlobal("Audio", class { onended: (() => void) | null = null; onerror: (() => void) | null = null; play() { setTimeout(() => this.onended?.(), 0); return Promise.resolve(); } pause() {} });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:reply", revokeObjectURL: () => {} }));
  };
  const blob = () => new Blob([new Uint8Array([1])], { type: "audio/mpeg" });

  it("speaks the server's words when done, in their language", async () => {
    speakPlayer();
    const speak = vi.fn(async (_text: string, _language?: ReplyLanguage) => blob());
    setup({ initialLang: undefined, speak, interpret: vi.fn(async () => appliedIn("pa", "ਹੋ ਗਿਆ! Colgate 100g ਦੀ quantity 32 ਕਰ ਦਿੱਤੀ ਹੈ।", "ਠੀਕ ਹੈ — Colgate 100g ਦੀ quantity 32 ਕਰ ਰਹੇ ਹਾਂ…")) });
    await speakHinglish();
    await waitFor(() => expect(speak).toHaveBeenCalledWith("ਹੋ ਗਿਆ! Colgate 100g ਦੀ quantity 32 ਕਰ ਦਿੱਤੀ ਹੈ।", "pa"));
    expect(document.querySelector("section.vf")!.getAttribute("lang")).toBe("pa");
    expect(title()).toMatch(/ਹੋ ਗਿਆ|ਜਵਾਬ ਬੋਲ ਰਹੇ ਹਾਂ/); // the screen follows the language it can say
  });

  it("passes the last language to the next command and follows a switch", async () => {
    const interpret = vi.fn<(id: string | string[], r?: string, extra?: object) => Promise<Outcome>>()
      .mockResolvedValueOnce(appliedIn("en", "Done! I've updated the quantity."))
      .mockResolvedValueOnce(appliedIn("pa-en", "Ho gaya! Quantity 32 kar ditti hai."));
    setup({ initialLang: undefined, interpret, doneMs: 0 });
    await speakHinglish();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(1));
    expect(interpret.mock.calls[0][2]).toEqual({ carry: undefined });
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    await speakCommand();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect(interpret.mock.calls[1][2]).toMatchObject({ lastLanguage: "en" });
    expect(interpret.mock.calls[1][2]).not.toHaveProperty("replyLanguage");
    expect(interpret.mock.calls[0][2]).not.toHaveProperty("replyLanguage");
  });

  it("clarification, a question and a refusal show the server's words in the language of the command", async () => {
    const clarification = { status: "clarification_required", clarificationId: "c1", slot: "retailer", query: "Raju", reason: "ambiguous", message: "More than one retailer matches.", candidates: [{ id: "g1", label: "Raju General Store" }], reply: reply("pa", '"Raju" ਨਾਲ ਇੱਕ ਤੋਂ ਵੱਧ retailer ਮਿਲਦੇ ਹਨ। ਤੁਹਾਡਾ ਮਤਲਬ ਕਿਹੜਾ ਸੀ?') } as unknown as Outcome;
    const refused: Outcome = { status: "unsupported", reason: "Invoices, payments and credit are not handled here. Nothing was changed.", transcript: "x", reply: reply("pa-en", "Invoice, payment te posting ithe nahi hunde. Kuch vi change nahi hoya.") };
    const interpret = vi.fn<() => Promise<Outcome>>().mockResolvedValueOnce(clarification).mockResolvedValueOnce(refused);
    const p = setup({ initialLang: undefined, interpret, resolveClarification: vi.fn(async () => refused) });
    await speakHinglish();
    await screen.findByText('"Raju" ਨਾਲ ਇੱਕ ਤੋਂ ਵੱਧ retailer ਮਿਲਦੇ ਹਨ। ਤੁਹਾਡਾ ਮਤਲਬ ਕਿਹੜਾ ਸੀ?');
    fireEvent.click(screen.getByRole("button", { name: "Raju General Store" }));
    await screen.findByText("Invoice, payment te posting ithe nahi hunde. Kuch vi change nahi hoya.");
    expect(p.resolveClarification).toHaveBeenCalledWith("c1", "g1", { lastLanguage: "pa" });
  });

  it("a confirmation is one question in the language of the command, and the decision answers in it", async () => {
    const asked: Outcome = { status: "proposal_created", proposal: colgate30({ valueCheck: null } as Partial<Proposal>), reply: reply("hi", "क्या Colgate 100g की quantity 30 कर दें? आपके confirm करने पर ही बदलाव होगा।") };
    const decide = vi.fn(async (proposal: Proposal) => ({ ...proposal, reply: reply("hi", "हो गया! Colgate 100g की quantity 30 कर दी है।") }));
    setup({ initialLang: undefined, interpret: vi.fn(async () => asked), decide });
    await speakHinglish();
    expect(await screen.findAllByText("क्या Colgate 100g की quantity 30 कर दें? आपके confirm करने पर ही बदलाव होगा।")).toHaveLength(1);
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await doneNow();
    expect(decide.mock.calls[0]).toEqual([expect.anything(), true, undefined, { lastLanguage: "hi" }]);
  });

  it("a tapped Undo stays in the conversation's language: the word on the button is not a language", async () => {
    const p = setup({ initialLang: undefined, doneMs: 0, interpret: vi.fn(async () => appliedIn("pa", "ਹੋ ਗਿਆ!")) });
    await speakHinglish();
    await endConversation("ਗੱਲ ਖਤਮ ਕਰੋ");
    fireEvent.click(await screen.findByRole("button", { name: "ਵਾਪਸ ਕਰੋ" }));
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("undo", { lastLanguage: "pa" }));
  });

  it("says so when the reply was not spoken in its language's voice, and when it could not be spoken", async () => {
    speakPlayer();
    setup({ initialLang: undefined, speak: vi.fn(async () => ({ audio: blob(), fallback: true })), interpret: vi.fn(async () => appliedIn("pa", "ਹੋ ਗਿਆ!")) });
    await speakHinglish();
    await screen.findByText("ਇਹ ਜਵਾਬ ਆਮ ਆਵਾਜ਼ ਵਿੱਚ ਪੜ੍ਹਿਆ ਗਿਆ, ਇਸ ਲਈ ਪੰਜਾਬੀ ਵਰਗਾ ਨਾ ਲੱਗੇ।");
    cleanup();
    setup({ initialLang: undefined, speak: vi.fn(async () => null), interpret: vi.fn(async () => appliedIn("en", "Done!")) });
    await speakHinglish();
    expect((await screen.findAllByText("Done!")).length).toBeGreaterThan(0); // nothing was heard, so the reply stays readable
    await screen.findByText("This reply could not be read aloud. It is shown here as text.");
  });

  it("an error right after a Punjabi sentence is said in Punjabi, before the server has worded any reply", async () => {
    const transcribe = vi.fn(async (): Promise<Transcription & { heardLanguage?: { language: ReplyLanguage; confidence: "high" | "medium" | "low" } }> => ({ id: "t1", transcript: "Colgate di quantity 32 kar deo", heardLanguage: { language: "pa", confidence: "high" } }) as never);
    setup({ initialLang: undefined, transcribe, interpret: vi.fn(async () => { throw new ApiError("INTERNAL", "Something failed on the server."); }) });
    await speakHinglish();
    await screen.findByText("Change save ਨਹੀਂ ਹੋ ਸਕਿਆ। ਇੱਕ ਵਾਰ ਫਿਰ try ਕਰੀਏ?");
  });

  it("a processing error is said in the conversation's language, with the server's words kept under it", async () => {
    const interpret = vi.fn<() => Promise<Outcome>>().mockResolvedValueOnce(appliedIn("pa", "ਹੋ ਗਿਆ! Colgate 100g.")).mockRejectedValueOnce(new ApiError("SPEECH_FAILED", "The speech service is unavailable."));
    setup({ initialLang: undefined, interpret, doneMs: 0 });
    await speakHinglish();
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    fireEvent.click(listenButton());
    fireEvent.click(await screen.findByRole("button", { name: /, ਰੋਕੋ ਅਤੇ ਭੇਜੋ$/ }));
    await screen.findByText("Change save ਨਹੀਂ ਹੋ ਸਕਿਆ। ਇੱਕ ਵਾਰ ਫਿਰ try ਕਰੀਏ?");
    expect(document.querySelector(".vf-detail")!.textContent).toContain("The speech service is unavailable.");
  });
});

describe("the tables follow the real state (D-090)", () => {
  // D-160: ":table" marks a working stage that animates the table (only once the command is known to be a table command).
  const stages = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(([x]) => (x as VoiceScene).stage + (x.task ? `:${x.task}` : "") + ((x.stage === "hearing" || x.stage === "understanding") && x.table ? ":table" : ""));

  it("a clear command: nothing task-specific until the server answers, and done only then", async () => {
    let answer!: (o: Outcome) => void;
    const onScene = vi.fn();
    setup({ onScene, initialLang: "english", interpret: vi.fn(() => new Promise<Outcome>((r) => (answer = r))) });
    await speakCommand();
    await waitFor(() => expect(title()).toBe("Working out what you asked…"));
    // D-160: the table rests while the words are transcribed; once they are known to be a change, its animation starts.
    await waitFor(() => expect(stages(onScene)).toEqual(["idle", "listening", "hearing", "hearing:table"])); // the tables follow one tick later
    await act(async () => answer({ status: "applied", proposal: { ...colgate30(), status: "applied" } as Proposal, view: {} as never, transcript: "x" }));
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("done:update"));
    expect(stages(onScene)).not.toContain("applying:update");
  });

  it("a confirmation stays waiting until the server has saved it", async () => {
    let saved!: () => void;
    const onScene = vi.fn();
    const remove = colgate30({ action: { action: "remove_order_line", retailer: "raju general store", product: "colgate" }, preview: { ...colgate30().preview, confirmLabel: "Remove line" }, valueCheck: undefined });
    setup({ onScene, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: remove })), decide: vi.fn(() => new Promise<void>((r) => (saved = r))) });
    await speakCommand();
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("confirm:remove"));
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("applying:remove"));
    expect(stages(onScene)).not.toContain("done:remove");
    await act(async () => saved());
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("done:remove"));
  });

  it("a failed save stops the animation; a retry can start it again", async () => {
    const onScene = vi.fn();
    const proposal = colgate30({ valueCheck: undefined });
    setup({ onScene, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal })), decide: vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))) });
    await speakCommand();
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("confirm:update"));
    expect((onScene.mock.lastCall![0] as VoiceScene).cells).toHaveLength(1);
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("idle"));
    expect(stages(onScene)).not.toContain("done:update");
    expect(document.querySelector(".vf-confirm .btn.primary")).toBeTruthy();
  });

  it("declining is never shown as the change running", async () => {
    const onScene = vi.fn();
    const proposal = colgate30({ valueCheck: undefined });
    setup({ onScene, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal })), decide: vi.fn(async () => undefined) });
    await speakCommand();
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("confirm:update"));
    fireEvent.click(document.querySelector(".vf-confirm .btn:not(.primary)")!);
    await waitFor(() => expect(document.querySelector(".vf-pill-text")!.textContent).toBe("Nothing was changed"));
    expect(stages(onScene)).not.toContain("applying:update");
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("idle"));
  });

  it("a failure stops the agent at once and offers recovery; nothing is claimed", async () => {
    const onScene = vi.fn();
    const p = setup({ onScene, interpret: vi.fn(async () => Promise.reject(Object.assign(new Error("Could not reach the server."), { code: "NETWORK" }))) });
    await speakCommand();
    await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("idle"));
    expect(stages(onScene).some((s) => s.startsWith("done"))).toBe(false);
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("an ambiguous command shows a question, with no task on the tables", async () => {
    const onScene = vi.fn();
    setup({ onScene, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "clarification_required", slot: "product", query: "soap", reason: "ambiguous", candidates: [{ id: "r3", label: "Dettol" }, { id: "r9", label: "Lux" }], message: "x", transcript: "x", clarificationId: "c1" } as Outcome)) });
    await speakCommand();
    await screen.findByRole("group", { name: "Choose one" });
    await waitFor(() => expect(stages(onScene).at(-1)).toBe("idle"));
  });

  it("repeated clicks start one recording and send one command", async () => {
    const p = setup();
    const pill = screen.getByRole("button", { name: "Listening, Speak" });
    fireEvent.click(pill);
    fireEvent.click(pill);
    fireEvent.click(pill);
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: /, Stop and send$/ }));
    await waitFor(() => expect(p.transcribe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
  });
});

describe("the words on the button follow the real state (D-091)", () => {
  const label = () => document.querySelector(".vf-pill-text, .vf-status")!.textContent;
  const held = <T,>() => {
    let release!: (v: T) => void;
    return { promise: new Promise<T>((r) => (release = r)), release: (v: T) => release(v) };
  };

  it("idle, recording, sending, understanding, then done only when the server has answered", async () => {
    const hearing = held<Transcription>();
    const thinking = held<Outcome>();
    setup({ transcribe: vi.fn(() => hearing.promise), interpret: vi.fn(() => thinking.promise) });
    expect(label()).toBe("Listening");
    fireEvent.click(screen.getByRole("button", { name: "Listening, Speak" }));
    await waitFor(() => expect(label()).toBe("Listening..."));
    fireEvent.click(screen.getByRole("button", { name: /, Stop and send$/ }));
    await waitFor(() => expect(label()).toBe("Processing your voice..."));
    await act(async () => hearing.release({ id: "t1", transcript: "x" } as Transcription));
    await waitFor(() => expect(label()).toBe("Understanding..."));
    await act(async () => thinking.release({ status: "applied", proposal: { ...colgate30(), status: "applied" } as Proposal, view: {} as never, transcript: "x" }));
    await waitFor(() => expect(label()).toBe("Done"));
  });

  const confirmed = async (action: object, working: string, finished: string) => {
    const saving = held<void>();
    const proposal = colgate30({ action, valueCheck: undefined } as never);
    setup({ interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal })), decide: vi.fn(() => saving.promise) });
    await speakCommand();
    await waitFor(() => expect(label()).toBe("Waiting for your confirmation"));
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(label()).toBe(working));
    expect(label()).not.toMatch(/Done|undone/);
    await act(async () => saving.release());
    await waitFor(() => expect(label()).toBe(finished));
  };

  it("removing", () => confirmed({ action: "remove_order_line", product: "colgate" }, "Removing...", "Done"));
  it("moving", () => confirmed({ action: "move_order_line", product: "colgate", to_retailer: "x" }, "Moving...", "Done"));
  it("updating", () => confirmed({ action: "update_order_line", product: "colgate", field: "quantity", new_value: "30" }, "Updating...", "Done"));
  it("an undo", () => confirmed({ action: "revert_change", audit_event_id: "a" }, "Undoing...", "Change undone"));

  it("a failed save says so, and never says done", async () => {
    const proposal = colgate30({ action: { action: "remove_order_line", product: "colgate" }, valueCheck: undefined } as never);
    setup({ interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal })), decide: vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))) });
    await speakCommand();
    await waitFor(() => expect(label()).toBe("Waiting for your confirmation"));
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(label()).toBe("Couldn't complete that action"));
  });

  it("a failed request says so", async () => {
    setup({ interpret: vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))) });
    await speakCommand();
    await waitFor(() => expect(label()).toBe("Couldn't complete that action"));
  });

  it("an ambiguous command asks for more", async () => {
    setup({ interpret: vi.fn(async (): Promise<Outcome> => ({ status: "clarification_required", slot: "product", query: "soap", reason: "ambiguous", candidates: [{ id: "r3", label: "Dettol" }, { id: "r9", label: "Lux" }], message: "x", transcript: "x", clarificationId: "c1" } as Outcome)) });
    await speakCommand();
    await waitFor(() => expect(label()).toBe("I need a little more information"));
  });

  it("the button is at the centre only while waiting for speech", async () => {
    setup();
    expect(document.querySelector(".vf-dock.centred")).toBeTruthy();
    await speakCommand();
    await waitFor(() => expect(label()).toBe("Waiting for your confirmation"));
    expect(document.querySelector(".vf-dock.centred")).toBeNull();
  });

  it("recording interrupted: nothing is claimed and no second microphone opens", async () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Listening, Speak" }));
    await waitFor(() => expect(label()).toBe("Listening..."));
    await endConversation();
    await waitFor(() => expect(label()).toBe("Listening"));
    expect(p.startRecording).toHaveBeenCalledTimes(1);
    expect(p.transcribe).not.toHaveBeenCalled();
  });
});

describe("the microphone permission (D-092, D-094)", () => {
  const label = () => document.querySelector(".vf-pill-text, .vf-status")!.textContent;
  /** A browser whose answer the test controls: what it returns is all the screen may believe. */
  const browser = (start: KnownMicPermission, request: () => Promise<void> = async () => {}) => {
    let state = start;
    let changed = () => {};
    const access: MicrophoneAccess = {
      current: async () => state,
      subscribe: (fn) => ((changed = fn), () => {}),
      request: vi.fn(async () => {
        await request();
        state = "granted";
      }),
    };
    return { access, set: (s: KnownMicPermission) => act(async () => ((state = s), changed())), deny: () => (state = "denied") };
  };
  const named = (name: string) => Object.assign(new Error(name), { name });
  const pill = () => document.querySelector(".vf-pill") as HTMLButtonElement;

  it("not asked yet: Allow microphone, never Listening, and the browser is not asked until a click", async () => {
    const b = browser("prompt");
    setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    expect(b.access.request).not.toHaveBeenCalled();
  });

  it("nothing is shown as Listening while the browser is still answering", async () => {
    const access: MicrophoneAccess = { ...allowed, known: undefined, current: () => new Promise(() => {}) };
    setup({ microphone: access });
    await act(async () => {});
    expect(label()).toBe("");
    expect(pill().disabled).toBe(true);
    expect(pill().getAttribute("aria-label")).toBe("Checking the microphone");
  });

  it("the first click: the browser asks, and on a yes recording starts with no second click", async () => {
    const b = browser("prompt");
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await waitFor(() => expect(label()).toBe("Listening..."));
    expect(b.access.request).toHaveBeenCalledTimes(1);
    expect(p.startRecording).toHaveBeenCalledTimes(1);
    expect(pill().classList.contains("recording")).toBe(true);
    expect(p.transcribe).not.toHaveBeenCalled();
  });

  it("never says Listening... before the stream is really open", async () => {
    const b = browser("prompt");
    let opened!: (r: { stop: () => Promise<Uint8Array>; cancel: () => void }) => void;
    setup({ microphone: b.access, startRecording: vi.fn(() => new Promise((r) => (opened = r))) as never });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await waitFor(() => expect(opened).toBeTruthy());
    expect(label()).toBe("Allow microphone");
    expect(pill().disabled).toBe(true);
    await act(async () => opened({ stop: async () => wav, cancel: () => {} }));
    await waitFor(() => expect(label()).toBe("Listening..."));
  });

  it("repeated clicks show one prompt and open one recording", async () => {
    let answer!: () => void;
    const b = browser("prompt", () => new Promise<void>((r) => (answer = r)));
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    const button = pill();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => answer());
    await waitFor(() => expect(label()).toBe("Listening..."));
    expect(b.access.request).toHaveBeenCalledTimes(1);
    expect(p.startRecording).toHaveBeenCalledTimes(1);
  });

  it("repeated clicks while already allowed open one recording", async () => {
    const p = setup();
    await waitFor(() => expect(label()).toBe("Listening"));
    const button = pill();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(label()).toBe("Listening..."));
    expect(p.startRecording).toHaveBeenCalledTimes(1);
  });

  it("allowed, but the microphone then fails to start: an error, never Listening...", async () => {
    const b = browser("prompt");
    setup({ microphone: b.access, startRecording: vi.fn(async () => Promise.reject(named("NotReadableError"))) as never });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await waitFor(() => expect(label()).toBe("Couldn't complete that action"));
    expect(document.querySelector(".vf-pill.recording")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("leaving the page while the prompt is open starts nothing", async () => {
    let answer!: () => void;
    const b = browser("prompt", () => new Promise<void>((r) => (answer = r)));
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    cleanup();
    await act(async () => answer());
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  it("already allowed: Listening at once, with no prompt", async () => {
    const b = browser("granted");
    setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Listening"));
    expect(b.access.request).not.toHaveBeenCalled();
  });

  it("refused at the prompt: says permission is required, and stays on Allow microphone", async () => {
    const b = browser("prompt", async () => {
      b.deny();
      throw named("NotAllowedError");
    });
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("Microphone access is blocked. Allow microphone access in your browser settings and try again.");
    expect(label()).toBe("Allow microphone");
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  // D-106: a blocked site is still asked from the click (the browser refuses at once, with no prompt), so a site allowed
  // in settings since then records even where the browser never reported the change.
  it("already blocked: the browser is asked from the click, refuses, and the message says how to allow it, with Try again", async () => {
    const b = browser("denied", async () => {
      throw named("NotAllowedError");
    });
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("Microphone access is blocked. Allow microphone access in your browser settings and try again.");
    expect(screen.getByText("Microphone permission required")).toBeTruthy();
    expect([...document.querySelectorAll(".vf-steps li")].map((li) => li.textContent)).toEqual([
      "Click the site settings icon beside Chrome's address bar.",
      "Open Site settings.",
      "Find Microphone.",
      "Select Allow.",
      "Return to this page and click Try again.",
    ]);
    expect(screen.getByText(/^Safari: Safari > Settings for This Website > Microphone > Allow\.$/)).toBeTruthy();
    expect(b.access.request).toHaveBeenCalledTimes(1);
    expect(p.startRecording).not.toHaveBeenCalled();
    expect(pill().disabled).toBe(false); // the button stays available
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(b.access.request).toHaveBeenCalledTimes(2));
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  // D-107: one error name, three situations; each is told by the browser's own answer, with its own steps.
  it("the prompt closed without an answer (the site is still 'Ask'): says so, and tells how to reset an automatic block", async () => {
    const b = browser("prompt", async () => {
      throw Object.assign(new Error("Permission dismissed"), { name: "NotAllowedError" });
    });
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("The microphone request was closed without an answer. Click Try again and choose Allow in the browser's popup.");
    expect(screen.getByText(/If no popup appears, .*Reset permission/)).toBeTruthy();
    expect(screen.queryByText(/is blocked/)).toBeNull();
    expect(p.startRecording).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("refused by the computer (Chrome: 'Permission denied by system'): the system's settings, not the site's", async () => {
    const b = browser("prompt", async () => {
      throw Object.assign(new Error("Permission denied by system"), { name: "NotAllowedError" });
    });
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("Your computer has turned off the microphone for the browser, so this website cannot use it.");
    expect(screen.getByText(/^Mac: System Settings > Privacy & Security > Microphone/)).toBeTruthy();
    expect(screen.getByText(/^Windows: Settings > Privacy & security > Microphone/)).toBeTruthy();
    expect(screen.queryByText(/Site settings/)).toBeNull();
    expect(p.startRecording).not.toHaveBeenCalled();
  });

  it("blocked, then allowed in settings without the browser saying so: Try again records", async () => {
    let allowed = false;
    const b = browser("denied", async () => {
      if (!allowed) throw named("NotAllowedError");
    });
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("Microphone access is blocked. Allow microphone access in your browser settings and try again.");
    allowed = true; // changed in the browser's settings; no change event
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
  });

  it("allowed later in the browser's settings: the message clears and the button says Listening", async () => {
    const b = browser("denied", async () => {
      throw named("NotAllowedError");
    });
    setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText("Microphone access is blocked. Allow microphone access in your browser settings and try again.");
    await b.set("granted");
    await waitFor(() => expect(label()).toBe("Listening"));
    expect(screen.queryByText("Microphone access is blocked. Allow microphone access in your browser settings and try again.")).toBeNull();
    expect(document.querySelector(".vf-card")).toBeNull();
  });

  it("no microphone: says so", async () => {
    const b = browser("prompt", async () => {
      throw named("NotFoundError");
    });
    setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await screen.findByText(/No microphone was found/);
    expect(label()).toBe("Microphone unavailable");
  });

  it("taken away later: back to Allow microphone, and a click asks before recording", async () => {
    const b = browser("granted");
    const p = setup({ microphone: b.access });
    await waitFor(() => expect(label()).toBe("Listening"));
    await b.set("prompt");
    await waitFor(() => expect(label()).toBe("Allow microphone"));
    fireEvent.click(pill());
    await waitFor(() => expect(b.access.request).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
  });

  it("taken away while a task runs: the task's own words stay, because that state is still true", async () => {
    const b = browser("granted");
    let answer!: (o: Outcome) => void;
    setup({ microphone: b.access, interpret: vi.fn(() => new Promise<Outcome>((r) => (answer = r))) });
    await waitFor(() => expect(label()).toBe("Listening"));
    await speakCommand();
    await waitFor(() => expect(label()).toBe("Understanding..."));
    await b.set("prompt");
    expect(label()).toBe("Understanding...");
    await act(async () => answer({ status: "unsupported", reason: "x", transcript: "x" }));
  });
});

describe("the agent is the focus once a command is sent (D-094)", () => {
  const applied = (proposal: Proposal): Outcome => ({ status: "applied", proposal: { ...proposal, status: "applied" } as Proposal, view: {} as never, transcript: "x" });
  const away = () => document.querySelector(".vf-pill") === null && document.querySelector(".vf-status") !== null;
  const status = () => document.querySelector(".vf-status")?.textContent;
  const cardHidden = () => (document.querySelector(".vf-card") as HTMLElement | null)?.hidden;
  const fixed = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(([words]) => words as string);
  const line = (text: string, spoken: string, language: "en" | "hinglish" = "hinglish") => ({ text, spoken, language, speech: { language: "hi-en", voice: "Nalini" } });
  const askedOutcome = (): Outcome => ({ status: "proposal_created", proposal: colgate30({ valueCheck: null } as Partial<Proposal>), reply: line("Kya Colgate 100g ki quantity 30 kar dein?", "Taiyaar hai, bhaiya. Confirm kar dijiye.") });
  const savedProposal = (proposal: Proposal) => ({ ...proposal, reply: line("Ho gaya! Colgate 100g ki quantity 30 kar di hai.", "Ho gaya, bhaiya.") });

  it("the button goes as soon as the command is sent, and the card steps aside", async () => {
    let answer!: (o: Outcome) => void;
    setup({ interpret: vi.fn(() => new Promise<Outcome>((r) => (answer = r))) });
    expect(document.querySelector(".vf-pill")).toBeTruthy();
    await speakCommand();
    await waitFor(() => expect(status()).toBe("Understanding..."));
    expect(away()).toBe(true);
    expect(cardHidden()).not.toBe(false);
    await act(async () => answer({ status: "unsupported", reason: "x", transcript: "x" }));
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
  });

  it("while recording the button stays, with the way to end, and no card", async () => {
    setup();
    fireEvent.click(document.querySelector(".vf-pill")!);
    await waitFor(() => expect(document.querySelector(".vf-pill.recording")).toBeTruthy());
    expect(screen.getByRole("button", { name: "End conversation" })).toBeTruthy();
    expect(document.querySelector(".vf-card")).toBeNull();
    expect(document.querySelector(".vf-status")).toBeNull();
  });

  it("a confirmation says it is ready, never that it is done, and stays until confirmed", async () => {
    const speak = vi.fn(async () => null);
    let save!: (p: Proposal & { reply: ReturnType<typeof line> }) => void;
    const onScene = vi.fn();
    setup({ speak, onScene, interpret: vi.fn(async () => askedOutcome()), decide: vi.fn(() => new Promise<Proposal & { reply: ReturnType<typeof line> }>((r) => (save = r))) as never });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-confirm")).toBeTruthy());
    await waitFor(() => expect(speak).toHaveBeenCalled());
    expect(fixed(speak)).toEqual(["Taiyaar hai, bhaiya. Confirm kar dijiye."]);
    expect(fixed(speak).join(" ")).not.toMatch(/ho gaya|done/i);
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(status()).toBe("Updating..."));
    expect(fixed(speak)).toHaveLength(1);
    await act(async () => save(savedProposal(colgate30({ valueCheck: null } as Partial<Proposal>))));
    await waitFor(() => expect(fixed(speak)).toEqual(["Taiyaar hai, bhaiya. Confirm kar dijiye.", "Ho gaya, bhaiya."]));
    expect((onScene.mock.lastCall![0] as VoiceScene).stage).toBe("done");
  });

  it("a saved change is said in a few words", async () => {
    const speak = vi.fn(async () => null);
    setup({ speak, interpret: vi.fn(async () => ({ ...applied(colgate30({ valueCheck: null } as Partial<Proposal>)), reply: line("Ho gaya! Colgate 100g ki quantity 30 kar di hai.", "Ho gaya, bhaiya.") })) });
    await speakCommand();
    await waitFor(() => expect(fixed(speak)).toEqual(["Ho gaya, bhaiya."]));
    expect(document.querySelector(".vf-pill")).toBeNull();
  });

  it("a failed save never speaks the completion, and can be tried again", async () => {
    const speak = vi.fn(async () => null);
    setup({ speak, interpret: vi.fn(async () => askedOutcome()), decide: vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-confirm")).toBeTruthy());
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Couldn't complete that action"));
    await waitFor(() => expect(fixed(speak).length).toBeGreaterThan(1));
    expect(fixed(speak).join(" ")).not.toMatch(/ho gaya/i);
    expect(document.querySelector(".agent-done")).toBeNull();
    expect((document.querySelector(".vf-card") as HTMLElement).hidden).toBe(false);
    expect(document.querySelector(".vf-confirm .btn.primary")).toBeTruthy();
  });

  it("declining and an ambiguous command neither say nor show success", async () => {
    const speak = vi.fn(async () => null);
    const decide = vi.fn(async () => undefined);
    setup({ speak, decide, interpret: vi.fn(async () => askedOutcome()) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-confirm")).toBeTruthy());
    fireEvent.click(document.querySelector(".vf-confirm .btn:not(.primary)")!);
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Nothing was changed"));
    expect(fixed(speak).join(" ")).not.toMatch(/ho gaya/i);
    cleanup();

    const speak2 = vi.fn(async () => null);
    const p = setup({ speak: speak2, interpret: vi.fn(async () => ({ status: "clarification_required", clarificationId: "c1", slot: "retailer", query: "Raju", reason: "ambiguous", message: "Which one?", candidates: [{ id: "g1", label: "Raju General Store" }] }) as Outcome) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("I need a little more information"));
    await waitFor(() => expect(speak2).toHaveBeenCalled());
    expect(fixed(speak2).join(" ")).not.toMatch(/ho gaya|done/i);
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("returns to ready once the reply has been said, and the button comes back", async () => {
    let finish!: () => void;
    const onScene = vi.fn();
    const speak = vi.fn(() => new Promise<null>((r) => (finish = () => r(null))));
    setup({ doneMs: 0, onScene, speak, interpret: vi.fn(async () => applied(colgate30({ valueCheck: null } as Partial<Proposal>))) });
    await speakCommand();
    await waitFor(() => expect(speak).toHaveBeenCalled());
    await waitFor(() => expect(status()).toBe("Done"));
    expect(document.querySelector(".vf-pill")).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Listening"));
    await waitFor(() => expect((onScene.mock.lastCall![0] as VoiceScene).stage).toBe("idle"));
  });
});

describe("one click, then a conversation (D-101)", () => {
  const line = (spoken: string, language = "hinglish") => ({ text: spoken, spoken, language, speech: { language: "hi-en", voice: "Nalini" } });
  const SAID = "Ho gaya, bhaiya. Colgate 100g ki quantity update kar di hai. Aur kuch change karna hai?";
  const saved = (spoken = SAID, language = "hinglish"): Outcome => ({ status: "applied", proposal: { ...colgate30({ valueCheck: null } as Partial<Proposal>), status: "applied" } as Proposal, view: {} as never, transcript: "x", reply: line(spoken, language) } as Outcome);
  /** Speech that lasts until the test ends it. */
  const held = () => {
    const ends: (() => void)[] = [];
    return { speak: vi.fn(() => new Promise<null>((r) => ends.push(() => r(null)))), finish: async () => act(async () => ends.shift()!()) };
  };
  const pill = () => document.querySelector<HTMLButtonElement>(".vf-pill");
  const recordings = (p: ReturnType<typeof setup>, n: number) => waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(n));
  /** The person finishes speaking in a recording that opened by itself. */
  const finishTurn = async (p: ReturnType<typeof setup>) => act(async () => p.mic.autoStop!());
  const start = (o: Partial<Parameters<typeof ConversationPanel>[0]>) => setup({ initialLang: undefined, nextTurnMs: 0, doneMs: 0, speak: vi.fn(async () => null), ...o });
  const first = () => speakCommand("Rokiye aur bhejiye");
  const stays = async (p: ReturnType<typeof setup>, n: number) => {
    await new Promise((r) => setTimeout(r, 40));
    expect(p.startRecording).toHaveBeenCalledTimes(n);
  };

  it("after the first click every turn opens by itself: three commands, each saved once", async () => {
    const interpret = vi.fn(async () => saved());
    const p = start({ interpret });
    await first();
    await recordings(p, 2);
    await finishTurn(p);
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    await recordings(p, 3);
    await finishTurn(p);
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(3));
    await recordings(p, 4);
    expect(interpret).toHaveBeenCalledTimes(3);
    expect(new Set(interpret.mock.calls.map((c) => (c as unknown[])[1])).size).toBe(3); // each its own request
  });

  it("never records while the reply is being said: the next turn waits for its last word", async () => {
    const { speak, finish } = held();
    const p = start({ speak, interpret: vi.fn(async () => saved()) });
    await first();
    await waitFor(() => expect(speak).toHaveBeenCalledWith(SAID, "hinglish"));
    await stays(p, 1);
    expect(pill()).toBeNull();
    expect(document.querySelector(".vf-card")).toBeNull(); // no card through a turn going to plan (D-102)
    await finish();
    await recordings(p, 2);
  });

  it("stays out of a change waiting for its confirmation, and goes on once it is decided", async () => {
    const decide = vi.fn(async () => undefined as Proposal | void);
    const p = start({ decide, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: colgate30({ valueCheck: null } as Partial<Proposal>) })) });
    await first();
    await screen.findByRole("button", { name: /Haan/ });
    await stays(p, 1);
    fireEvent.click(screen.getByRole("button", { name: /Haan/ }));
    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    await recordings(p, 2);
  });

  it.each(["Stop listening.", "Bas", "Bas.", "Nahi", "बस", "band kar do"])("'%s' ends it: nothing is interpreted and the microphone stays off", async (words) => {
    const interpret = vi.fn(async () => saved());
    const transcribe = vi.fn<() => Promise<Transcription>>().mockResolvedValueOnce({ id: "t1", transcript: "Colgate 12 kar do" } as Transcription).mockResolvedValueOnce({ id: "t2", transcript: words } as Transcription);
    const p = start({ interpret, transcribe: transcribe as never });
    await first();
    await recordings(p, 2);
    await finishTurn(p);
    await screen.findByText("Theek hai, bhaiya. Baat yahin khatam karte hain.");
    expect(interpret).toHaveBeenCalledTimes(1);
    await stays(p, 2);
    expect(document.querySelector(".vf-session")).toBeNull();
    expect(screen.getByText("Phir se shuru karne ke liye Listening dabaiye.")).toBeTruthy();
    expect(pill()!.classList.contains("recording")).toBe(false);
  });

  it("D-157: a voice upload stops the conversation's listening: nothing records (or is billed) while the file is found and confirmed", async () => {
    const action = { id: "ua-7", intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish", orgId: "o", userId: "u", conversationId: "c", requestId: "t1", criteria: { mode: "upload", date: null, discover: true }, uploadable: true, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), token: "tok" };
    const interpret = vi.fn(async () => ({ status: "upload_requested", action, reply: { text: "Main aaj ke retailer invoices search kar raha hoon.", lang: "hinglish" }, retailerHints: [], transcript: "x" }));
    const onOpenHref = vi.fn();
    const p = start({ interpret: interpret as never, onOpenHref, voiceUpload: { upload: vi.fn(), acknowledge: vi.fn(async () => ({})), navigate: vi.fn(), say: vi.fn() } });
    await first();
    await waitFor(() => expect(onOpenHref).toHaveBeenCalledWith("/?upload=1&voice=ua-7"));
    await stays(p, 1);
    expect(document.querySelector(".vf-session")).toBeNull();
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("End stops the recording without sending it, and nothing restarts; Listening starts again", async () => {
    const interpret = vi.fn(async () => saved());
    const p = start({ interpret });
    await first();
    await recordings(p, 2);
    fireEvent.click(screen.getByRole("button", { name: "Baat khatam kijiye" }));
    expect(p.mic.cancel).toHaveBeenCalled();
    await stays(p, 2);
    expect(interpret).toHaveBeenCalledTimes(1);
    fireEvent.click(pill()!);
    await recordings(p, 3);
    expect(document.querySelector(".vf-session")).toBeTruthy();
  });

  it("End stops a reply being said, and nothing records after it", async () => {
    const { speak } = held();
    const p = start({ speak, interpret: vi.fn(async () => saved()) });
    await first();
    await waitFor(() => expect(speak).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Baat khatam kijiye" }));
    await stays(p, 1);
  });

  it("End is there through every state of a turn", async () => {
    let answer!: (o: Outcome) => void;
    const p = start({ interpret: vi.fn(() => new Promise<Outcome>((r) => (answer = r))) });
    await first();
    await waitFor(() => expect(document.querySelector(".vf-session-state")?.textContent).toMatch(/\S/));
    expect(screen.getByRole("button", { name: "Baat khatam kijiye" })).toBeTruthy();
    await act(async () => answer(saved()));
    await recordings(p, 2);
    expect(screen.getByRole("button", { name: "Baat khatam kijiye" })).toBeTruthy();
  });

  it("a recording that fails to open ends it and says how to resume", async () => {
    const interpret = vi.fn(async () => saved());
    const p = start({ interpret });
    await first();
    await recordings(p, 2);
    await finishTurn(p);
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    (p.startRecording as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "NotReadableError" }));
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    await screen.findByText("Phir se shuru karne ke liye Listening dabaiye.");
    await stays(p, 3);
  });

  it("a microphone lost mid-sentence ends it: nothing is sent", async () => {
    const interpret = vi.fn(async () => saved());
    const p = start({ interpret });
    await first();
    await recordings(p, 2);
    await act(async () => p.mic.interrupted!());
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    expect(interpret).toHaveBeenCalledTimes(1);
    await stays(p, 2);
  });

  it("a failed save says so, never success, and stops: no recording opens on a failure", async () => {
    const { speak, finish } = held();
    const p = start({ speak, interpret: vi.fn(async () => { throw new ApiError("INTERNAL", "Something failed on the server."); }) });
    await first();
    await screen.findByText("Change save nahi ho paya. Ek baar phir try karenge?");
    expect(speak.mock.calls.flat().join(" ")).not.toMatch(/ho gaya/i);
    await finish();
    await waitFor(() => expect(pill()).toBeTruthy());
    await stays(p, 1);
    await screen.findByText("Phir se shuru karne ke liye Listening dabaiye.");
  });

  it("a lost connection does not claim the change was not saved", async () => {
    start({ interpret: vi.fn(async () => { throw new ApiError("NETWORK", "No connection."); }) });
    await first();
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    expect(screen.queryByText("Change save nahi ho paya. Ek baar phir try karenge?")).toBeNull();
  });

  it("a reply that cannot be spoken does not stop the conversation", async () => {
    const p = start({ speak: vi.fn(async () => { throw new Error("TTS down"); }), interpret: vi.fn(async () => saved()) });
    await first();
    await recordings(p, 2);
  });

  it("a reply that never reports its end does not hold the conversation", async () => {
    vi.stubGlobal("Audio", class { onended = null; onerror = null; play() { return Promise.resolve(); } pause() {} });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:reply", revokeObjectURL: () => {} }));
    const p = start({ speak: vi.fn(async () => new Blob([new Uint8Array([1])], { type: "audio/mpeg" })), interpret: vi.fn(async () => saved("Ok")) });
    await first();
    await stays(p, 1);
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2), { timeout: 6000 });
  }, 8000);

  it("muted, the reply stays readable and the turn still opens", async () => {
    localStorage.setItem("assistant-muted", "1");
    const speak = vi.fn(async () => null);
    const p = start({ speak, doneMs: 60, nextTurnMs: 30, interpret: vi.fn(async () => saved()) });
    await first();
    await screen.findByText(SAID);
    expect(speak).not.toHaveBeenCalled();
    await recordings(p, 2);
    localStorage.removeItem("assistant-muted");
  });

  it("unclear words get a reply and it listens again; three in a row and it stops, so a noisy room cannot run on", async () => {
    const interpret = vi.fn(async (): Promise<Outcome> => ({ status: "unsupported", reason: "x", transcript: "x" } as Outcome));
    const p = start({ interpret });
    await first();
    await recordings(p, 2);
    await finishTurn(p);
    await recordings(p, 3);
    await finishTurn(p);
    await screen.findByText("Samajh nahi aaya, isliye sunna band kar diya.");
    await stays(p, 3);
    expect(interpret).toHaveBeenCalledTimes(3);
  });

  it("silence ends it and nothing is sent", async () => {
    const p = start({ interpret: vi.fn(async () => saved()) });
    await first();
    await recordings(p, 2);
    act(() => {
      for (let t = 0; t <= 13000; t += 100) p.mic.level?.(0, t);
    });
    await screen.findByText("Kuch sunai nahi diya, isliye sunna band kar diya.");
    await stays(p, 2);
  });

  it("a permission withdrawn mid-conversation ends it", async () => {
    let change = () => {};
    let state: "granted" | "denied" = "granted";
    const microphone = { known: "granted" as const, current: async () => state, subscribe: (fn: () => void) => ((change = fn), () => {}), request: async () => {} };
    const p = start({ microphone: microphone as never, interpret: vi.fn(async () => saved()) });
    await first();
    await recordings(p, 2);
    state = "denied";
    await act(async () => change());
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    expect(p.mic.cancel).toHaveBeenCalled();
    await stays(p, 2);
  });

  it("a page out of sight does not open the microphone", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const p = start({ interpret: vi.fn(async () => saved()) });
    await first();
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    await stays(p, 1);
    hidden.mockRestore();
  });

  it("speaks English to someone speaking English", async () => {
    const said = "Done. Colgate 100g quantity updated. Anything else to change?";
    setup({ nextTurnMs: 0, doneMs: 0, speak: vi.fn(async () => null), interpret: vi.fn(async () => saved(said, "en")) });
    await speakCommand();
    await screen.findByRole("button", { name: "End conversation" });
  });

  it("on Retailers the returning button is brought into view; on the Voice Assistant page it does not move the page", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const p = start({ inline: true, interpret: vi.fn(async () => saved()) });
    await first();
    await recordings(p, 2);
    await waitFor(() => expect(scroll.mock.contexts).toContain(pill()));
    cleanup();
    scroll.mockClear();
    const q = start({ interpret: vi.fn(async () => saved()) });
    await first();
    await recordings(q, 2);
    expect(scroll.mock.contexts).not.toContain(pill());
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
});

describe("what ends a conversation (D-101)", () => {
  it.each(["Stop listening", "stop listening.", "Bas", "bas!", "Bas kar do", "band karo", "nahi", "Nahi, bas", "kuch nahi", "बस", "नहीं", "ਬਸ", "That's all", "no", "nahi, bas theek hai.", "Nahi, bas sahi hai.", "Bas theek hai", "nahi bhaiya, ab kuch nahi", "नहीं, बस ठीक है।", "no thanks"])("'%s' does", (words) => {
    expect(isEndPhrase(words)).toBe(true);
  });
  it.each(["Colgate band kar do", "Lux ki quantity bas 5 kar do", "Colgate nahi chahiye", "no Colgate", "stop the Colgate order", "Bas 5 kar do", "", "theek hai", "Colgate theek hai", "nahi Colgate 5 kar do", "aur kuch change karna hai", "bas Lux theek hai"])("'%s' does not: it is a command", (words) => {
    expect(isEndPhrase(words)).toBe(false);
  });
});

describe("undo after a confirmed change (D-097)", () => {
  const proposal = () => colgate30({ valueCheck: null } as Partial<Proposal>);
  const ask = async (decide: ReturnType<typeof vi.fn>) => {
    const p = setup({ doneMs: 0, interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: proposal() })), decide: decide as never });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-confirm")).toBeTruthy());
    return p;
  };

  it("a confirmed change offers Undo, as one applied at once does", async () => {
    const p = await ask(vi.fn(async () => proposal()));
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await endConversation();
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    await waitFor(() => expect(p.command).toHaveBeenCalledWith("undo", undefined));
  });

  it("a declined change offers no Undo: nothing was changed", async () => {
    await ask(vi.fn(async () => undefined));
    fireEvent.click(document.querySelector(".vf-confirm .btn:not(.primary)")!);
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Nothing was changed"));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("a failed save offers no Undo either", async () => {
    await ask(vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))));
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Couldn't complete that action"));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

describe("two possible quantities (D-096)", () => {
  const carry = { action: "update" as const, retailer: "raju general store", product: "colgate", field: "quantity" as const };
  const asked = (extra: object = {}): Outcome => ({ status: "ask", missing: "which_number", message: "Did you mean 30 or 32?", options: ["30", "32"], carry, quantityFor: "Colgate 100g · Raju General Store", transcript: "x", chooseQuantity: true, reply: { text: "I heard 30 or 32.", spoken: "30 or 32?", language: "en", speech: { language: "en-IN", voice: "Kaveri" } }, ...extra }) as Outcome;
  const saved = (): Outcome => ({ status: "applied", proposal: { ...colgate30({ valueCheck: null } as Partial<Proposal>), status: "applied" } as Proposal, view: {} as never, transcript: "x", reply: { text: "Ho gaya! Colgate 100g ki quantity 32 kar di hai.", spoken: "Ho gaya, bhaiya.", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } }) as Outcome;
  const notOffered = (): Outcome => asked({ notOffered: true, reply: { text: "I didn't catch that. Say 30 or 32, or tap one.", spoken: "I didn't catch that. Say 30 or 32, or tap one.", language: "en", speech: { language: "en-IN", voice: "Kaveri" } } });
  const dialog = () => screen.queryByRole("dialog");
  const choices = () => [...document.querySelectorAll<HTMLButtonElement>(".quantity-option")];
  const said = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.calls.map(([w]) => w as string);
  const open = async (o: Partial<Parameters<typeof ConversationPanel>[0]> = {}) => {
    const p = setup({ interpret: vi.fn(async () => asked()), command: vi.fn(async () => saved()), speak: vi.fn(async () => null), ...o });
    await speakCommand();
    await screen.findByRole("dialog");
    return p;
  };
  /** Speaking the answer starts with a click, like every recording (D-100). */
  const listening = async (p: ReturnType<typeof setup>) => {
    fireEvent.click(await screen.findByRole("button", { name: "Say it instead" }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
  };
  const answer = async (p: ReturnType<typeof setup>) => {
    await listening(p);
    await act(async () => p.mic.autoStop!());
  };

  it("shows exactly the two numbers the server returned, with the question and the line", async () => {
    await open({ interpret: vi.fn(async () => asked({ options: ["17", "70"] })) });
    expect(choices().map((b) => b.textContent)).toEqual(["17", "70"]);
    expect(screen.getByRole("heading", { name: "Which quantity did you mean?" })).toBeTruthy();
    expect(screen.getByText("Colgate 100g · Raju General Store")).toBeTruthy();
    expect(document.activeElement).toBe(choices()[0]);
  });

  it("has no text field and nothing to type into", async () => {
    await open();
    expect(dialog()!.querySelector("input, textarea, select")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });

  it.each([[0, "30"], [1, "32"]])("tapping choice %i sends that number, for that line, through the command path", async (i, value) => {
    const p = await open();
    fireEvent.click(choices()[i as number]);
    await waitFor(() => expect(p.command).toHaveBeenCalledTimes(1));
    expect(p.command).toHaveBeenCalledWith(value, { carry, chosenValue: value, requestId: expect.any(String), lastLanguage: "en" });
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("nothing is sent or saved by opening it", async () => {
    const p = await open();
    expect(p.command).not.toHaveBeenCalled();
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("the button stays hidden while it is open, while listening and while an answer is checked", async () => {
    let reply!: (o: Outcome) => void;
    const interpret = vi.fn<() => Promise<Outcome>>().mockResolvedValueOnce(asked()).mockImplementationOnce(() => new Promise((r) => (reply = r)));
    const p = await open({ interpret });
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect((document.querySelector(".vf-card") as HTMLElement).hidden).toBe(true);
    await listening(p);
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(dialog()).toBeTruthy();
    await act(async () => p.mic.autoStop!());
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(dialog()).toBeTruthy();
    expect(choices().every((b) => b.disabled)).toBe(true);
    await act(async () => reply(notOffered()));
  });

  it("a spoken answer goes to the server with the two numbers, and the server's match saves it", async () => {
    const interpret = vi.fn<(id: string | string[], r?: string, extra?: object) => Promise<Outcome>>().mockResolvedValueOnce(asked()).mockResolvedValueOnce(saved());
    const p = await open({ interpret: interpret as never });
    await answer(p);
    await waitFor(() => expect(interpret).toHaveBeenCalledTimes(2));
    expect(interpret.mock.calls[1][2]).toMatchObject({ offered: ["30", "32"], carry });
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(said(p.speak)).toContain("Ho gaya, bhaiya."));
  });

  it("does not record by itself once the question has been said: the answer starts with a click (D-100)", async () => {
    let finish!: (v: null) => void;
    const speak = vi.fn(() => new Promise<null>((r) => (finish = r)));
    const p = await open({ speak });
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    await act(async () => finish(null));
    await new Promise((r) => setTimeout(r, 40));
    expect(p.startRecording).toHaveBeenCalledTimes(1); // the command itself
    await listening(p);
  });

  it("an unclear answer keeps it open and asks again; nothing is saved", async () => {
    const interpret = vi.fn<() => Promise<Outcome>>().mockResolvedValueOnce(asked()).mockResolvedValueOnce(notOffered());
    const p = await open({ interpret });
    await answer(p);
    await waitFor(() => expect(document.querySelector(".quantity-error")?.textContent).toBe("I didn't catch that. Say 30 or 32, or tap one."));
    expect(dialog()).toBeTruthy();
    expect(choices().map((b) => b.textContent)).toEqual(["30", "32"]);
    expect(p.command).not.toHaveBeenCalled();
  });

  it("silence is not an answer: it stays open, and listening again is a choice", async () => {
    const stop = vi.fn(async () => Promise.reject(new Error("Too short")));
    const p = await open();
    await listening(p);
    p.mic.stop.mockImplementationOnce(stop);
    await act(async () => p.mic.autoStop!());
    await screen.findByRole("button", { name: "Say it instead" });
    expect(dialog()).toBeTruthy();
    expect(p.command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Say it instead" }));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(3));
  });

  it("speech that fails to transcribe keeps it open, and says nothing of success", async () => {
    const transcribe = vi.fn<() => Promise<Transcription>>().mockResolvedValueOnce({ id: "t1", transcript: "x" } as Transcription).mockRejectedValueOnce(Object.assign(new Error("x"), { code: "SPEECH_FAILED" }));
    const p = await open({ transcribe: transcribe as never });
    await answer(p);
    await screen.findByText("I didn't catch that. Say it again or tap a number.");
    expect(dialog()).toBeTruthy();
    expect(said(p.speak).join(" ")).not.toMatch(/ho gaya/i);
  });

  it("the microphone is not opened by itself once permission has gone", async () => {
    const b = { known: "granted" as const, current: async () => "granted" as const, subscribe: () => () => {}, request: async () => {} };
    let change = () => {};
    let state: "granted" | "prompt" = "granted";
    const p = await open({ microphone: { ...b, current: async () => state, subscribe: (fn: () => void) => ((change = fn), () => {}) } as never, speak: vi.fn(async () => { state = "prompt"; change(); await new Promise((r) => setTimeout(r, 20)); return null; }) });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Say it instead" })).toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(p.startRecording).toHaveBeenCalledTimes(1);
  });

  it("two quick taps save once; the other number cannot be chosen while it saves", async () => {
    let save!: (o: Outcome) => void;
    const p = await open({ command: vi.fn(() => new Promise<Outcome>((r) => (save = r))) });
    const [first, second] = choices();
    fireEvent.click(first);
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(first.disabled).toBe(true));
    expect(p.command).toHaveBeenCalledTimes(1);
    expect(first.classList.contains("selected")).toBe(true);
    expect(first.getAttribute("aria-pressed")).toBe("true");
    expect(second.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Go back" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Saving…")).toBeTruthy();
    expect(said(p.speak).join(" ")).not.toMatch(/ho gaya/i);
    await act(async () => save(saved()));
    await waitFor(() => expect(said(p.speak)).toContain("Ho gaya, bhaiya."));
    expect(dialog()).toBeNull();
    expect(document.querySelector(".agent-done")).toBeNull();
  });

  it("a failed save keeps it open with a reason, never says success, and a retry reuses its request id", async () => {
    const command = vi.fn<(t: string, e?: { requestId?: string }) => Promise<Outcome>>().mockRejectedValueOnce(Object.assign(new Error("No connection"), { code: "NETWORK" })).mockResolvedValueOnce(saved());
    const p = await open({ command: command as never });
    fireEvent.click(choices()[1]);
    await screen.findByText("That change wasn't saved. Shall we try again?");
    expect(dialog()).toBeTruthy();
    expect(said(p.speak).join(" ")).not.toMatch(/ho gaya/i);
    expect(choices()[1].disabled).toBe(false);
    fireEvent.click(choices()[1]);
    await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    expect(command.mock.calls[1][1]!.requestId).toBe(command.mock.calls[0][1]!.requestId);
    await waitFor(() => expect(said(p.speak)).toContain("Ho gaya, bhaiya."));
  });

  it("the server's own refusal is shown in the dialog", async () => {
    await open({ command: vi.fn(async () => Promise.reject(Object.assign(new Error("Quantity 999999 is above the allowed maximum."), { code: "VALIDATION_FAILED" }))) });
    fireEvent.click(choices()[0]);
    await screen.findByText("Quantity 999999 is above the allowed maximum.");
    expect(dialog()).toBeTruthy();
  });

  it("going back stops listening, changes nothing and restores the button", async () => {
    const p = await open();
    await listening(p);
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("Listening"));
    expect(dialog()).toBeNull();
    expect(p.mic.cancel).toHaveBeenCalled();
    expect(p.command).not.toHaveBeenCalled();
  });

  it("Escape is the same as going back", async () => {
    await open();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(document.querySelector(".vf-pill")).toBeTruthy();
  });

  it("only with the server's say-so: any other question stays a spoken question", async () => {
    setup({ interpret: vi.fn(async () => asked({ chooseQuantity: undefined, options: undefined, missing: "value" })), command: vi.fn(async () => saved()) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-pill-text")?.textContent).toBe("I need a little more information"));
    expect(dialog()).toBeNull();
  });

  it("follows the language of the conversation", async () => {
    const hinglish = { reply: { text: "30 ya 32?", spoken: "30 ya 32, bhaiya?", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } };
    setup({ initialLang: undefined, interpret: vi.fn(async () => asked(hinglish)), command: vi.fn(async () => saved()) });
    await speakCommand("Rokiye aur bhejiye");
    expect(await screen.findByRole("heading", { name: "Kaunsi quantity?" })).toBeTruthy();
  });
});

describe("which line, on Retailers (D-098)", () => {
  const carry = { action: "update" as const, product: "colgate", field: "quantity" as const };
  const line = (id: string, label: string) => ({ id, label });
  const question = (candidates = [line("raju", "Colgate — Raju General Store"), line("anna", "Colgate — Annapurna Stores")]): Outcome => ({ status: "clarification_required", clarificationId: "c1", slot: "product", query: "colgate", reason: "ambiguous", message: "More than one matches.", candidates, understood: "x", transcript: "x", carry, reply: { text: "Colgate kaunsa?", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } }) as unknown as Outcome;
  const proposal = (rowId: string): Outcome => ({ status: "proposal_created", proposal: colgate30({ valueCheck: { field: "quantity", value: "12", before: "24", mustRetype: false }, preview: { ...colgate30().preview, changes: [{ target: { kind: "row", id: rowId, field: "quantity" }, label: "quantity", before: { status: "present", value: "24", raw: null }, after: { status: "present", value: "12", raw: null } }] } } as Partial<Proposal>) });
  const dialog = () => screen.queryByRole("dialog");
  const options = () => [...document.querySelectorAll<HTMLButtonElement>(".quantity-option")];
  const open = async (o: Partial<Parameters<typeof ConversationPanel>[0]> = {}) => {
    const p = setup({ inline: true, interpret: vi.fn(async () => question()), resolveClarification: vi.fn(async () => proposal("r1")), speak: vi.fn(async () => null), ...o });
    await speakCommand();
    await screen.findByRole("dialog");
    return p;
  };

  it("shows exactly the two lines, each with its product and retailer, and nothing else to fill in", async () => {
    await open();
    expect(options().map((b) => b.getAttribute("aria-label"))).toEqual(["Colgate — Raju General Store", "Colgate — Annapurna Stores"]);
    expect(options()[0].textContent).toContain("Raju General Store");
    expect(dialog()!.querySelector("input, textarea, select, .number-pad")).toBeNull();
    expect(screen.queryByText("None of these")).toBeNull();
  });

  it.each([[0, "raju"], [1, "anna"]])("choice %i answers for that line, with one tap", async (i, id) => {
    const p = await open();
    fireEvent.click(options()[i as number]);
    await waitFor(() => expect(p.resolveClarification).toHaveBeenCalledTimes(1));
    expect((p.resolveClarification as ReturnType<typeof vi.fn>).mock.calls[0].slice(0, 2)).toEqual(["c1", id]);
  });

  it("something left in doubt after the answer still waits for its confirmation", async () => {
    const p = await open();
    fireEvent.click(options()[0]);
    await waitFor(() => expect(document.querySelector(".vf-confirm .btn.primary")).toBeTruthy());
    expect(dialog()).toBeNull();
    expect(p.decide).not.toHaveBeenCalled();
    expect(document.querySelector(".vf-pill")).toBeTruthy();
  });

  const savedLine = (): Outcome => ({ status: "applied", proposal: { ...colgate30({ valueCheck: null } as Partial<Proposal>), status: "applied" } as Proposal, view: {} as never, transcript: "x", reply: { text: "Ho gaya!", spoken: "Ho gaya, bhaiya.", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } } as Outcome);
  const heard = (p: { speak?: unknown }) => (p.speak as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

  it("an answer that settles it saves: no confirmation, and success only after the server has saved (D-099)", async () => {
    let finish!: (o: Outcome) => void;
    const scenes: VoiceScene[] = [];
    const p = await open({ resolveClarification: vi.fn(() => new Promise<Outcome>((r) => (finish = r))), onScene: (s: VoiceScene) => scenes.push(s), doneMs: 0 });
    fireEvent.click(options()[1]);
    await waitFor(() => expect(document.querySelector(".quantity-option.selected")).toBeTruthy());
    expect(heard(p).join(" ")).not.toMatch(/ho gaya/i);
    expect(scenes.some((s) => s.stage === "done")).toBe(false);
    finish(savedLine());
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(heard(p).join(" ")).toMatch(/ho gaya/i));
    expect(document.querySelector(".vf-confirm .btn.primary")).toBeNull();
    expect(screen.queryByText(/Haan, change|Nahi, rehne/)).toBeNull();
    await waitFor(() => expect(scenes.some((s) => s.stage === "done")).toBe(true));
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    expect(p.decide).not.toHaveBeenCalled();
  });

  it("a failed save says no success, stays open, and the button stays away (D-099)", async () => {
    const p = await open({ resolveClarification: vi.fn(async () => { throw Object.assign(new Error("down"), { code: "INTERNAL" }); }) });
    fireEvent.click(options()[0]);
    await waitFor(() => expect(document.querySelector(".quantity-error")).toBeTruthy());
    expect(dialog()).toBeTruthy();
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(heard(p).join(" ")).not.toMatch(/ho gaya/i);
  });

  it("three matches show all three: valid lines are never hidden", async () => {
    const three = [line("a", "Colgate 100g — Raju General Store"), line("b", "Colgate 200g — Raju General Store"), line("c", "Colgate 100g — Annapurna Stores")];
    await open({ interpret: vi.fn(async () => question(three)) });
    expect(options()).toHaveLength(3);
  });

  it("the button goes while it is open, and nothing can start behind it", async () => {
    const p = await open();
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(document.querySelector(".vf-status")).toBeNull();
    expect((document.querySelector(".vf-card") as HTMLElement).hidden).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(p.startRecording).toHaveBeenCalledTimes(1); // the command itself: no automatic listening for a line
  });

  it("two quick taps answer once, and the other line is held", async () => {
    let answer!: (o: Outcome) => void;
    const p = await open({ resolveClarification: vi.fn(() => new Promise<Outcome>((r) => (answer = r))) });
    const [first, second] = options();
    fireEvent.click(first);
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(first.disabled).toBe(true));
    expect(p.resolveClarification).toHaveBeenCalledTimes(1);
    expect(first.classList.contains("selected")).toBe(true);
    expect(second.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Wapas jaiye" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer(proposal("r1")));
  });

  it("going back drops the question, changes nothing and returns the button", async () => {
    const p = await open();
    fireEvent.click(screen.getByRole("button", { name: "Wapas jaiye" }));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    expect(p.cancelClarification).toHaveBeenCalledWith("c1");
    expect(p.resolveClarification).not.toHaveBeenCalled();
  });

  it("a lost answer keeps it open to try again; an ended question closes and the button returns", async () => {
    const resolve = vi.fn<() => Promise<Outcome>>().mockRejectedValueOnce(Object.assign(new Error("x"), { code: "NETWORK" })).mockRejectedValueOnce(Object.assign(new Error("This question expired."), { code: "CLARIFICATION_CLOSED" }));
    await open({ resolveClarification: resolve as never });
    fireEvent.click(options()[0]);
    await screen.findByRole("alert").catch(() => undefined);
    await waitFor(() => expect(document.querySelector(".quantity-error")).toBeTruthy());
    expect(dialog()).toBeTruthy();
    fireEvent.click(options()[0]);
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
  });

  it("on the Voice Assistant page the card stays as it was", async () => {
    setup({ interpret: vi.fn(async () => question()) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".vf-confirm")).toBeTruthy());
    expect(dialog()).toBeNull();
    expect(screen.getByRole("button", { name: "Colgate — Raju General Store" })).toBeTruthy();
  });

  it("a number already filled in has no keys to add to it: Confirm sends exactly that number", async () => {
    const decide = vi.fn(async () => undefined);
    await open({ decide: decide as never });
    fireEvent.click(options()[0]);
    await waitFor(() => expect(document.querySelector(".vf-confirm .btn.primary")).toBeTruthy());
    expect(document.querySelector(".number-pad")).toBeNull();
    fireEvent.click(document.querySelector(".vf-confirm .btn.primary")!);
    await waitFor(() => expect(decide).toHaveBeenCalled());
    expect((decide.mock.calls[0] as unknown[])[2]).toBe("12");
  });

  it("a number that must be entered from nothing still has its pad, and it starts empty", async () => {
    const mustType = colgate30({ valueCheck: { field: "quantity", value: "30", before: "24", mustRetype: true } } as Partial<Proposal>);
    setup({ interpret: vi.fn(async (): Promise<Outcome> => ({ status: "proposal_created", proposal: mustType })) });
    await speakCommand();
    await waitFor(() => expect(document.querySelector(".number-pad")).toBeTruthy());
    expect(document.querySelector(".number-pad-value")!.textContent).toBe("–");
  });
});

describe("the Assistant button on Retailers opens the microphone where it stands (D-104)", () => {
  const SAID = "Ho gaya, bhaiya. Colgate 100g ki quantity update kar di hai. Aur kuch change karna hai?";
  const saved = (): Outcome => ({ status: "applied", proposal: { ...colgate30({ valueCheck: null } as Partial<Proposal>), status: "applied" } as Proposal, view: {} as never, transcript: "x", reply: { text: SAID, spoken: SAID, language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } } as Outcome);
  const opened = (o: Partial<Parameters<typeof ConversationPanel>[0]> = {}) =>
    setup({ inline: true, startOnOpen: true, readyLabel: "Assistant", initialLang: undefined, nextTurnMs: 0, doneMs: 0, speak: vi.fn(async () => null), interpret: vi.fn(async () => saved()), ...o });
  const pillText = () => document.querySelector(".vf-pill .vf-pill-text")?.textContent;

  it("listening starts with the click that opened it: no second click", async () => {
    const p = opened();
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector(".vf-pill.recording")).toBeTruthy());
    expect(pillText()).toMatch(/^Listening/);
  });

  it("listening, then processing, then the next turn by itself: two commands, each saved once", async () => {
    const p = opened();
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    await act(async () => p.mic.autoStop!());
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
    await act(async () => p.mic.autoStop!());
    await waitFor(() => expect(p.interpret).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(3));
    expect(p.interpret).toHaveBeenCalledTimes(2);
  });

  it("once the conversation has ended the button is ready again and says Assistant; a click starts the next one", async () => {
    const p = opened();
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>(".vf-session .btn")!));
    await waitFor(() => expect(pillText()).toBe("Assistant"));
    expect(document.querySelector(".vf-stopped")?.textContent).toMatch(/Assistant (dabaiye|to start again)/); // names the button as it reads
    expect(p.interpret).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector(".vf-pill")!);
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
  });

  // Found in the end-to-end journey (D-105): End pressed while a "not found" or saved reply was being said left the
  // button on that turn's outcome ("Couldn't complete that action", "Done") instead of the Assistant button.
  it.each([
    ["a command that changed nothing", (): Outcome => ({ status: "clarification_required", slot: "product", query: "bournvita", reason: "not_found", candidates: [], message: 'No product called "bournvita". Nothing was changed.', transcript: "Bournvita 5", understood: "", action: {} as never, clarificationId: null, expiresAt: null, reply: { text: "nahi mila", spoken: "nahi mila", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } } as Outcome)],
    ["a saved change", saved],
    ["a question with no number heard", (): Outcome => ({ status: "ask", missing: "value", message: "How many?", carry: { action: "update", product: "colgate", field: "quantity" }, transcript: "Colgate badha do", reply: { text: "kitni?", spoken: "kitni?", language: "hinglish", speech: { language: "hi-en", voice: "Nalini" } } } as Outcome)],
  ])("End during the reply to %s: the button says Assistant again, and a click starts the next conversation", async (_name, outcome) => {
    const ends: (() => void)[] = [];
    const speak = vi.fn(() => new Promise<null>((r) => ends.push(() => r(null))));
    const p = opened({ speak, interpret: vi.fn(async () => outcome()) });
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
    await act(async () => p.mic.autoStop!());
    await waitFor(() => expect(speak).toHaveBeenCalled());
    fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>(".vf-session .btn")!));
    await waitFor(() => expect(document.querySelector(".vf-session")).toBeNull());
    await waitFor(() => expect(pillText()).toBe("Assistant"));
    expect(p.startRecording).toHaveBeenCalledTimes(1);
    fireEvent.click(document.querySelector(".vf-pill")!);
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(2));
  });

  // D-106: the Assistant click asked the browser itself; the panel waits for that answer and never asks a second time.
  describe("the browser's answer to the opening click (D-106)", () => {
    const named = (name: string) => Object.assign(new Error(name), { name });
    const clicked = (answer: () => Promise<void>, state: "prompt" | "granted" | "denied" | "unavailable" = "prompt") => {
      const release = vi.fn();
      let asked = false;
      const access: MicrophoneAccess = {
        current: async () => state,
        subscribe: () => () => {},
        request: vi.fn(async () => {}),
        opened: () => (asked ? null : ((asked = true), answer())),
        claim: () => "this click",
        release,
      };
      return { access, release };
    };
    // The Retailers panel starts in Hinglish; the English text is the same message.
    const BLOCKED = /^(Microphone access is blocked\. Allow microphone access in your browser settings and try again\.|Aapke browser mein microphone access blocked hai\. Chrome settings mein is website ke liye microphone Allow kijiye, phir dobara try kijiye\.)$/;
    const TRY_AGAIN = { name: /^(Try again|Phir se koshish kijiye)$/ };

    it("allowed at the browser's prompt: recording starts on that answer, with no second request and no Listening before it", async () => {
      let allow!: () => void;
      const c = clicked(() => new Promise<void>((r) => (allow = r)));
      const p = opened({ microphone: c.access });
      await new Promise((r) => setTimeout(r, 30));
      expect(p.startRecording).not.toHaveBeenCalled();
      expect(pillText()).not.toMatch(/^Listening/); // nothing claims to listen while the browser asks
      await act(async () => allow());
      await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(document.querySelector(".vf-pill.recording")).toBeTruthy());
      expect(c.access.request).not.toHaveBeenCalled();
    });

    it("previously allowed: the answer comes at once and recording starts without asking again", async () => {
      const c = clicked(() => Promise.resolve(), "granted");
      const p = opened({ microphone: c.access });
      await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
      expect(c.access.request).not.toHaveBeenCalled();
    });

    it("refused: nothing records, the blocked message says how to allow it, and Try again asks the browser again", async () => {
      const c = clicked(() => Promise.reject(named("NotAllowedError")), "denied");
      const p = opened({ microphone: c.access });
      await screen.findByText(BLOCKED);
      expect(p.startRecording).not.toHaveBeenCalled();
      expect(document.querySelector(".vf-session")).toBeNull();
      fireEvent.click(screen.getByRole("button", TRY_AGAIN));
      await waitFor(() => expect(c.access.request).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1)); // allowed in settings since: it records
    });

    it.each([
      ["NotFoundError", /No microphone was found/],
      ["NotReadableError", /in use by another app/],
    ])("%s: says so, records nothing, and offers Try again", async (name, text) => {
      const c = clicked(() => Promise.reject(named(name)));
      const p = opened({ microphone: c.access });
      await screen.findByText(text);
      expect(screen.queryByText(/type the command/i)).toBeNull();
      expect(p.startRecording).not.toHaveBeenCalled();
      expect(screen.getByRole("button", TRY_AGAIN)).toBeTruthy();
    });

    it("voice turned off on the server: the microphone the click opened is let go of, and nothing records", async () => {
      const c = clicked(() => Promise.resolve(), "granted");
      const p = opened({ microphone: c.access, voiceEnabled: false });
      await waitFor(() => expect(c.release).toHaveBeenCalledWith("this click"));
      expect(p.startRecording).not.toHaveBeenCalled();
    });

    it("closed while the browser was still asking: the microphone is let go of and nothing records", async () => {
      const c = clicked(() => new Promise<void>(() => {}));
      const p = opened({ microphone: c.access });
      await new Promise((r) => setTimeout(r, 20));
      cleanup();
      await new Promise((r) => setTimeout(r, 20));
      expect(c.release).toHaveBeenCalledWith("this click"); // its own request, never a newer click's
      expect(p.startRecording).not.toHaveBeenCalled();
    });

    it("a browser that cannot record says so when the assistant opens, instead of doing nothing", async () => {
      const c = clicked(() => Promise.resolve(), "unavailable");
      c.access.opened = () => null; // an old browser: the click had nothing to ask
      const p = opened({ microphone: c.access });
      await screen.findByText(/This browser cannot use a microphone here/);
      expect(p.startRecording).not.toHaveBeenCalled();
    });
  });

  it("asks for the microphone first when it has not been allowed, and records nothing until it is", async () => {
    let allow!: () => void;
    const request = vi.fn(() => new Promise<void>((r) => (allow = r)));
    const p = opened({ microphone: { known: "prompt", current: async () => "prompt", subscribe: () => () => {}, request } });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(p.startRecording).not.toHaveBeenCalled();
    await act(async () => allow());
    await waitFor(() => expect(p.startRecording).toHaveBeenCalledTimes(1));
  });

  it("never starts where voice is turned off, or by itself without the prop (the Voice Assistant page)", async () => {
    const off = opened({ voiceEnabled: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(off.startRecording).not.toHaveBeenCalled();
    cleanup();
    const page = setup({ nextTurnMs: 0 });
    await new Promise((r) => setTimeout(r, 30));
    expect(page.startRecording).not.toHaveBeenCalled();
    expect(pillText()).toBe("Listening");
  });
});

describe("D-156: a voice upload said in the Voice Assistant runs inside it", () => {
  const action = {
    id: "ua-9", intent: "upload_document" as const, documentType: "retailer_invoice" as const, source: "local_computer" as const, action: "request_file_selection" as const, language: "hinglish" as const,
    orgId: "o", userId: "u", conversationId: "c", requestId: "t1", criteria: { mode: "upload" as const, date: null, discover: true }, uploadable: true,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), token: "tok",
  };
  it("'Aaj ka Sharma General Store ka invoice upload karo': the request moves to the Upload section (D-158), kept in this tab; nothing is uploaded", async () => {
    const voiceUpload = { upload: vi.fn(), acknowledge: vi.fn(async () => ({})), navigate: vi.fn(), say: vi.fn() };
    const onOpenHref = vi.fn();
    sessionStorage.clear();
    const p = setup({
      onOpenHref,
      transcribe: vi.fn(async () => ({ id: "t1", transcript: "Aaj ka Sharma General Store ka invoice upload karo." }) as Transcription),
      interpret: vi.fn(async () => ({ status: "upload_requested", action, reply: { text: "Main Sharma General Store ka invoice (27 Nov) search kar raha hoon.", lang: "hinglish" }, retailerHints: ["Sharma General Store"], transcript: "Aaj ka Sharma General Store ka invoice upload karo." })) as never,
      voiceUpload,
    });
    await speakCommand();
    await waitFor(() => expect(onOpenHref).toHaveBeenCalledWith("/?upload=1&voice=ua-9"));
    expect(JSON.parse(sessionStorage.getItem("voice-upload:ua-9")!)).toMatchObject({ status: "upload_requested", action: { id: "ua-9", token: "tok" } });
    expect(screen.getByText("Main Sharma General Store ka invoice (27 Nov) search kar raha hoon.")).toBeTruthy();
    expect(p.onNavigate).not.toHaveBeenCalled();
    expect(voiceUpload.navigate).not.toHaveBeenCalled();
    expect(voiceUpload.upload).not.toHaveBeenCalled();
  });

  it.each([
    "Ek document upload kar do.",
    "Aaj Sharma General Store ka invoice upload karo.",
    "Retailer ka document upload kar do.",
    "Invoice upload karna hai.",
    "Document upload kar do.",
  ])("D-160: '%s' never animates the retailer table, from Listening to the hand-off", async (said) => {
    const onScene = vi.fn();
    const onOpenHref = vi.fn();
    sessionStorage.clear();
    setup({
      onScene,
      onOpenHref,
      transcribe: vi.fn(async () => ({ id: "t1", transcript: said }) as Transcription),
      interpret: vi.fn(async () => ({ status: "upload_requested", action, reply: { text: "Main invoice search kar raha hoon.", lang: "hinglish" }, retailerHints: [], transcript: said })) as never,
      voiceUpload: { upload: vi.fn(), acknowledge: vi.fn(async () => ({})), navigate: vi.fn(), say: vi.fn() },
    });
    await speakCommand();
    await waitFor(() => expect(onOpenHref).toHaveBeenCalledWith("/?upload=1&voice=ua-9"));
    const scenes = onScene.mock.calls.map(([x]) => x as VoiceScene);
    expect(scenes.some((x) => x.table)).toBe(false);
    expect(scenes.some((x) => x.task !== null || x.cells.length > 0 || x.rowId !== null)).toBe(false);
    expect(onOpenHref).toHaveBeenCalledTimes(1); // one command, one workflow
  });

  it("D-160: a product change still animates the table and never opens the upload hand-off", async () => {
    const onScene = vi.fn();
    const onOpenHref = vi.fn();
    sessionStorage.clear();
    setup({ onScene, onOpenHref, transcribe: vi.fn(async () => ({ id: "t1", transcript: "Maggi ki quantity 6 box kar do." }) as Transcription), interpret: vi.fn(() => new Promise<never>(() => undefined)) as never });
    await speakCommand();
    await waitFor(() => expect(onScene.mock.calls.some(([x]) => (x as VoiceScene).table && (x as VoiceScene).stage === "hearing")).toBe(true));
    expect(onOpenHref).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("D-161: a clear upload starts the hand-off as soon as the words are known; the page moves only on the server's request", async () => {
    let answer!: (o: never) => void;
    const onOpenHref = vi.fn();
    sessionStorage.clear();
    (window as unknown as { __voiceTimings?: unknown[] }).__voiceTimings = [];
    setup({
      onOpenHref,
      transcribe: vi.fn(async () => ({ id: "t1", transcript: "Ek document upload kar do." }) as Transcription),
      interpret: vi.fn(() => new Promise((r) => (answer = r as never))) as never,
      voiceUpload: { upload: vi.fn(), acknowledge: vi.fn(async () => ({})), navigate: vi.fn(), say: vi.fn() },
    });
    await speakCommand();
    // Started while the server is still answering: the pill fades (the root's flag) …
    await waitFor(() => expect(document.documentElement.hasAttribute("data-voice-handoff")).toBe(true));
    // … but nothing is stored and the page has not moved.
    expect(onOpenHref).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("voice-upload:ua-9")).toBeNull();
    await act(async () => answer({ status: "upload_requested", action, reply: { text: "Main invoice search kar raha hoon.", lang: "hinglish" }, retailerHints: [], transcript: "Ek document upload kar do." } as never));
    await waitFor(() => expect(onOpenHref).toHaveBeenCalledWith("/?upload=1&voice=ua-9"));
    expect(onOpenHref).toHaveBeenCalledTimes(1);
    // Measured: from the transcript to the animation's start.
    const run = (window as unknown as { __voiceTimings: { marks: Record<string, number> }[] }).__voiceTimings.at(-1)!;
    expect(run.marks.intent_upload).toBeDefined();
    expect(run.marks.handoff_start! - run.marks.transcript_available!).toBeLessThan(300);
    expect(run.marks.handoff_start!).toBeLessThan(run.marks.command_response!); // before the server's answer
    document.documentElement.removeAttribute("data-voice-handoff");
  });

  it("D-161: if the server answers anything but an upload request, the early hand-off is taken back", async () => {
    const onOpenHref = vi.fn();
    sessionStorage.clear();
    setup({
      onOpenHref,
      transcribe: vi.fn(async () => ({ id: "t1", transcript: "Ek document upload kar do." }) as Transcription),
      interpret: vi.fn(async () => ({ status: "upload_clarification", about: "date", options: [], reply: { text: "Kaunsi date ka invoice?", lang: "hinglish" }, transcript: "Ek document upload kar do." })) as never,
    });
    await speakCommand();
    expect(await screen.findByText("Kaunsi date ka invoice?")).toBeTruthy();
    expect(document.documentElement.hasAttribute("data-voice-handoff")).toBe(false);
    expect(onOpenHref).not.toHaveBeenCalled();
  });

  it("D-161: a failed command takes the early hand-off back too", async () => {
    const onOpenHref = vi.fn();
    setup({
      onOpenHref,
      transcribe: vi.fn(async () => ({ id: "t1", transcript: "Aaj Sharma General Store ka invoice upload karo." }) as Transcription),
      interpret: vi.fn(async () => Promise.reject(Object.assign(new Error("No connection"), { code: "NETWORK" }))) as never,
    });
    await speakCommand();
    await waitFor(() => expect(document.documentElement.hasAttribute("data-voice-handoff")).toBe(false));
    expect(onOpenHref).not.toHaveBeenCalled();
  });

  it("an unclear upload is asked about in the conversation; no step opens", async () => {
    setup({
      transcribe: vi.fn(async () => ({ id: "t1", transcript: "computer se document upload karo" }) as Transcription),
      interpret: vi.fn(async () => ({ status: "upload_clarification", about: "type", options: ["retailer_invoice", "retailer_order_slip"], reply: { text: "Aap kaunsa document upload karna chahte hain: retailer invoice ya retailer order slip?", lang: "hinglish" }, transcript: "computer se document upload karo" })) as never,
    });
    await speakCommand();
    expect(await screen.findByText(/Aap kaunsa document upload karna chahte hain/)).toBeTruthy();
    expect(screen.queryByTestId("voice-upload-step")).toBeNull();
  });
});
