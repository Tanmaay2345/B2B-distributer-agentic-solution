// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceOutcome } from "@/server/service";
import { useVoiceUpload, type VoiceUploadDeps } from "./voice-upload";

/**
 * D-152: the page's side of a voice upload, with the upload route and the speaker mocked. The picker opens only from
 * the person's own click; cancel and expiry end the action with nothing uploaded; the chosen file goes through the
 * upload route with the action's token, and the page moves on to the Retailer page the server's answer names.
 */
const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const outcome = (over: Partial<Extract<WorkspaceOutcome, { status: "upload_requested" }>["action"]> = {}): Extract<WorkspaceOutcome, { status: "upload_requested" }> => ({
  status: "upload_requested",
  transcript: "Mere computer se retailer invoice upload karo",
  reply: { text: "Apna retailer invoice chuniye.", lang: "hinglish" },
  retailerHints: [],
  action: {
    id: "ua-1",
    intent: "upload_document",
    documentType: "retailer_invoice",
    source: "local_computer",
    action: "request_file_selection",
    language: "hinglish",
    orgId: "org-a",
    userId: "anita",
    conversationId: "c",
    requestId: "r",
    issuedAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 180_000).toISOString(),
    criteria: { mode: "upload", date: null },
    uploadable: true,
    token: "tok-1",
    ...over,
  },
});

type Fn<F extends (...a: never[]) => unknown> = ReturnType<typeof vi.fn<F>>;
let deps: VoiceUploadDeps & { upload: Fn<VoiceUploadDeps["upload"]>; acknowledge: Fn<VoiceUploadDeps["acknowledge"]>; navigate: Fn<(href: string) => void>; say: Fn<(text: string, lang: "en" | "hi" | "hinglish") => void> };
let api: { begin: (o: ReturnType<typeof outcome>) => void; state: () => string };
function Harness({ d }: { d: VoiceUploadDeps }) {
  const u = useVoiceUpload(d);
  api = { begin: u.begin, state: () => u.state.phase };
  return (
    <div>
      <span data-testid="phase">{u.state.phase}</span>
      {u.state.phase === "ended" && <span data-testid="message">{u.state.message}</span>}
      {u.element}
    </div>
  );
}
const file = (name: string, type: string, size = 100) => new File([new Uint8Array(size)], name, { type });
const input = () => document.querySelector("input[data-voice-upload-input]") as HTMLInputElement;
const choose = (f: File) => fireEvent.change(input(), { target: { files: [f] } });

