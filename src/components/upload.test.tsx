// @vitest-environment jsdom
import { integrateHref } from "./opening";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BatchStatus } from "@/domain/types";
import { checkFile, MAX_IMAGE_BYTES, MAX_PDF_BYTES, MAX_UPLOAD_BYTES, PLATFORM_BODY_LIMIT_BYTES, tooLargeMessage } from "@/domain/upload";
import { ApiError } from "./api";
import { UploadPanel, type DocumentStatus, type UploadDeps } from "./upload";

afterEach(cleanup);

const file = (name: string, type: string, size = 1000) => new File([new Uint8Array(size)], name, { type });
const doc = (status: BatchStatus, over: Partial<DocumentStatus["batch"]> = {}, canRetryExtraction = false): DocumentStatus => ({
  batch: { id: "b1", status, document: { originalName: "slip.jpg", sizeBytes: 2048 }, extraction: null, edits: [], ...over },
  canRetryExtraction,
});

/** Deps whose answers the test scripts; status() returns the queued states in order, then repeats the last. */
function fakeDeps(statuses: DocumentStatus[] = [doc("in_review")]) {
  const queue = [...statuses];
  const deps = {
    upload: vi.fn<UploadDeps["upload"]>(async () => ({ batchId: "b1", status: "uploaded" })),
    status: vi.fn<UploadDeps["status"]>(async () => (queue.length > 1 ? queue.shift()! : queue[0])),
    read: vi.fn<UploadDeps["read"]>(async () => ({})),
    manual: vi.fn<UploadDeps["manual"]>(async () => ({})),
  };
  return deps;
}

function setup(deps: UploadDeps, props: Partial<Parameters<typeof UploadPanel>[0]> = {}) {
  const onUploaded = vi.fn();
  render(<UploadPanel deps={deps} pollMs={15} onUploaded={onUploaded} {...props} />);
  const input = document.getElementById("file") as HTMLInputElement;
  return { onUploaded, input, user: userEvent.setup({ applyAccept: false }) };
}

describe("client-side file check (mirrors the backend limits)", () => {
  it("accepts the backend's types and limits, by declared type or by extension", () => {
    expect(checkFile({ name: "a.jpg", type: "image/jpeg", size: MAX_IMAGE_BYTES })).toEqual({ ok: true, kind: "photo" });
    expect(checkFile({ name: "a.pdf", type: "application/pdf", size: MAX_PDF_BYTES })).toEqual({ ok: true, kind: "PDF" });
    expect(checkFile({ name: "scan.PDF", type: "", size: 10 })).toEqual({ ok: true, kind: "PDF" });
  });

  it("refuses other types, HEIC, empty and oversized files with the reason", () => {
    expect(checkFile({ name: "a.txt", type: "text/plain", size: 10 })).toMatchObject({ ok: false, code: "UNSUPPORTED_TYPE" });
    expect(checkFile({ name: "IMG_1.HEIC", type: "image/heic", size: 10 })).toMatchObject({ ok: false, message: expect.stringContaining("JPEG") });
    expect(checkFile({ name: "a.png", type: "image/png", size: 0 })).toMatchObject({ ok: false, code: "EMPTY_FILE" });
    expect(checkFile({ name: "a.png", type: "image/png", size: MAX_IMAGE_BYTES + 1 })).toMatchObject({ ok: false, code: "FILE_TOO_LARGE" });
    expect(checkFile({ name: "a.pdf", type: "application/pdf", size: MAX_PDF_BYTES + 1 })).toMatchObject({ ok: false, code: "FILE_TOO_LARGE", message: expect.stringContaining("limit is 4 MB per document") });
  });

  it("one 4 MB limit for photos and PDFs that stays under Vercel's 4.5 MB request limit (D-057)", () => {
    expect(MAX_IMAGE_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_PDF_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_UPLOAD_BYTES + 64 * 1024).toBeLessThan(PLATFORM_BODY_LIMIT_BYTES); // file + multipart framing
    const pdf = checkFile({ name: "scan.pdf", type: "application/pdf", size: 6.2 * 1024 * 1024 });
    expect(pdf).toEqual({ ok: false, code: "FILE_TOO_LARGE", message: "This file is 6.2 MB; the limit is 4 MB per document. Scan it again at 150 dpi or in black and white, or split it into one file per salesperson-day. Nothing was uploaded." });
    expect(checkFile({ name: "slip.jpg", type: "image/jpeg", size: 5 * 1024 * 1024 })).toMatchObject({ message: expect.stringMatching(/^This file is 5\.0 MB; the limit is 4 MB per document\. Take the photo again at a lower resolution/) });
    expect(tooLargeMessage(null, null)).toMatch(/^This file is larger than 4 MB; the limit is 4 MB per document\..*Nothing was uploaded\.$/);
  });
});

