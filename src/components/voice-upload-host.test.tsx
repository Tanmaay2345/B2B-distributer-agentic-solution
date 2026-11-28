// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceOutcome } from "@/server/service";
import { UploadPage } from "./upload-page";
import { handOffVoiceUpload, takeVoiceUpload, type VoiceUploadDeps } from "./voice-upload";

/**
 * D-158: an assistant hands a voice upload request to the Upload section (`/?upload=1&voice=<id>`): the Upload section
 * continues the SAME request (retailer, date, token) with the existing discovery. Mocked upload; no network.
 */
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })));

type Outcome = Extract<WorkspaceOutcome, { status: "upload_requested" }>;
const outcome = (over: Partial<Outcome["action"]> = {}): Outcome => ({
  status: "upload_requested",
  transcript: "Aaj ka Sharma General Store ka invoice upload karo.",
  reply: { text: "Main Sharma General Store ka invoice (27 Nov) search kar raha hoon.", lang: "hinglish" },
  retailerHints: ["Sharma General Store"],
  action: {
    id: "ua-0123456789abcdef0123456789abcdef", intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish",
    orgId: "o", userId: "u", conversationId: "c", requestId: "r",
    criteria: { mode: "upload", date: { phrase: "aaj", from: "2026-11-27", to: "2026-11-27", timeZone: "Asia/Kolkata", certainty: "exact" }, retailer: "Sharma General Store", retailerKnown: true, discover: true },
    uploadable: true, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), token: "tok", ...over,
  },
});
let deps: VoiceUploadDeps;
beforeEach(() => {
  sessionStorage.clear();
  deps = { upload: vi.fn<VoiceUploadDeps["upload"]>(), acknowledge: vi.fn<VoiceUploadDeps["acknowledge"]>(async () => ({})), navigate: vi.fn<(h: string) => void>(), say: vi.fn<(t: string, l: "en" | "hi" | "hinglish") => void>(), secure: true };
});
afterEach(() => cleanup());

describe("the Upload section continues a voice request (D-158)", () => {
  it("the request handed over by the assistant opens its discovery here, said once, with the same retailer and day", async () => {
    const o = outcome();
    expect(handOffVoiceUpload(o)).toBe("/?upload=1&voice=ua-0123456789abcdef0123456789abcdef");
    render(<UploadPage doc={null} voice={o.action.id} voiceDeps={deps} />);
    const step = await screen.findByTestId("voice-upload-step");
    expect(step.closest("[data-voice-upload-host]")).toBeTruthy();
    // This test browser has no folder access: the ordinary picker, said plainly; the request is used up.
    expect(step.textContent).toMatch(/folder share nahi kar sakta/);
    expect(sessionStorage.getItem(`voice-upload:${o.action.id}`)).toBeNull();
    expect(deps.upload).not.toHaveBeenCalled();
    // D-159: on the Figma card the card's own Choose File opens the picker; the step only asks.
    expect(step.querySelector("button.primary")).toBeNull();
    expect(screen.getByRole("button", { name: "Choose File" }).closest("[data-upload-card]")).toBeTruthy();
  });

  it("no request in this tab (another tab, reloaded after use): said plainly, nothing searched or uploaded; the ordinary upload stays", async () => {
    render(<UploadPage doc={null} voice="ua-ffffffffffffffffffffffffffffffff" voiceDeps={deps} />);
    expect(await screen.findByText(/no longer available here/)).toBeTruthy();
    expect(screen.queryByTestId("voice-upload-step")).toBeNull();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("an expired or malformed request is never continued", () => {
    const old = outcome({ expiresAt: new Date(Date.now() - 1).toISOString() });
    handOffVoiceUpload(old);
    expect(takeVoiceUpload(old.action.id)).toBeNull();
    sessionStorage.setItem("voice-upload:ua-1", "{not json");
    expect(takeVoiceUpload("ua-1")).toBeNull();
    sessionStorage.setItem("voice-upload:ua-2", JSON.stringify({ ...outcome(), action: { ...outcome().action, id: "ua-other" } }));
    expect(takeVoiceUpload("ua-2")).toBeNull();
  });
});
