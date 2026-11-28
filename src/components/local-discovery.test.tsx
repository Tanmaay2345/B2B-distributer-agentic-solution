// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfFacts } from "@/domain/file-match";
import type { WorkspaceOutcome } from "@/server/service";
import { accountKey, memoryFolderStore, type DirHandle, type FileEntryHandle, type FolderEnv, type FolderStore } from "./folder-access";
import { useVoiceUpload, type VoiceUploadDeps } from "./voice-upload";

/**
 * D-153: finding the asked document in the person's shared folders, with mocked folders, files and PDF reader (no
 * real disk, no network, no paid call). Folder access only by a click; nothing uploaded without a click on a named file.
 */
const NOW = Date.parse("2026-11-27T09:30:00.000Z"); // 15:00 IST
const TODAY = { phrase: "aaj", from: "2026-11-27", to: "2026-11-27", timeZone: "Asia/Kolkata", certainty: "exact" as const };
type Outcome = Extract<WorkspaceOutcome, { status: "upload_requested" }>;
const outcome = (over: Partial<Outcome["action"]> = {}, hints = ["Verma Kirana Store"]): Outcome => ({
  status: "upload_requested",
  transcript: "Aaj ka retailer invoice upload kar do",
  reply: { text: "Main aapke share kiye folders mein retailer invoice dhoondh raha hoon.", lang: "hinglish" },
  retailerHints: hints,
  action: {
    id: "ua-1", intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish",
    orgId: "org-a", userId: "anita", conversationId: "c", requestId: "r", criteria: { mode: "upload", date: TODAY }, uploadable: true,
    issuedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 600_000).toISOString(), token: "tok-1", ...over,
  },
});

const file = (name: string, modified: string, type = name.endsWith(".pdf") ? "application/pdf" : "image/png") => {
  const f = new File([new Uint8Array(500)], name, { type, lastModified: Date.parse(modified) });
  const h: FileEntryHandle = { kind: "file", name, getFile: vi.fn(async () => f) };
  return { f, h };
};
const dir = (name: string, entries: (DirHandle | FileEntryHandle)[], access: PermissionState = "granted"): DirHandle & { requestPermission: ReturnType<typeof vi.fn> } => ({
  kind: "directory",
  name,
  values: async function* () {
    yield* entries;
  },
  queryPermission: vi.fn(async () => access),
  requestPermission: vi.fn(async () => "granted" as PermissionState),
  isSameEntry: async (o: DirHandle) => o.name === name,
});

let store: FolderStore;
let picker: ReturnType<typeof vi.fn>;
let deps: VoiceUploadDeps & { upload: ReturnType<typeof vi.fn<VoiceUploadDeps["upload"]>>; acknowledge: ReturnType<typeof vi.fn<VoiceUploadDeps["acknowledge"]>>; navigate: ReturnType<typeof vi.fn<(h: string) => void>>; say: ReturnType<typeof vi.fn<(t: string, l: "en" | "hi" | "hinglish") => void>> };
let readPdf: ReturnType<typeof vi.fn<(f: File) => Promise<PdfFacts | null>>>;
let api: { begin: (o: Outcome) => void };
function Harness({ d }: { d: VoiceUploadDeps }) {
  const u = useVoiceUpload(d);
  api = { begin: u.begin };
  return (
    <div>
      <span data-testid="phase">{u.state.phase}</span>
      {u.state.phase === "ended" && <span data-testid="message">{u.state.message}</span>}
      {u.element}
    </div>
  );
}
const env = (): FolderEnv => ({ showDirectoryPicker: picker as unknown as FolderEnv["showDirectoryPicker"], store, newId: (() => { let i = 0; return () => `fold-${++i}`; })() });
const phase = () => screen.getByTestId("phase").textContent;

const invoiceToday = file("Invoice_Verma_27-11-2026.pdf", "2026-11-25T10:00:00+05:30");
const oldInvoice = file("Invoice_Raju_10-11-2026.pdf", "2026-11-10T10:00:00+05:30");
const holiday = file("holiday.png", "2026-11-27T08:00:00+05:30");
const aadhaar = file("aadhaar invoice 27-11-2026.pdf", "2026-11-27T08:00:00+05:30");

