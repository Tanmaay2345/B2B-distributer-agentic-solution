// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceCommand, navigationHref, workspaceMessage } from "./workspace-command";

/** The assistant box on Upload and unread documents (D-046): asks the server, never changes data itself. */

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply[]>;
let calls: { url: string; body: unknown }[];

beforeEach(() => {
  calls = [];
  replies = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body ?? null });
    const r = replies[`${init?.method ?? "GET"} ${url}`]?.shift();
    if (!r) throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: vi.fn() }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const ok = (data: unknown): Reply => ({ body: { ok: true, data } });

async function ask(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Instruction for the assistant"), text);
  await user.click(screen.getByRole("button", { name: "Ask" }));
  return user;
}

describe("workspace assistant box", () => {
  it("sends the words with the document on screen and navigates when told to", async () => {
    replies["POST /api/commands"] = [ok({ status: "navigate", to: "needs_review", transcript: "show documents that need review" })];
    const onNavigate = vi.fn();
    render(<WorkspaceCommand batchId="b1" onNavigate={onNavigate} />);
    await ask("show documents that need review");
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith("needs_review"));
    expect(calls[0].body).toMatchObject({ text: "show documents that need review", context: { batchId: "b1" } });
    expect(screen.getByText("Showing the documents that need review.")).toBeTruthy();
    expect(navigationHref("needs_review")).toBe("/retailers?all=1&filter=attention");
  });

  it("only OFFERS reading: nothing is read until 'Read document' is pressed; 'Not now' reads nothing", async () => {
    replies["POST /api/commands"] = [
      ok({ status: "read_offered", batchId: "b1", documentName: "slip.png", transcript: "read this document" }),
      ok({ status: "read_offered", batchId: "b1", documentName: "slip.png", transcript: "read this document" }),
    ];
    const onRead = vi.fn();
    render(<WorkspaceCommand batchId="b1" onNavigate={vi.fn()} onRead={onRead} />);
    const user = await ask("read this document");
    expect(await screen.findByText(/“slip.png” has not been read yet/)).toBeTruthy();
    expect(screen.getByText(/Reading starts only when you press/)).toBeTruthy();
    expect(onRead).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Not now" }));
    expect(onRead).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Ask" }));
    await user.click(await screen.findByRole("button", { name: "Read document" }));
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(calls.every((c) => !c.url.includes("/extract"))).toBe(true); // the page's own Read action does the reading
  });

  it("shows unsupported and refused commands; nothing changed", async () => {
    replies["POST /api/commands"] = [
      ok({ status: "unsupported", reason: "Invoices, payments, credit and posting are not handled by the assistant.", transcript: "send the invoice" }),
      { status: 403, body: { ok: false, error: { code: "FORBIDDEN", message: "Only the person who recorded this instruction can use it." } } },
    ];
    render(<WorkspaceCommand onNavigate={vi.fn()} />);
    const user = await ask("send the invoice");
    expect((await screen.findByText(/Invoices, payments/)).textContent).toContain("Nothing was changed.");
    expect(screen.getByText(/Typed: “send the invoice”/)).toBeTruthy(); // typed, so not presented as heard speech (D-071)
    await user.click(screen.getByRole("button", { name: "Ask" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Only the person who recorded");
  });

  it("without a microphone in this browser, Speak is unavailable and typing is offered", () => {
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    render(<WorkspaceCommand onNavigate={vi.fn()} />);
    expect((screen.getByRole("button", { name: "Speak" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Microphone not available in this browser — type the instruction instead/)).toBeTruthy();
  });

  it("records, sends the audio with the document id, then interprets that transcription", async () => {
    const audio = new Uint8Array([1, 2, 3]);
    const recorder = { stop: vi.fn(async () => audio), cancel: vi.fn() };
    replies["POST /api/voice/transcriptions"] = [ok({ transcription: { id: "t1", transcript: "read this document" } })];
    replies["POST /api/commands"] = [ok({ status: "read_offered", batchId: "b1", documentName: "slip.png", transcript: "read this document" })];
    render(<WorkspaceCommand batchId="b1" onNavigate={vi.fn()} onRead={vi.fn()} startRecording={async () => recorder} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Speak" }));
    expect(screen.getByText(/Listening/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    expect(await screen.findByText(/has not been read yet/)).toBeTruthy();
    const form = calls[0].body as FormData;
    expect(form.get("batchId")).toBe("b1");
    expect(calls[1].body).toMatchObject({ transcriptionId: "t1", context: { batchId: "b1" } });
  });
});

describe("refusal wording", () => {
  it('says "Nothing was changed." once, whether or not the reason already does', () => {
    const said = (reason: string) => workspaceMessage({ status: "unsupported", reason, transcript: null } as never);
    const heard = 'No clear quantity was heard ("ko update"). Nothing was changed; say the number again.';
    expect(said(heard)).toBe(heard); // as shown on Preview 2026-11-03, it was followed by a second "Nothing was changed."
    expect(said("I could not understand that.")).toBe("I could not understand that. Nothing was changed.");
  });
});

describe("nothingChanged", () => {
  it("adds the sentence only when the message does not already say it", async () => {
    const { nothingChanged } = await import("./workflow");
    expect(nothingChanged("The recording could not be sent.")).toBe("The recording could not be sent. Nothing was changed.");
    expect(nothingChanged("Confirm the new quantity (34) before applying. Nothing was changed.")).toBe("Confirm the new quantity (34) before applying. Nothing was changed.");
    expect(nothingChanged("No clear quantity was heard. Nothing was changed; say the number again.")).toBe("No clear quantity was heard. Nothing was changed; say the number again.");
  });
});
