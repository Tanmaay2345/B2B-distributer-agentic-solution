// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTaskView } from "@/server/agent/orchestrator";
import { AgentPanel, DEFAULT_REQUEST } from "./agent-panel";

/** The panel only shows what the server returns, and asks before anything consequential. */

const base = (over: Partial<AgentTaskView>): AgentTaskView =>
  ({
    id: "t1",
    orgId: "o",
    createdBy: "u",
    createdAt: "2026-10-22T05:00:00Z",
    updatedAt: "2026-10-22T05:00:00Z",
    revision: 3,
    kind: "process_documents",
    state: "awaiting_plan_confirmation",
    input: { text: DEFAULT_REQUEST, transcriptionId: null, via: "text_command" },
    scope: { day: "2026-10-22", timezone: "Asia/Kolkata", includeEarlier: false },
    documents: [
      { batchId: "b1", name: "s02.png", uploadedAt: "", batchStatus: "uploaded", status: "pending", needsReading: true, revision: 0, retailers: [], blocking: [], warnings: [], message: null, orderIds: [] },
    ],
    pending: { kind: "plan", steps: ["Read 1 document(s) (s02.png) with the synthetic reader (offline, no cost).", "Show the draft orders — one per retailer"], needsExtraction: ["s02.png"], paidExtraction: false, extractionEnabled: true, documents: [{ batchId: "b1", name: "s02.png", uploadedAt: "", batchStatus: "uploaded", action: "read", note: "will be read with the synthetic reader (offline, no cost)" }] },
    skipped: [],
    log: [],
    outcome: null,
    label: "Waiting for you to confirm the plan",
    interrupted: false,
    ...over,
  }) as AgentTaskView;

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply[]>;
let calls: { url: string; body: Record<string, unknown> | null }[];

beforeEach(() => {
  calls = [];
  replies = { "/api/agent/tasks": [{ body: { ok: true, data: { tasks: [] } } }] };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null });
    const queue = replies[`${init?.method ?? "GET"} ${url}`] ?? replies[url];
    const r = queue?.shift();
    if (!r) throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const ok = (data: unknown): Reply => ({ body: { ok: true, data } });