describe("upload screen", () => {
  it("starts empty with a drop area and a file button", () => {
    setup(fakeDeps());
    expect(screen.getByRole("heading", { name: "Upload document" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose file" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
  });

  it("rejects an unsupported or oversized file before sending anything", async () => {
    const deps = fakeDeps();
    const { input, user } = setup(deps);
    await user.upload(input, file("notes.txt", "text/plain"));
    expect(screen.getByRole("alert").textContent).toContain("notes.txt: Only JPEG, PNG or WEBP photos and PDF scans");
    await user.upload(input, file("big.jpg", "image/jpeg", MAX_IMAGE_BYTES + 1));
    expect(screen.getByRole("alert").textContent).toContain("the limit is 4 MB per document");
    expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("shows the selected file, uploads it once even when clicked repeatedly, then reports it stored and NOT read (uploads do not start reading)", async () => {
    let finish!: (v: unknown) => void;
    const deps = fakeDeps([doc("uploaded")]);
    deps.upload.mockImplementation(() => new Promise((r) => (finish = r)));
    const { input, user, onUploaded } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg", 2048));
    expect(screen.getByText("slip.jpg")).toBeTruthy();
    expect(screen.getByText("2 KB")).toBeTruthy();

    const upload = screen.getByRole("button", { name: "Upload" });
    fireEvent.click(upload);
    fireEvent.click(upload);
    fireEvent.click(upload);
    expect(deps.upload).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "Uploading…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Uploading… do not close this page/)).toBeTruthy();
    expect(deps.upload.mock.calls[0][0].name).toBe("slip.jpg");

    finish({ batchId: "b1", status: "uploaded" });
    await screen.findByText(/The document is stored\. It has not been read yet/);
    expect(screen.queryByText(/Reading the document/)).toBeNull(); // no reading was started
    expect(screen.queryByText(/Ready for review/)).toBeNull();
    expect(onUploaded).toHaveBeenCalledWith("b1");
    expect(screen.getByRole("link", { name: "Open in Retailers" }).getAttribute("href")).toBe("/retailers/documents/b1");
    expect(screen.getByRole("button", { name: "Upload another document" })).toBeTruthy();
    expect(deps.read).not.toHaveBeenCalled(); // nothing asks the server to read it
    const polls = deps.status.mock.calls.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(deps.status.mock.calls.length).toBe(polls); // no polling: an uploaded document is not being read
  });

  it("accepts a dropped file", async () => {
    const deps = fakeDeps();
    setup(deps);
    const zone = screen.getByText(/Drag a salesperson/).closest(".dropzone")!;
    fireEvent.drop(zone, { dataTransfer: { files: [file("slip.png", "image/png")] } });
    expect(await screen.findByRole("button", { name: "Upload" })).toBeTruthy();
    expect(screen.getByText("slip.png")).toBeTruthy();
  });

  it("reports a network failure and uploads again on Try again", async () => {
    const deps = fakeDeps();
    deps.upload.mockRejectedValueOnce(new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry."));
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Upload failed.");
    expect(alert.textContent).toContain("may or may not have been saved");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/Ready for review/);
    expect(deps.upload).toHaveBeenCalledTimes(2);
  });

  it("shows real upload progress from the request", async () => {
    const deps = fakeDeps();
    let release!: () => void;
    deps.upload.mockImplementationOnce(async (_f, onProgress) => {
      onProgress?.(0.42);
      await new Promise<void>((r) => (release = r));
      return { batchId: "b1", status: "uploaded" };
    });
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await screen.findByText(/Uploading… 42% sent/);
    release();
    await screen.findByText(/Ready for review/);
  });

  it("after an unanswered attempt, follows the stored copy when the retry reports it as a duplicate (no second document)", async () => {
    const deps = fakeDeps();
    deps.upload
      .mockRejectedValueOnce(new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry."))
      .mockRejectedValueOnce(new ApiError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: "b1" }));
    const { input, user, onUploaded } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await screen.findByText("Upload failed.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/server already had this exact file/);
    await screen.findByText(/Ready for review/);
    expect(onUploaded).toHaveBeenLastCalledWith("b1");
    expect(deps.status).toHaveBeenCalledWith("b1");
  });

  it("on the Upload page a duplicate goes on to the existing document's Retailer page (2026-11-16 regression): no read, no second document", async () => {
    const deps = fakeDeps();
    deps.upload.mockRejectedValueOnce(new ApiError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: "old-7" }));
    const onExisting = vi.fn();
    const onReadingStarted = vi.fn();
    const { input, user, onUploaded } = setup(deps, { onExisting, onReadingStarted });
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() => expect(onExisting).toHaveBeenCalledWith("old-7", "duplicate"));
    expect(onUploaded).not.toHaveBeenCalled();
    expect(onReadingStarted).not.toHaveBeenCalled();
    expect(deps.read).not.toHaveBeenCalled();
    expect(integrateHref("old-7", null, "duplicate")).toBe("/retailers/documents/old-7?integrate=1&existing=duplicate");
  });

  it("a duplicate file follows the existing document: nothing is read or added again, and no retry is offered", async () => {
    const deps = fakeDeps();
    deps.upload.mockRejectedValueOnce(new ApiError("DUPLICATE_DOCUMENT", "This exact document has already been uploaded.", { batchId: "old-1" }));
    deps.status.mockResolvedValue(doc("in_review"));
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByText("This document is already here.")).toBeTruthy();
    expect((await screen.findByRole("link", { name: "Open in Retailers" })).getAttribute("href")).toBe("/retailers/documents/old-1");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(deps.read).not.toHaveBeenCalled();
  });

  it("moves on as soon as the server has started reading the upload (D-083)", async () => {
    const deps = fakeDeps();
    deps.upload.mockResolvedValueOnce({ batchId: "b9", status: "extracting" });
    const onReadingStarted = vi.fn();
    const { input, user } = setup(deps, { onReadingStarted });
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() => expect(onReadingStarted).toHaveBeenCalledWith("b9", null));
    expect(deps.read).not.toHaveBeenCalled(); // no click, and no second read
  });

  it("hands the job id to the Retailer page with the document id (2026-11-15)", async () => {
    const deps = fakeDeps();
    deps.upload.mockResolvedValueOnce({ batchId: "b10", status: "extracting", jobId: "job-81" });
    const onReadingStarted = vi.fn();
    const { input, user } = setup(deps, { onReadingStarted });
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await waitFor(() => expect(onReadingStarted).toHaveBeenCalledWith("b10", "job-81"));
    expect(integrateHref("b10", "job-81")).toBe("/retailers/documents/b10?integrate=1&job=job-81");
    expect(integrateHref("b10")).toBe("/retailers/documents/b10?integrate=1");
  });

  it("at the reading limit it says so with when to retry, never a success, and leaves manual entry open", async () => {
    const deps = fakeDeps();
    deps.upload.mockRejectedValueOnce(new ApiError("RATE_LIMITED", "The demo reading limit has been reached, so this document was not read. Try again in about 3 hours.", { retryAt: "2026-11-05T13:00:00.000Z" }));
    const { input, user, onUploaded } = setup(deps, { onReadingStarted: vi.fn() });
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Try again in about 3 hours");
    expect(alert.textContent).not.toMatch(/Upload successful|Done/);
    expect(onUploaded).not.toHaveBeenCalled();

    const retried = fakeDeps([doc("uploaded")]);
    retried.upload.mockResolvedValueOnce({ batchId: "b2", status: "uploaded", readRefused: { code: "SERVICE_UNAVAILABLE", message: "Automatic reading is temporarily unavailable, so this document was not read." } });
    cleanup();
    const second = setup(retried);
    await second.user.upload(second.input, file("slip.jpg", "image/jpeg"));
    await second.user.click(screen.getByRole("button", { name: "Upload" }));
    expect((await screen.findByRole("alert")).textContent).toContain("temporarily unavailable");
    expect(screen.getByRole("button", { name: "Enter manually instead" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read document" })).toBeTruthy(); // try again, no typing
  });

  it("when reading is refused the file stays stored and the reason is shown with manual entry", async () => {
    const deps = fakeDeps();
    deps.upload.mockResolvedValueOnce({ batchId: "b9", status: "uploaded", readRefused: { code: "FEATURE_DISABLED", message: "Automatic reading is not available here." } });
    deps.status.mockResolvedValue(doc("uploaded"));
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Automatic reading is not available here.");
    expect(screen.getByRole("button", { name: "Enter manually instead" })).toBeTruthy();
  });

  it("shows the backend's refusal of a file whose bytes are not a supported type", async () => {
    const deps = fakeDeps();
    deps.upload.mockRejectedValueOnce(new ApiError("UNSUPPORTED_TYPE", "Only JPEG, PNG, WEBP photos and PDF scans are supported."));
    const { input, user } = setup(deps);
    await user.upload(input, file("renamed.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Only JPEG, PNG, WEBP photos and PDF scans are supported.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("does not claim success when the server's reply has no document id", async () => {
    const deps = fakeDeps();
    deps.upload.mockResolvedValueOnce({ unexpected: true });
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be understood");
    expect(deps.status).not.toHaveBeenCalled();
  });

  it("shows why reading failed and recovers through Retry reading or manual entry", async () => {
    const failed = doc("extraction_failed", { extraction: { error: "No extraction provider is configured.", demo: false, provider: "disabled" } }, true);
    const deps = fakeDeps([failed]);
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect((await screen.findByText(/could not be read/)).textContent).toContain("could not be read");
    expect(screen.getByText(/No extraction provider is configured/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open review" })).toBeNull();

    deps.status.mockResolvedValue(doc("in_review", { edits: [{ action: "manual_entry_started" }] }));
    await user.click(screen.getByRole("button", { name: "Enter manually instead" }));
    expect(deps.manual).toHaveBeenCalledWith("b1");
    await screen.findByText(/Ready for review/);
    expect(screen.getByText(/Manual entry/)).toBeTruthy();
  });

  it("while reading, says a busy service will be reported; when Gemini is busy it shows why, stops polling and offers retry or manual entry", async () => {
    const busy = "Gemini is temporarily unavailable (503): the model is busy at Google (high demand). Nothing was read. Retry in a few minutes, or enter the order manually.";
    const deps = fakeDeps([doc("extracting"), doc("extraction_failed", { extraction: { error: busy, demo: false, provider: "gemini" } }, true)]);
    setup(deps, { initialBatchId: "b1" });
    expect((await screen.findByText(/Reading the document/)).textContent).toMatch(/If the reading service is busy, this page says so and you can retry or enter the order manually/);
    expect((await screen.findByText(/busy at Google \(high demand\)/)).textContent).toContain("Nothing was read");
    expect(screen.getByText(/could not be read/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry reading" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enter manually instead" })).toBeTruthy();
    const polls = deps.status.mock.calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(deps.status.mock.calls.length).toBe(polls); // a failed reading is final: no more polling, nothing hangs
  });

  it("retries reading through the backend", async () => {
    const deps = fakeDeps([doc("extraction_failed", { extraction: { error: "Timed out.", demo: false, provider: "gemini" } }, true)]);
    const { input, user } = setup(deps);
    await user.upload(input, file("slip.jpg", "image/jpeg"));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await screen.findByText(/Timed out/);
    deps.status.mockResolvedValue(doc("extracting"));
    await user.click(screen.getByRole("button", { name: "Retry reading" }));
    expect(deps.read).toHaveBeenCalledWith("b1", { allowPaid: false });
    await screen.findByText(/Reading the document/);
  });

  it("keeps the document when a status check fails, and checks again on request", async () => {
    const deps = fakeDeps();
    deps.status.mockRejectedValueOnce(new ApiError("INTERNAL", "Something went wrong. Please retry."));
    setup(deps, { initialBatchId: "b1", pollMs: 60_000 });
    expect((await screen.findByRole("alert")).textContent).toContain("Could not get the current status");
    await userEvent.setup().click(screen.getByRole("button", { name: "Check status again" }));
    await screen.findByText(/Ready for review/);
  });

  it("resumes tracking a document after a reload", async () => {
    const deps = fakeDeps([doc("extracting"), doc("in_review")]);
    setup(deps, { initialBatchId: "b1" });
    await screen.findByText(/Reading the document/);
    await screen.findByText(/Ready for review/);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(deps.status).toHaveBeenCalledWith("b1");
  });

  it("moves on to the conversation when reading finishes while watched — not when an already-read document is reopened (D-075)", async () => {
    const onReadDone = vi.fn();
    setup(fakeDeps([doc("extracting"), doc("in_review")]), { initialBatchId: "b1", onReadDone });
    await screen.findByText(/Ready for review/);
    await waitFor(() => expect(onReadDone).toHaveBeenCalledWith("b1"));
    expect(onReadDone).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Talk to the assistant" }).getAttribute("href")).toBe("/assistant/documents/b1");
    cleanup();
    const again = vi.fn();
    setup(fakeDeps([doc("in_review")]), { initialBatchId: "b1", onReadDone: again });
    await screen.findByText(/Ready for review/);
    expect(again).not.toHaveBeenCalled();
  });

  it("never offers to open a cancelled document for review", async () => {
    setup(fakeDeps([doc("cancelled")]), { initialBatchId: "b1" });
    await screen.findByText(/This upload was cancelled/);
    expect(screen.queryByRole("link", { name: "Open review" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload another document" })).toBeTruthy());
  });

  it("keeps a newly chosen file when the page's URL catches up after 'Upload another document'", async () => {
    const deps = fakeDeps([doc("in_review")]);
    const onUploaded = vi.fn();
    const { rerender } = render(<UploadPanel deps={deps} pollMs={15} initialBatchId="b1" onUploaded={onUploaded} />);
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Upload another document" }));
    expect(onUploaded).toHaveBeenLastCalledWith(null);
    await user.upload(document.getElementById("file") as HTMLInputElement, file("next.jpg", "image/jpeg"));
    rerender(<UploadPanel deps={deps} pollMs={15} initialBatchId={null} onUploaded={onUploaded} />); // the URL update lands late
    expect(screen.getByText("next.jpg")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upload" })).toBeTruthy();
  });

  it("leaves a tracked document when the user navigates to a fresh upload page", async () => {
    const deps = fakeDeps([doc("in_review")]);
    const { rerender } = render(<UploadPanel deps={deps} pollMs={15} initialBatchId="b1" />);
    await screen.findByText(/Ready for review/);
    rerender(<UploadPanel deps={deps} pollMs={15} initialBatchId={null} />);
    expect(screen.queryByText(/Ready for review/)).toBeNull();
    expect(screen.getByRole("button", { name: "Choose file" })).toBeTruthy();
  });
});

describe("Read document (explicit, after upload)", () => {
  it("reads only when asked: one request even for a double click, then follows the backend to Ready for review", async () => {
    const deps = fakeDeps([doc("uploaded")]);
    let finish!: (v: unknown) => void;
    deps.read.mockImplementation(() => new Promise((r) => (finish = r)));
    setup(deps, { initialBatchId: "b1" });
    const button = await screen.findByRole("button", { name: "Read document" });
    expect(deps.read).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(deps.read).toHaveBeenCalledWith("b1", { allowPaid: false });
    deps.status.mockResolvedValueOnce(doc("extracting")).mockResolvedValue(doc("in_review", { extraction: { demo: true, provider: "synthetic", error: null } }));
    finish({ started: true });
    await screen.findByText(/Reading the document/);
    await screen.findByText(/Ready for review/, {}, { timeout: 2000 });
    expect(screen.getByText(/Test data: the values are this synthetic slip/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Retailers" }).getAttribute("href")).toBe("/retailers/documents/b1");
    expect(deps.read).toHaveBeenCalledTimes(1);
  });

  it("asks before using a paid reader; 'Don't read' sends nothing more, confirming sends allowPaid", async () => {
    const deps = fakeDeps([doc("uploaded")]);
    deps.read.mockRejectedValueOnce(new ApiError("PAID_CONFIRMATION_REQUIRED", "Reading this document sends it to a paid external service (gemini). Confirm before it is read."));
    const { user } = setup(deps, { initialBatchId: "b1" });
    await user.click(await screen.findByRole("button", { name: "Read document" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("paid external service (gemini)");
    expect(screen.queryByRole("alert", { name: /Could not get/ })).toBeNull(); // asked, not shown as an error
    await user.click(screen.getByRole("button", { name: "Don't read" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deps.read).toHaveBeenCalledTimes(1);

    deps.read.mockRejectedValueOnce(new ApiError("PAID_CONFIRMATION_REQUIRED", "Reading this document sends it to a paid external service (gemini). Confirm before it is read."));
    await user.click(screen.getByRole("button", { name: "Read document" }));
    await user.click(await screen.findByRole("button", { name: "Read with paid service" }));
    expect(deps.read).toHaveBeenLastCalledWith("b1", { allowPaid: true });
    expect(deps.read).toHaveBeenCalledTimes(3);
  });
});