beforeEach(() => {
  store = memoryFolderStore();
  picker = vi.fn(async () => dir("Downloads", [invoiceToday.h, oldInvoice.h, holiday.h, aadhaar.h]));
  readPdf = vi.fn(async () => null);
  deps = {
    upload: vi.fn<VoiceUploadDeps["upload"]>(async () => ({ batchId: "b-9", status: "extracting", jobId: "job-9" })),
    acknowledge: vi.fn<VoiceUploadDeps["acknowledge"]>(async () => ({})),
    navigate: vi.fn<(h: string) => void>(),
    say: vi.fn<(t: string, l: "en" | "hi" | "hinglish") => void>(),
    now: () => NOW,
    secure: true,
    readPdf,
  };
  Object.defineProperty(deps, "folders", { get: env, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("finding the document in shared folders (D-153)", () => {
  it("no folder shared yet: asks; the click shares Downloads (read-only); one clear match is asked about, never uploaded by itself", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("access"));
    expect(picker).not.toHaveBeenCalled(); // never without a click
    await userEvent.setup().click(screen.getByRole("button", { name: "Share Downloads" }));
    expect(picker).toHaveBeenCalledWith({ id: "kirana-downloads", mode: "read", startIn: "downloads" });
    await waitFor(() => expect(phase()).toBe("confirm"));
    const dialog = screen.getByTestId("voice-upload-step");
    expect(dialog.textContent).toContain("Invoice_Verma_27-11-2026.pdf");
    expect(dialog.textContent).toContain("File ke naam mein date: 27 Nov");
    expect(dialog.textContent).toMatch(/File last modify hui: 25 Nov \(file ki date, invoice ki nahi\)|File last modified: 25 Nov/);
    expect(dialog.textContent).toMatch(/Invoice date: (verified when|document process hote waqt verify hogi)/);
    expect(dialog.textContent).not.toContain("aadhaar"); // sensitive files are never offered
    expect(deps.upload).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Upload this file" }));
    expect(deps.upload).toHaveBeenCalledWith(invoiceToday.f, "tok-1", expect.arrayContaining(["type_words", "filename_date", "retailer_name"]), expect.objectContaining({ how: "found" }), expect.any(Function));
    expect(deps.navigate).toHaveBeenCalledWith("/retailers/documents/b-9?integrate=1&job=job-9");
    expect(await store.list(accountKey("org-a", "anita"))).toHaveLength(1); // remembered for this account
  });

  it("the search report the server gets holds counts only, never a file or folder name", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("access"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Share Downloads" }));
    await waitFor(() => expect(phase()).toBe("confirm"));
    const report = deps.acknowledge.mock.calls.find((c) => c[1] === "search_completed");
    expect(report?.[2]).toEqual({ folders: 1, filesVisited: 4, candidates: 1, decision: "one", truncated: false });
    expect(JSON.stringify(deps.acknowledge.mock.calls)).not.toMatch(/Invoice_Verma|Downloads|holiday|aadhaar/);
  });

  it("several match: the person chooses; nothing can be uploaded before a choice", async () => {
    const second = file("Invoice_Gupta_27-11-2026.pdf", "2026-11-27T12:00:00+05:30");
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [invoiceToday.h, second.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({}, [])));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/Do invoices mile hain/);
    // D-156: choose first (nothing can be chosen before a pick), then an explicit confirmation of that one file.
    const choose = screen.getByRole("button", { name: "Choose this file" }) as HTMLButtonElement;
    expect(choose.disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText(/Invoice_Verma_27-11-2026\.pdf/));
    await user.click(choose);
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/Aapne “Invoice_Verma_27-11-2026\.pdf” chuni.*Kya main ise upload kar doon\?/);
    expect(deps.upload).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Upload this file" }));
    expect(deps.upload).toHaveBeenCalledWith(invoiceToday.f, "tok-1", expect.any(Array), expect.any(Object), expect.any(Function));
    expect(deps.upload).toHaveBeenCalledTimes(1);
  });

  it("nothing found: says so (folders and files searched) and offers the ordinary file picker", async () => {
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [oldInvoice.h, holiday.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("asking"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/nahi mila \(1 folder, 2 files dekhe\)/);
    expect(screen.getByRole("button", { name: "Choose file" })).toBeTruthy();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("'Not this one': nothing found is uploaded; the ordinary picker is offered", async () => {
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [invoiceToday.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    await userEvent.setup().click(screen.getByRole("button", { name: /Not this one/ }));
    expect(phase()).toBe("asking");
    expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "candidate_rejected");
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("a payment invoice can be found but is never uploaded: no upload button, a clear message", async () => {
    const pay = file("payment_receipt_26-11-2026.pdf", "2026-11-26T10:00:00+05:30");
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [pay.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ documentType: "payment_invoice", uploadable: false, criteria: { mode: "find", date: { ...TODAY, phrase: "kal", from: "2026-11-26", to: "2026-11-26", certainty: "assumed_past" } } })));
    await waitFor(() => expect(phase()).toBe("found_only"));
    const dialog = screen.getByTestId("voice-upload-step");
    expect(dialog.textContent).toContain("payment_receipt_26-11-2026.pdf");
    expect(dialog.textContent).toMatch(/abhi process nahi hota/);
    expect(screen.queryByRole("button", { name: /Upload/ })).toBeNull();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("a scanned name, but the PDF's own text (read locally, no OCR) has the invoice and the date", async () => {
    const scan = file("scan_0042.pdf", "2026-11-27T10:00:00+05:30");
    readPdf.mockImplementation(async (f) => (f.name === "scan_0042.pdf" ? { title: null, subject: null, keywords: null, created: null, modified: null, text: "TAX INVOICE Verma Kirana Store Invoice Date: 27/11/2026" } : null));
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Documents", startIn: "documents", sharedAt: "", handle: dir("Documents", [scan.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(readPdf).toHaveBeenCalledWith(scan.f);
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/PDF mein likhi date: 27 Nov|Date written in the PDF: 27 Nov/);
  });

  it("remembered folders are searched at once; 'Stop sharing' forgets one, and the next request asks again", async () => {
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [invoiceToday.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(picker).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Stop sharing" }));
    await waitFor(async () => expect(await store.list(accountKey("org-a", "anita"))).toEqual([]));
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
    act(() => api.begin(outcome({ id: "ua-2", token: "tok-2" })));
    await waitFor(() => expect(phase()).toBe("access"));
  });

  it("access lapsed: asks again on a click (requestPermission), never silently", async () => {
    const lapsed = dir("Downloads", [invoiceToday.h], "prompt");
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: lapsed });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("access"));
    expect(lapsed.requestPermission).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Allow access again" }));
    expect(lapsed.requestPermission).toHaveBeenCalledWith({ mode: "read" });
    await waitFor(() => expect(phase()).toBe("confirm"));
  });

  it("the browser refuses a folder: says so and offers the picker", async () => {
    picker.mockRejectedValueOnce(Object.assign(new Error("blocked"), { name: "SecurityError" }));
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("access"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Share Documents" }));
    await waitFor(() => expect(phase()).toBe("asking"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/permission nahi mili/);
  });

  it("shared folders are this account's only: another user in the same browser is asked to share their own", async () => {
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: dir("Downloads", [invoiceToday.h]) });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ userId: "ravi", id: "ua-r", token: "tok-r" })));
    await waitFor(() => expect(phase()).toBe("access"));
  });

  it("a browser without folder access (Firefox, Safari): the ordinary picker, and no claim of searching", async () => {
    Object.defineProperty(deps, "folders", { get: () => ({ store }), configurable: true });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    expect(phase()).toBe("asking");
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/folder share nahi kar sakta/);
    expect(deps.say.mock.calls.some(([t]) => /dhoondh raha/.test(t))).toBe(false);
  });

  // ---- Retailer invoices only (2026-11-27) ----
  const put = (name: string, entries: (DirHandle | FileEntryHandle)[], startIn: "downloads" | "documents" = "downloads", id = "f1") =>
    store.put(accountKey("org-a", "anita"), { id, name, startIn, sharedAt: "", handle: dir(name, entries) });
  const sharmaAsked = (over: Partial<Outcome["action"]["criteria"]> = {}) => outcome({ criteria: { mode: "upload", date: TODAY, retailer: "Sharma General Store", retailerKnown: true, folder: null, discover: true, ...over } }, ["Sharma General Store", "Gupta Traders"]);

  it("'Aaj ka Sharma General Store ka invoice': Sharma's of today is the one, said as such; Gupta's is not offered as it", async () => {
    const sharma = file("Invoice_Sharma_27-11-2026.pdf", "2026-11-27T10:00:00+05:30");
    const gupta = file("Invoice_Gupta_27-11-2026.pdf", "2026-11-27T11:00:00+05:30");
    await put("Downloads", [gupta.h, sharma.h]);
    render(<Harness d={deps} />);
    act(() => api.begin(sharmaAsked()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(screen.getByTestId("voice-upload-step").textContent).toContain("Mujhe Sharma General Store ka aaj ka ek invoice mila hai: “Invoice_Sharma_27-11-2026.pdf”");
    expect(screen.getByTestId("voice-upload-step").textContent).toContain("Kya main ise upload kar doon?");
    expect(screen.getByTestId("voice-upload-step").textContent).not.toContain("Invoice_Gupta");
  });

  it("two of today: 'Do invoices mile hain. Aap kaunsa upload karna chahenge?'", async () => {
    await put("Downloads", [file("Invoice_Raju_27-11-2026.pdf", "2026-11-27T09:00:00+05:30").h, file("Invoice_Verma_27-11-2026.pdf", "2026-11-27T10:00:00+05:30").h]);
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({}, [])));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(deps.say).toHaveBeenCalledWith("Do invoices mile hain. Aap kaunsa upload karna chahenge?", "hinglish");
  });

  it("only a payment receipt or UPI screenshot came close: explained (retailer sales invoices only), never offered", async () => {
    await put("Downloads", [file("Sharma payment receipt 27-11-2026.pdf", "2026-11-27T10:00:00+05:30").h, file("UPI_Sharma_27-11-2026.png", "2026-11-27T10:00:00+05:30").h]);
    render(<Harness d={deps} />);
    act(() => api.begin(sharmaAsked()));
    await waitFor(() => expect(phase()).toBe("asking"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/payment receipt jaisa lagta hai, retailer sales invoice nahi\. Is workflow mein sirf retailer sales invoices support hote hain/);
    expect(screen.queryByText(/Sharma payment receipt/)).toBeNull();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("'Download folder mein …': only Downloads is searched, although Documents is shared too; not shared yet → asked to share Downloads", async () => {
    const inDocs = file("Invoice_Sharma_27-11-2026.pdf", "2026-11-27T10:00:00+05:30");
    await put("Documents", [inDocs.h], "documents", "f-docs");
    render(<Harness d={deps} />);
    act(() => api.begin(sharmaAsked({ folder: "downloads" })));
    await waitFor(() => expect(phase()).toBe("access"));
    expect(screen.getByRole("button", { name: "Share Downloads" })).toBeTruthy();
    picker.mockResolvedValueOnce(dir("Downloads", []));
    await userEvent.setup().click(screen.getByRole("button", { name: "Share Downloads" }));
    await waitFor(() => expect(phase()).toBe("asking")); // nothing in Downloads: the Documents file was not searched
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/1 folder, 0 files dekhe/);
  });

  it("a retailer order slip is not searched for: the ordinary picker at once, no folder access asked", async () => {
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ documentType: "retailer_order_slip", criteria: { mode: "upload", date: null, discover: false } }, [])));
    expect(phase()).toBe("asking");
    expect(picker).not.toHaveBeenCalled();
  });

  it("paid speech only where it matters: the search, the result and the upload; the confirmation and the picker are shown, not said", async () => {
    await put("Downloads", [invoiceToday.h]);
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Upload this file" }));
    const said = deps.say.mock.calls.map(([t]) => t);
    expect(said).toEqual([
      "Main aapke share kiye folders mein retailer invoice dhoondh raha hoon.",
      expect.stringMatching(/^Mujhe Verma Kirana Store ka aaj ka ek invoice mila hai/),
      "Invoice upload ho gaya. Main ise padh raha hoon; uske baad retailer aur product details verify hongi.",
    ]);
  });

  it("the chosen file's metadata goes with the upload (how and from which kind of folder; never a path)", async () => {
    await put("Downloads", [invoiceToday.h]);
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Upload this file" }));
    expect(deps.upload).toHaveBeenCalledWith(invoiceToday.f, "tok-1", expect.any(Array), { how: "found", folderKind: "downloads", size: 500, type: "application/pdf", lastModified: invoiceToday.f.lastModified }, expect.any(Function));
  });

  it("the file moved or its access expired between finding and confirming: explained, nothing uploaded", async () => {
    const gone = file("Invoice_Verma_27-11-2026.pdf", "2026-11-25T10:00:00+05:30");
    let reads = 0;
    gone.h.getFile = vi.fn(async () => {
      if (++reads > 1) throw Object.assign(new Error("gone"), { name: "NotFoundError" });
      return gone.f;
    });
    await put("Downloads", [gone.h]);
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Upload this file" }));
    expect(screen.getByTestId("message").textContent).toMatch(/could not be read from its folder/);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("'options dikhao': a clear match is still listed with the others for the person to choose", async () => {
    await put("Downloads", [invoiceToday.h, file("Invoice_Raju_26-11-2026.pdf", "2026-11-26T10:00:00+05:30").h]);
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ criteria: { mode: "find", date: TODAY, showOptions: true, discover: true } })));
    await waitFor(() => expect(phase()).toBe("confirm"));
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Choose this file" }) as HTMLButtonElement).disabled).toBe(true);
  });

  // ---- Audit fixes (2026-11-27) ----
  it("access withdrawn while the folder is read: said, the picker offered, never stuck on 'Searching'", async () => {
    const broken: DirHandle = { kind: "directory", name: "Downloads", values: async function* () { throw Object.assign(new Error("revoked"), { name: "NotAllowedError" }); }, queryPermission: async () => "granted" };
    await store.put(accountKey("org-a", "anita"), { id: "f1", name: "Downloads", startIn: "downloads", sharedAt: "", handle: broken });
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("asking"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/permission nahi mili/);
  });

  it("the browser's folder memory is unavailable: the ordinary picker, never a stall", async () => {
    store = { list: async () => Promise.reject(new Error("IndexedDB blocked")), put: async () => {}, remove: async () => {} };
    render(<Harness d={deps} />);
    act(() => api.begin(outcome()));
    await waitFor(() => expect(phase()).toBe("asking"));
    expect(screen.getByTestId("voice-upload-step").textContent).toMatch(/folder share nahi kar sakta/);
  });

  it("'Download folder mein …' but Documents was shared: asked for Downloads again, not told 'denied'", async () => {
    picker.mockResolvedValueOnce(dir("Documents", [invoiceToday.h]));
    render(<Harness d={deps} />);
    act(() => api.begin(outcome({ criteria: { mode: "upload", date: TODAY, folder: "downloads", discover: true } })));
    await waitFor(() => expect(phase()).toBe("access"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Share Documents" }));
    await waitFor(() => expect(deps.acknowledge).toHaveBeenCalledWith("tok-1", "folder_access_granted"));
    expect(phase()).toBe("access");
    expect(screen.getByRole("button", { name: "Share Downloads" })).toBeTruthy();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("D-156: each result shows the match confidence and reasons, the requested date, the retailer identified and every date apart", async () => {
    await put("Downloads", [file("Invoice_Sharma_27-11-2026.pdf", "2026-11-25T10:00:00+05:30").h]);
    render(<Harness d={deps} />);
    act(() => api.begin(sharmaAsked()));
    await waitFor(() => expect(phase()).toBe("confirm"));
    const text = screen.getByTestId("voice-upload-step").textContent ?? "";
    expect(text).toMatch(/Match: zyada bharosa \(naam mein invoice shabd, aapka bataya retailer, record wala retailer, file naam mein date\)/);
    expect(text).toContain("Maangi gayi date: 27 Nov");
    expect(text).toContain("Pehchana gaya retailer: Sharma General Store");
    expect(text).toContain("File ke naam mein date: 27 Nov");
    expect(text).toContain("File last modify hui: 25 Nov (file ki date, invoice ki nahi)");
    expect(text).toContain("Invoice date: document process hote waqt verify hogi");
  });
});

