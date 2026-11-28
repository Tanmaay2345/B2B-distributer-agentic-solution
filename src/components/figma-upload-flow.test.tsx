// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceOutcome } from "@/server/service";
import { UploadButton } from "./upload";
import { UploadPage } from "./upload-page";
import { handOffVoiceUpload, type VoiceUploadDeps } from "./voice-upload";
import { playAgentCursor, playVoiceHandOff } from "./agent-cursor-layer";

/**
 * D-159: the Figma voice → Upload Doc → Retailer flow on the Upload card. The card's button shows only real upload
 * states (preparing, the bytes sent, received after the server's answer); the hand-off to the Retailer page happens only
 * after a successful upload; failures and duplicates never show "received". Mocked upload; no network.
 */
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })));

type Outcome = Extract<WorkspaceOutcome, { status: "upload_requested" }>;
const outcome = (): Outcome => ({
  status: "upload_requested",
  transcript: "Aaj Sharma General Store ka invoice upload karo.",
  reply: { text: "Main Sharma General Store ka invoice search kar raha hoon.", lang: "hinglish" },
  retailerHints: ["Sharma General Store"],
  action: {
    id: "ua-0123456789abcdef0123456789abcdef", intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish",
    orgId: "o", userId: "u", conversationId: "c", requestId: "r",
    criteria: { mode: "upload", date: { phrase: "aaj", from: "2026-11-27", to: "2026-11-27", timeZone: "Asia/Kolkata", certainty: "exact" }, retailer: "Sharma General Store", retailerKnown: true, discover: true },
    uploadable: true, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), token: "tok",
  },
} as unknown as Outcome);
const file = (name: string, type: string, size = 100) => new File([new Uint8Array(size)], name, { type });
const pick = (f: File) => fireEvent.change(document.querySelector<HTMLInputElement>("[data-voice-upload-input]")!, { target: { files: [f] } });
const stage = () => document.querySelector("[data-upload-stage]")?.getAttribute("data-upload-stage") ?? null;

let deps: VoiceUploadDeps & { arrive: ReturnType<typeof vi.fn> };
let finish: (v: { batchId: string; status: string; jobId?: string }) => void;
let fail: (e: unknown) => void;
let progress: ((f: number) => void) | undefined;
beforeEach(() => {
  sessionStorage.clear();
  push.mockReset();
  deps = {
    upload: vi.fn<VoiceUploadDeps["upload"]>((_f, _t, _e, _s, onProgress) => {
      progress = onProgress;
      return new Promise((res, rej) => {
        finish = res;
        fail = rej;
      });
    }),
    acknowledge: vi.fn<VoiceUploadDeps["acknowledge"]>(async () => ({})),
    navigate: vi.fn<(h: string) => void>(),
    arrive: vi.fn<(h: string) => void>(),
    say: vi.fn(),
    secure: true,
  };
});
afterEach(() => cleanup());

async function startRequest() {
  const o = outcome();
  handOffVoiceUpload(o);
  render(<UploadPage doc={null} voice={o.action.id} voiceDeps={deps} />);
  await screen.findByTestId("voice-upload-step");
  // The card's own Choose File: the person's click opens the picker.
  await userEvent.setup().click(screen.getByRole("button", { name: "Choose File" }));
}

describe("the Upload card's button follows the real upload (D-159)", () => {
  it("Choose File, then the file sent with the browser's own fraction, then received only after the server answers; one upload, then the hand-off", async () => {
    await startRequest();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Upload Invoice Document");
    const f = file("Invoice_Sharma_General_Store_27-11-2026.png", "image/png");
    await act(async () => pick(f));
    expect(stage()).toBe("uploading");
    expect(document.querySelector("[data-upload-choose]")?.textContent).toBe("Uploading document");
    act(() => progress?.(0.42));
    expect(document.querySelector("[data-upload-choose]")?.textContent).toBe("Uploading document 42%");
    expect(deps.arrive).not.toHaveBeenCalled(); // nothing moves on before the server has the file
    await act(async () => finish({ batchId: "b-9", status: "extracting", jobId: "job-9" }));
    expect(stage()).toBe("received");
    expect(document.querySelector("[data-upload-choose]")?.textContent).toBe("Document received");
    expect(deps.upload).toHaveBeenCalledTimes(1);
    expect(deps.arrive).toHaveBeenCalledWith("/retailers/documents/b-9?integrate=1&job=job-9");
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  it("a failed upload never shows received and never hands over; the ordinary card comes back with the reason", async () => {
    await startRequest();
    await act(async () => pick(file("invoice.png", "image/png")));
    await act(async () => fail({ code: "NETWORK", message: "The connection dropped." }));
    expect(stage()).toBeNull();
    expect(deps.arrive).not.toHaveBeenCalled();
    expect(document.querySelector(".banner.info")?.textContent).toMatch(/connection dropped/);
    expect(screen.getByRole("button", { name: "Choose File" })).toBeTruthy();
  });

  it("a duplicate goes to the stored document without a received state or a second upload", async () => {
    await startRequest();
    await act(async () => pick(file("invoice.png", "image/png")));
    await act(async () => fail({ code: "DUPLICATE_DOCUMENT", message: "Already uploaded.", details: { batchId: "b-1" } }));
    expect(deps.arrive).not.toHaveBeenCalled();
    expect(deps.navigate).toHaveBeenCalledWith(expect.stringContaining("/retailers/documents/b-1"));
    expect(deps.upload).toHaveBeenCalledTimes(1);
  });

  it("a cancelled picker ends the request and gives the ordinary card back", async () => {
    await startRequest();
    await act(async () => void document.querySelector("[data-voice-upload-input]")!.dispatchEvent(new Event("cancel")));
    expect(deps.upload).not.toHaveBeenCalled();
    expect(deps.acknowledge).toHaveBeenCalledWith("tok", "cancelled");
    expect(screen.queryByTestId("voice-upload-step")).toBeNull();
  });
});

describe("UploadButton (D-159)", () => {
  it.each([
    [{ phase: "preparing" } as const, "Preparing document", "0%"],
    [{ phase: "uploading", fraction: null } as const, "Uploading document", "0%"],
    [{ phase: "uploading", fraction: 0.9 } as const, "Uploading document 90%", "90%"],
    [{ phase: "received" } as const, "Document received", "100%"],
    [{ phase: "failed", at: "uploading", message: "x" } as const, "Uploading document — stopped", "0%"],
  ])("%o says %s", (side, text, fill) => {
    const { container } = render(<UploadButton side={side} />);
    expect(container.querySelector(".upload-progress-text")?.textContent).toBe(text);
    expect(container.querySelector<HTMLElement>(".upload-progress-strip-fill")?.style.height).toBe(fill);
  });
});

describe("the agent pointer never holds anything up (D-159)", () => {
  it("without the layer (or with reduced motion) a move resolves at once, so the hand-off still happens", async () => {
    await expect(playAgentCursor({ from: document.body, to: document.body, moveMs: 750 })).resolves.toBeUndefined();
    await expect(playVoiceHandOff()).resolves.toBeUndefined();
  });
});