let clicks: number;
beforeEach(() => {
  clicks = 0;
  vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
    if (this.type === "file") clicks++;
  });
  deps = {
    upload: vi.fn<VoiceUploadDeps["upload"]>(async () => ({ batchId: "b-9", status: "extracting", jobId: "job-9" })),
    acknowledge: vi.fn<VoiceUploadDeps["acknowledge"]>(async () => ({})),
    navigate: vi.fn<(href: string) => void>(),
    say: vi.fn<(text: string, lang: "en" | "hi" | "hinglish") => void>(),
    now: () => NOW,
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("voice upload on the page (D-152)", () => {
  it("asks first: the server's action alone never opens the picker; the person's click does", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    expect(screen.getByTestId("voice-upload-step")).toBeTruthy();
    // This test browser has no folder access (like Firefox and Safari): said plainly, and the ordinary picker offered.
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/folder share nahi kar sakta/);
    expect(clicks).toBe(0);
    expect(deps.say).toHaveBeenCalledWith(expect.stringMatching(/folder share nahi kar sakta/), "hinglish");
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    expect(clicks).toBe(1);
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "picker_opened");
    // The picker line is shown, not said (2026-11-27: no paid speech for a step the person just did themself).
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/document selector/);
    expect(deps.say.mock.calls.some(([t]) => /document selector/.test(String(t)))).toBe(false);
  });

  it("a valid file goes through the upload route with the action's token, then to the job's Retailer page", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    const f = file("invoice.png", "image/png");
    await act(async () => choose(f));
    expect(deps.upload).toHaveBeenCalledWith(f, "tok-1", undefined, { how: "picked", folderKind: null, size: f.size, type: "image/png", lastModified: f.lastModified }, expect.any(Function));
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "file_selected");
    expect(deps.navigate).toHaveBeenCalledWith("/retailers/documents/b-9?integrate=1&job=job-9");
    expect(screen.getByTestId("message").textContent).toMatch(/upload ho gaya/);
  });

  it("cancel in the dialog, or in the picker: the action ends, nothing is uploaded", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "cancelled");
    expect(screen.getByTestId("message").textContent).toMatch(/cancel/i);
    expect(deps.upload).not.toHaveBeenCalled();

    act(() => api.begin(outcome({ id: "ua-2", token: "tok-2" })));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    act(() => void input().dispatchEvent(new Event("cancel")));
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-2", "cancelled");
    expect(deps.upload).not.toHaveBeenCalled();
    expect(screen.queryByTestId("voice-upload-step")).toBeNull();
  });

  it("nobody chooses a file before the action expires: it times out, nothing is uploaded", () => {
    vi.useFakeTimers();
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ expiresAt: new Date(NOW + 5_000).toISOString() })));
    act(() => void vi.advanceTimersByTime(5_001));
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "timed_out");
    expect(screen.getByTestId("phase").textContent).toBe("ended");
    expect(screen.getByTestId("message").textContent).toMatch(/intezaar band/);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("an invalid file format is refused before anything is sent", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("notes.txt", "text/plain")));
    expect(deps.upload).not.toHaveBeenCalled();
    expect(screen.getByTestId("phase").textContent).toBe("ended");
  });

  it("an upload failure is explained and nothing moves on", async () => {
    deps.upload.mockRejectedValueOnce(Object.assign(new Error("The server is busy."), { code: "SERVICE_UNAVAILABLE", message: "The server is busy." }));
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("invoice.pdf", "application/pdf")));
    expect(screen.getByTestId("message").textContent).toBe("Upload nahi ho paya: The server is busy.");
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  it("a duplicate opens the existing document instead of processing it again", async () => {
    deps.upload.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "DUPLICATE_DOCUMENT", details: { batchId: "b-old" } }));
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("invoice.png", "image/png")));
    expect(deps.navigate).toHaveBeenCalledWith("/retailers/documents/b-old?integrate=1&existing=duplicate");
    expect(screen.getByTestId("message").textContent).toMatch(/pehle hi upload/);
    // Not said here: the existing document's page says its own notice once (D-149).
    expect(deps.say.mock.calls.some(([t]) => /pehle hi upload/.test(String(t)))).toBe(false);
  });

  it("reading refused after the upload: says so and opens the stored document", async () => {
    deps.upload.mockResolvedValueOnce({ batchId: "b-5", status: "uploaded", readRefused: { code: "RATE_LIMITED", message: "Today's reading limit is reached." } });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("invoice.png", "image/png")));
    expect(screen.getByTestId("message").textContent).toMatch(/padhna shuru nahi ho saka: Today's reading limit is reached/);
    expect(deps.navigate).toHaveBeenCalledWith("/retailers/documents/b-5?integrate=1");
  });

  it("a second file chosen while the first is being sent is ignored; the expiry no longer applies once a file is chosen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release!: () => void;
    deps.upload.mockImplementationOnce(() => new Promise((r) => (release = () => r({ batchId: "b-1", status: "extracting", jobId: "j-1" }))));
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ expiresAt: new Date(NOW + 5_000).toISOString() })));
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("a.png", "image/png")));
    await act(async () => choose(file("b.png", "image/png")));
    act(() => void vi.advanceTimersByTime(10_000));
    expect(deps.acknowledge).not.toHaveBeenCalledWith("tok-1", "timed_out");
    await act(async () => release());
    expect(deps.upload).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith("/retailers/documents/b-1?integrate=1&job=j-1");
  });

  it("the same action said twice is one request; only one file is ever sent for it", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    act(() => api.begin(outcome()));
    expect(deps.say).toHaveBeenCalledTimes(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose file" }));
    await act(async () => choose(file("invoice.png", "image/png")));
    await act(async () => choose(file("other.png", "image/png")));
    expect(deps.upload).toHaveBeenCalledTimes(1);
  });
});