describe("agent panel", () => {
  it("starts a task and shows the plan before anything is done", async () => {
    replies["POST /api/commands"] = [ok({ status: "agent_task", transcript: DEFAULT_REQUEST, transcriptionId: null })];
    replies["POST /api/agent/tasks"] = [ok(base({}))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(screen.getByRole("button", { name: "Process today's documents" }));
    expect(await screen.findByText("Plan — nothing has been done yet. Choose the documents to process:")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Waiting for you to confirm the plan");
    expect(screen.getByText("To do")).toBeTruthy();
    const startCall = calls.find((c) => c.url === "/api/agent/tasks" && c.body)!;
    expect(startCall.body).toMatchObject({ text: DEFAULT_REQUEST });
    expect(String(startCall.body!.requestId)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("sends the task revision with the plan confirmation and paid reading only when ticked", async () => {
    replies["GET /api/agent/tasks"] = [ok({ tasks: [base({ pending: { kind: "plan", steps: ["Read … PAID external service"], needsExtraction: ["x"], paidExtraction: true, extractionEnabled: true, documents: [{ batchId: "b1", name: "x", uploadedAt: "", batchStatus: "uploaded", action: "read", note: "PAID" }] } })] })];
    replies["POST /api/agent/tasks/t1/plan"] = [ok(base({ state: "executing", pending: null, label: "Working" }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(await screen.findByRole("button", { name: "Process 1 document(s)" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1/plan")).toBe(true));
    expect(calls.find((c) => c.url === "/api/agent/tasks/t1/plan")!.body).toMatchObject({ revision: 3, allowPaidExtraction: false, batchIds: ["b1"] });
  });

  it("a quantity must be typed when it may be misheard; Apply sends exactly that number", async () => {
    const change = base({
      state: "awaiting_change_confirmation",
      label: "Waiting for you to confirm a change",
      pending: { kind: "change", batchId: "b1", proposalId: "p1", issueKey: "k", question: 'Change the quantity of "Parle-G 70g" for Gupta Kirana from missing to "12"?', reasons: [], valueCheck: { field: "quantity", value: "12", before: null, mustRetype: true }, error: null },
    });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [change] })];
    replies["POST /api/agent/tasks/t1/change"] = [ok(base({ state: "awaiting_approval", pending: { kind: "approval", documents: [{ batchId: "b1", name: "s02.png", revision: 5, retailers: ["Gupta Kirana"] }] } }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    const apply = await screen.findByRole("button", { name: "Apply change" });
    expect(apply.hasAttribute("disabled")).toBe(true);
    await user.type(screen.getByLabelText("Type the quantity to confirm it:"), "12");
    await user.click(apply);
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1/change")).toBe(true));
    expect(calls.find((c) => c.url === "/api/agent/tasks/t1/change")!.body).toMatchObject({ revision: 3, decision: "confirm", confirmedValue: "12" });
  });

  it("approval needs an explicit confirmation listing the documents; only then is the request sent", async () => {
    const waiting = base({
      state: "awaiting_approval",
      label: "Waiting for your approval",
      pending: { kind: "approval", documents: [{ batchId: "b1", name: "s02.png", revision: 5, retailers: ["Annapurna Stores", "Raju General Store", "New Bharat Kirana"] }] },
    });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [waiting] })];
    replies["POST /api/agent/tasks/t1/approve"] = [
      ok(base({ state: "completed", pending: null, label: "Completed", outcome: { summary: "Approved: 1 document(s).", approved: ["s02.png: 3 draft order(s) created, one per retailer."], manualReview: [], failed: [] } })),
    ];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(await screen.findByRole("button", { name: "Create draft orders for 1 document(s)" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Create draft orders for s02.png (3 retailers)?");
    expect(dialog.textContent).toContain("retailers are never combined");
    expect(calls.some((c) => c.url.endsWith("/approve"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Create draft orders" }));
    expect(await screen.findByText("Approved: 1 document(s).")).toBeTruthy();
    expect(calls.find((c) => c.url.endsWith("/approve"))!.body).toMatchObject({ revision: 3, documents: [{ batchId: "b1", revision: 5 }] });
  });

  it("a refused request shows the server's reason and reloads the task; no success is shown", async () => {
    replies["GET /api/agent/tasks"] = [ok({ tasks: [base({})] })];
    replies["POST /api/agent/tasks/t1/plan"] = [{ status: 409, body: { ok: false, error: { code: "STALE_REVISION", message: "The task changed since you loaded it. Reload it." } } }];
    replies["GET /api/agent/tasks/t1"] = [ok(base({ revision: 4 }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(await screen.findByRole("button", { name: "Process 1 document(s)" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The task changed since you loaded it.");
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1")).toBe(true));
    expect(screen.queryByText(/Completed/)).toBeNull();
  });

  it("an interrupted task offers Retry, not Cancel", async () => {
    replies["GET /api/agent/tasks"] = [ok({ tasks: [base({ state: "executing", pending: null, interrupted: true, label: "Interrupted — retry to continue" })] })];
    render(<AgentPanel />);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
  });
});

describe("cancellation while the server is working", () => {
  it("shows 'Cancelling…' from the server and then the server's final outcome, never its own guess", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const working = base({ state: "executing", pending: null, cancelRequested: { at: "2026-10-22T05:01:00Z", by: "u" }, label: "Cancelling — the current step finishes, then the task stops" });
      replies["GET /api/agent/tasks"] = [ok({ tasks: [working] })];
      replies["GET /api/agent/tasks/t1"] = [
        ok(working),
        ok(base({ state: "cancelled", pending: null, label: "Cancelled", outcome: { summary: "Cancelled. Completed before stopping: s02.png: read (now in review).", approved: [], manualReview: [], failed: [] } })),
      ];
      render(<AgentPanel />);
      expect((await screen.findByRole("status")).textContent).toContain("Cancelling — the current step finishes");
      expect(screen.queryByText(/Completed before stopping/)).toBeNull();
      await vi.advanceTimersByTimeAsync(4100);
      expect(await screen.findByText("Cancelled. Completed before stopping: s02.png: read (now in review).")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Phase 2 controls", () => {
  const doc = (over: Record<string, unknown>) => ({ batchId: "b1", name: "s01.png", uploadedAt: "", batchStatus: "in_review", status: "ready", needsReading: false, revision: 4, retailers: [], blocking: [], warnings: [], message: null, orderIds: [], done: [], ...over });

  it("the plan lists documents with checkboxes; only the chosen ones are sent; finished ones cannot be chosen", async () => {
    const plan = base({
      pending: {
        kind: "plan",
        steps: ["…"],
        needsExtraction: [],
        paidExtraction: false,
        extractionEnabled: true,
        documents: [
          { batchId: "b1", name: "s01.png", uploadedAt: "", batchStatus: "uploaded", action: "read", note: "will be read" },
          { batchId: "b2", name: "s02.png", uploadedAt: "", batchStatus: "in_review", action: "check", note: "already read; will be checked" },
          { batchId: "b3", name: "s03.png", uploadedAt: "", batchStatus: "populated", action: "skip", note: "Already has draft orders" },
        ],
      },
    });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [plan] })];
    replies["POST /api/agent/tasks/t1/plan"] = [ok(base({ state: "executing", pending: null, label: "Working" }))];
    replies["GET /api/agent/tasks/t1"] = [ok(base({ state: "executing", pending: null, label: "Working" }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    const skip = await screen.findByLabelText(/s03\.png — Already has draft orders/);
    expect((skip as HTMLInputElement).disabled).toBe(true);
    await user.click(screen.getByLabelText(/s01\.png — will be read/)); // untick s01
    await user.click(screen.getByRole("button", { name: "Process 1 document(s)" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1/plan")).toBe(true));
    expect(calls.find((c) => c.url === "/api/agent/tasks/t1/plan")!.body).toMatchObject({ batchIds: ["b2"] });
  });

  it("shows each document's live status while reading in the background, from the server", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const reading = base({ state: "executing", pending: null, label: "Working", documents: [doc({ status: "reading", message: "Reading with the synthetic reader…" })] as never });
      replies["GET /api/agent/tasks"] = [ok({ tasks: [reading] })];
      replies["GET /api/agent/tasks/t1"] = [ok(base({ state: "awaiting_approval", label: "Waiting for your approval", pending: { kind: "approval", documents: [{ batchId: "b1", name: "s01.png", revision: 4, retailers: ["A"] }] }, documents: [doc({})] as never }))];
      render(<AgentPanel />);
      expect(await screen.findByText("Reading…")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(2100);
      expect(await screen.findByText("Ready for approval")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed document offers Retry reading and Enter manually for that document only", async () => {
    const t = base({ state: "awaiting_approval", label: "Waiting", pending: { kind: "approval", documents: [] }, documents: [doc({ batchId: "bad", name: "bad.png", status: "extraction_failed", batchStatus: "extraction_failed", message: "blurred" }), doc({})] as never });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [t] })];
    replies["POST /api/agent/tasks/t1/documents/bad"] = [ok(base({ state: "executing", pending: null, label: "Working" }))];
    replies["GET /api/agent/tasks/t1"] = [ok(base({ state: "executing", pending: null, label: "Working" }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    expect(await screen.findAllByRole("button", { name: "Retry reading" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Enter manually" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1/documents/bad")).toBe(true));
    expect(calls.find((c) => c.url === "/api/agent/tasks/t1/documents/bad")!.body).toMatchObject({ revision: 3, action: "manual" });
  });

  it("review questions offer the slip's own choices and keep/remove answers", async () => {
    const t = base({
      state: "awaiting_clarification",
      label: "Waiting for your answer",
      pending: { kind: "question", question: { id: "q1", kind: "assign", text: "slip.png: the line … is not linked to a retailer.", batchId: "b1", target: { kind: "row", id: "r1", field: "retailerName" }, expects: "retailer", choices: ["Gupta Kirana", "Raju General Store"], attempts: 0, error: null } },
    });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [t] })];
    replies["POST /api/agent/tasks/t1/answer"] = [ok(base({ state: "awaiting_change_confirmation", pending: null, label: "Waiting" }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(await screen.findByRole("button", { name: "Raju General Store" }));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/agent/tasks/t1/answer")).toBe(true));
    expect(calls.find((c) => c.url === "/api/agent/tasks/t1/answer")!.body).toMatchObject({ questionId: "q1", answer: "Raju General Store" });
  });

  it("the final report shows one row per document with its result, link and reason", async () => {
    const t = base({
      state: "partially_completed",
      label: "Partly completed",
      pending: null,
      outcome: {
        summary: "Approved: 1 document(s). Needs your attention: 1. Failed: 1.",
        approved: [],
        manualReview: [],
        failed: [],
        documents: [
          { batchId: "b1", name: "s02.png", link: "/batches/b1", result: "approved", read: true, corrections: 0, orderIds: ["o1", "o2", "o3"], reason: null },
          { batchId: "b2", name: "s04.png", link: "/batches/b2", result: "needs_attention", read: true, corrections: 1, orderIds: [], reason: "Unit is missing" },
          { batchId: "b3", name: "s01.png", link: "/batches/b3", result: "failed", read: false, corrections: 0, orderIds: [], reason: "Extraction failed" },
        ],
      },
    });
    replies["GET /api/agent/tasks"] = [ok({ tasks: [t] })];
    replies["POST /api/commands"] = [ok({ status: "agent_task", transcript: DEFAULT_REQUEST, transcriptionId: null })];
    replies["POST /api/agent/tasks"] = [ok(t)];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(screen.getByRole("button", { name: "Process today's documents" }));
    const table = await screen.findByRole("table", { name: "Result per document" });
    const rows = table.querySelectorAll("tbody tr");
    expect([...rows].map((r) => r.textContent)).toEqual([
      "s02.pngApproved — draft orders createdYes03",
      "s04.pngNeeds attentionYes10Unit is missing",
      "s01.pngFailedNo00Extraction failed",
    ]);
    expect((table.querySelector("a") as HTMLAnchorElement).getAttribute("href")).toBe("/batches/b1");
  });
});

describe("agent panel: one box for the agent task and workspace commands (D-046)", () => {
  it("nothing here is typed: a fixed task button, and no request or correction box (D-083)", async () => {
    render(<AgentPanel />);
    expect(screen.getByRole("button", { name: "Process today's documents" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("a refused command says so and starts nothing", async () => {
    replies["POST /api/commands"] = [{ status: 429, body: { ok: false, error: { code: "RATE_LIMITED", message: "Too many commands. Wait a minute and try again." } } }];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(screen.getByRole("button", { name: "Process today's documents" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Too many commands");
    expect(screen.getByRole("alert").textContent).toContain("Nothing was started");
    expect(calls.some((c) => c.url === "/api/agent/tasks" && c.body)).toBe(false);
  });
});

describe("D-143: following the backend's jobs, and its retailer question", () => {
  it("a task following its document jobs: the backend's status, and spoken progress offered from the backend's events", async () => {
    const following = base({
      state: "executing",
      pending: null,
      following: { since: "2026-10-22T05:00:00Z", until: null },
      label: "Reading documents — following their processing",
      documents: [{ batchId: "b1", name: "s02.png", uploadedAt: "", batchStatus: "extracting", status: "reading", needsReading: false, revision: 0, retailers: [], blocking: [], warnings: [], message: null, orderIds: [], done: [], jobId: "job-1" }],
      progress: [{ batchId: "b1", name: "s02.png", jobId: "job-1", events: [{ id: "e1", kind: "received", at: "2026-10-22T05:00:00Z" }, { id: "e2", kind: "reading_started", at: "2026-10-22T05:00:01Z", reader: "primary", retry: false }] as never }],
    });
    replies["/api/agent/tasks"] = [ok({ tasks: [following] })];
    render(<AgentPanel />);
    expect(await screen.findByText(/Reading documents — following their processing/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on voice updates" })).toBeTruthy(); // opt-in, never automatic
  });

  it("the retailer question shows the backend's options; choosing one sends exactly that answer", async () => {
    const asking = base({
      state: "awaiting_clarification",
      pending: { kind: "question", question: { id: "q1", kind: "placement", text: "today.png: Is “Raju Store” the same store as “Raju General Store”?", batchId: "b1", target: { kind: "group", id: "g1", field: "retailerName" }, expects: "choice", choices: ["Yes, Raju General Store", "No, it's a different store"], attempts: 0, error: null } },
      label: "Waiting for your answer",
    });
    replies["/api/agent/tasks"] = [ok({ tasks: [asking] })];
    replies["POST /api/agent/tasks/t1/answer"] = [ok(base({ state: "awaiting_approval", pending: null }))];
    const user = userEvent.setup();
    render(<AgentPanel />);
    const choice = await screen.findByRole("button", { name: "Yes, Raju General Store" });
    expect(screen.getByRole("button", { name: "No, it's a different store" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy(); // leave it for the review page
    await user.click(choice);
    await waitFor(() => expect(calls.find((c) => c.url === "/api/agent/tasks/t1/answer")?.body).toMatchObject({ revision: 3, questionId: "q1", answer: "Yes, Raju General Store" }));
  });
});

describe("D-152: a spoken upload command on the Documents assistant", () => {
  it("'Mere computer se retailer invoice upload karo' → the server's upload action → the file dialog, nothing uploaded until a file is chosen", async () => {
    const recorder = { stop: async () => new Uint8Array([1, 2, 3]), cancel: () => {} };
    replies["POST /api/voice/transcriptions"] = [ok({ transcription: { id: "tr-1", transcript: "Mere computer se retailer invoice upload karo" } })];
    replies["POST /api/commands"] = [
      ok({
        status: "upload_requested",
        transcript: "Mere computer se retailer invoice upload karo",
        reply: { text: "Apna retailer invoice chuniye.", lang: "hinglish" },
        retailerHints: [],
        action: { id: "ua-1", intent: "upload_document", documentType: "retailer_invoice", source: "local_computer", action: "request_file_selection", language: "hinglish", orgId: "o", userId: "u", conversationId: "c", requestId: "tr-1", criteria: { mode: "upload", date: null }, uploadable: true, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 180_000).toISOString(), token: "tok" },
      }),
    ];
    const voiceUpload = { upload: vi.fn(), acknowledge: vi.fn(async () => ({})), navigate: vi.fn() };
    const user = userEvent.setup();
    const onOpen = vi.fn();
    sessionStorage.clear();
    render(<AgentPanel startRecording={async () => recorder as never} voiceUpload={voiceUpload} onOpen={onOpen} />);
    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    // D-158: the request moves to the Upload section (sidebar: Upload Doc), kept in this tab.
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("/?upload=1&voice=ua-1"));
    expect(JSON.parse(sessionStorage.getItem("voice-upload:ua-1")!)).toMatchObject({ action: { id: "ua-1", token: "tok" } });
    // Real-browser finding (2026-11-27): the browser's timezone goes with the command, so "aaj" is the person's day.
    expect(calls.find((c) => c.url === "/api/commands")?.body).toMatchObject({ transcriptionId: "tr-1", context: { conversationId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
    expect(voiceUpload.upload).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url === "/api/agent/tasks" && c.body)).toBe(false); // not the agent task
  });

  it("an unclear type is asked back, and no dialog opens", async () => {
    replies["POST /api/commands"] = [ok({ status: "upload_clarification", options: ["retailer_invoice", "payment_invoice", "product_invoice"], transcript: "Invoice upload karo", reply: { text: "Aap kaunsa document upload karna chahte hain?", lang: "hinglish" } })];
    const user = userEvent.setup();
    render(<AgentPanel />);
    await user.click(screen.getByRole("button", { name: "Process today's documents" }));
    expect(await screen.findByText("Aap kaunsa document upload karna chahte hain?")).toBeTruthy();
    expect(screen.queryByTestId("voice-upload-step")).toBeNull();
  });
});
