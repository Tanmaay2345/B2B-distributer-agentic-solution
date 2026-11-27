// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewSummary } from "@/domain/batch";
import { toReviewState } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import type { WorkspaceData } from "@/server/service";
import { config } from "@/proxy";
import { api } from "./api";
import { DocumentWorkspace } from "./document-workspace";

/** D-087: what a click does straight away, what it must not do twice, and what is never served from memory. */
vi.mock("next/navigation", async (real) => ({ ...(await real<typeof import("next/navigation")>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const CLEAN = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Gupta Kirana"), delivery_date_or_instructions: { status: "missing" as const, value: null, raw: null }, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("cs"), selling_rate: f("50"), discount_or_scheme: { status: "missing" as const, value: null, raw: null } }] }], unassigned_rows: [], document_notes: [] };
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });
let calls: { url: string; method: string }[];
let answer: (url: string, method: string) => Promise<Response>;

beforeEach(() => {
  calls = [];
  answer = async () => ok({});
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    return answer(String(url), init?.method ?? "GET");
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("reads", () => {
  it("identical reads at the same moment share one request", async () => {
    answer = async () => ok({ n: 1 });
    const [a, b] = await Promise.all([api("/api/orders"), api("/api/orders")]);
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });

  it("nothing is kept: the next read asks the server again and shows what it says now", async () => {
    let n = 0;
    answer = async () => ok({ n: ++n });
    expect(await api("/api/orders")).toEqual({ n: 1 });
    expect(await api("/api/orders")).toEqual({ n: 2 });
  });

  it("a failed read is not remembered either", async () => {
    answer = async () => new Response(JSON.stringify({ ok: false, error: { code: "INTERNAL", message: "no" } }), { status: 500 });
    await expect(api("/api/orders")).rejects.toMatchObject({ code: "INTERNAL" });
    answer = async () => ok({ fine: true });
    await expect(api("/api/orders")).resolves.toEqual({ fine: true });
  });

  it("writes are never shared", async () => {
    await Promise.all([api("/api/x", { method: "POST" }), api("/api/x", { method: "POST" })]);
    expect(calls).toHaveLength(2);
  });
});

describe("the page proxy", () => {
  it("runs only for a browser holding a session, and never for the API", () => {
    expect(config.matcher.map((m) => m.has[0].key)).toEqual(["sb-bfzpkeodgqlqelrsvdoi-auth-token", "sb-bfzpkeodgqlqelrsvdoi-auth-token.0"]);
    for (const m of config.matcher) expect(m.source).toContain("(?!api/");
  });
});

describe("a document's screen", () => {
  let n = 0;
  const workspace = (): WorkspaceData => {
    const batch = { id: "b1", createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z", status: "in_review", document: { storageKey: "b.png", originalName: "slip.png", mimeType: "image/png", sizeBytes: 10, sha256: "x" }, extraction: null, review: toReviewState(CLEAN, () => `id-${++n}`), revision: 1, edits: [], population: null };
    return { view: { batch, ...reviewSummary(batch as unknown as Batch), orders: [], metrics: { corrections: 0, reviewSeconds: null, totalSeconds: null, ordersCreated: 0 }, canRetryExtraction: false }, proposals: [], closed: [], events: [] } as unknown as WorkspaceData;
  };

  it("a confirmed paid re-read that is refused (tried too often today) closes the question and shows why (Production 2026-11-15)", async () => {
    const failed = workspace();
    Object.assign(failed.view.batch, { status: "extraction_failed", review: null, extraction: { error: "Gemini was not available.", provider: "gemini", demo: false, completedAt: "2026-11-15T05:00:00.000Z" } });
    Object.assign(failed.view, { canRetryExtraction: true });
    const refuse = (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status, headers: { "content-type": "application/json" } });
    let posts = 0;
    answer = async (url, method) =>
      method === "POST" && url.endsWith("/extract")
        ? ++posts === 1
          ? refuse(409, "PAID_CONFIRMATION_REQUIRED", "Reading this document sends it to a paid external service (gemini).")
          : refuse(429, "RATE_LIMITED", "This document has been tried several times, so it will not be read again for now.")
        : ok(url.endsWith("/b1") ? failed.view : { proposals: [], closed: [], events: [] });
    const user = userEvent.setup();
    render(<DocumentWorkspace id="b1" initial={failed} />);
    await user.click(await screen.findByRole("button", { name: "Retry extraction" }));
    await user.click(await screen.findByRole("button", { name: "Read with paid service" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByText(/tried several times/)).toBeTruthy();
    expect(posts).toBe(2);
  });

  it("opened for an already-uploaded file it says so and reads nothing (2026-11-16)", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} existing="duplicate" />);
    expect(await screen.findByText(/uploaded before, so it was not read or added again/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("arriving from a duplicate upload, the voice says the notice once, through the speech service, and reads nothing", async () => {
    const spoken: string[] = [];
    answer = async (url, method) => {
      if (url.startsWith("/api/voice/speech")) return new Response(new Blob([new Uint8Array([1])], { type: "audio/mpeg" }), { status: 200 });
      return ok(method === "GET" && url.endsWith("/b1") ? workspace().view : { proposals: [], closed: [], events: [] });
    };
    const realFetch = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("/api/voice/speech")) spoken.push(JSON.parse(String(init?.body)).text);
      return realFetch(url, init);
    }));
    sessionStorage.clear();
    const { unmount } = render(<DocumentWorkspace id="b1" initial={workspace()} integrating existing="duplicate" />);
    await waitFor(() => expect(spoken.some((t) => /pehle hi upload ho chuki hai|uploaded before/.test(t))).toBe(true));
    expect(calls.filter((c) => c.method === "POST" && !c.url.startsWith("/api/voice/")).length).toBe(0);
    unmount();
    // Said once in this tab: opening it again does not repeat it.
    const before = spoken.length;
    render(<DocumentWorkspace id="b1" initial={workspace()} integrating existing="duplicate" />);
    await new Promise((r) => setTimeout(r, 50));
    expect(spoken.filter((t) => /pehle hi upload ho chuki hai|uploaded before/.test(t)).length).toBe(1);
    expect(spoken.length).toBe(before);
  });

  // 2026-11-23: agents are shown only where the backend recorded them.
  const at = (s: number) => new Date(Date.UTC(2026, 10, 18, 10, 24, s)).toISOString();
  const recorded = [
    { id: "r", kind: "received", at: at(0) },
    { id: "s", kind: "reading_started", at: at(1), reader: "primary", retry: false },
    { id: "d", kind: "document_read", at: at(40), reader: "primary", sections: 1, lines: 3, found: { retailers: ["Verma Kirana Store"], products: ["Tata Tea 250g"] } },
    { id: "c", kind: "checks_started", at: at(41), sections: 1 },
    { id: "rc", kind: "retailer_checked", at: at(42), section: 0, name: "Verma Kirana Store", outcome: "known" },
    { id: "pc", kind: "products_checked", at: at(42), section: 0, lines: 3, matched: 3, lookAlike: 0, outcome: "done" },
    { id: "sv", kind: "saved", at: at(43), retailers: 1, lines: 3, needsAttention: 0, draftsSaved: null, reader: "primary" },
  ];
  const withWorkflow = (workflow: "agents" | "legacy" | null, progress: unknown[] = []) => {
    const w = workspace();
    Object.assign(w.view, { workflow, progress, progressLive: false });
    return w;
  };

  it("a duplicate of a document the agents read: no animation, and the original job's recorded steps are shown", async () => {
    const w = withWorkflow("agents", recorded);
    answer = async (url) => ok(url.endsWith("/b1") ? w.view : { proposals: [], closed: [], events: [] });
    const { container } = render(<DocumentWorkspace id="b1" initial={w} integrating existing="duplicate" />);
    expect(await screen.findByText(/uploaded before, so it was not read or added again/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "The agent is processing your document" })).toBeNull();
    const history = container.querySelector("details[data-agent-history]") as HTMLDetailsElement;
    expect(history.open).toBe(true);
    expect(history.textContent).toContain("What the agents did when this document was first read");
    expect(history.textContent).toContain("Retailer identification (done): Verma Kirana Store (on record)");
    expect(history.textContent).toContain("3 checked against your product list: 3 on record");
    expect(calls.filter((c) => c.method === "POST" && !c.url.startsWith("/api/voice/"))).toEqual([]);
  });

  it("a duplicate of a document with no job: the notice and the legacy-reader note, and no agent at all", async () => {
    const w = withWorkflow("legacy", [{ id: "sv", kind: "saved", at: at(43), retailers: 1, lines: 1, needsAttention: 0, draftsSaved: null, reader: "primary" }]);
    answer = async (url) => ok(url.endsWith("/b1") ? w.view : { proposals: [], closed: [], events: [] });
    const { container } = render(<DocumentWorkspace id="b1" initial={w} integrating existing="duplicate" />);
    expect(await screen.findByText(/standard single-step reader, not the agent workflow/)).toBeTruthy();
    expect(container.querySelector("[data-agent-history]")).toBeNull();
    expect(container.querySelector(".agent-activity")).toBeNull();
    expect(screen.queryByRole("region", { name: "The agent is processing your document" })).toBeNull();
  });

  it("opened right after a legacy reading: no agent animation, the page says which reader was used", async () => {
    const w = withWorkflow("legacy", []);
    answer = async (url) => ok(url.endsWith("/b1") ? w.view : { proposals: [], closed: [], events: [] });
    const { container } = render(<DocumentWorkspace id="b1" initial={w} integrating />);
    expect(await screen.findByText(/standard single-step reader/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "The agent is processing your document" })).toBeNull();
    expect(container.querySelector(".agent-activity")).toBeNull();
  });

  it("an older document the agents read: its recorded steps are there after a reload, folded away", async () => {
    const w = withWorkflow("agents", recorded);
    const { container } = render(<DocumentWorkspace id="b1" initial={w} />);
    const history = (await waitFor(() => container.querySelector("details[data-agent-history]"))) as HTMLDetailsElement;
    expect(history.open).toBe(false);
    expect(history.textContent).toContain("What the agents did when this document was read");
  });

  it("D-153: a document found by voice for a day: its own invoice date is checked against the day asked", async () => {
    const w = withWorkflow("agents", recorded);
    const review = w.view.batch.review as unknown as { understanding: unknown };
    review.understanding = { documentType: "invoice", documentDate: "24/11/2026", placements: [], comparisons: {}, knownRetailers: [] };
    (w as unknown as { events: unknown[] }).events = [{ id: "e1", seq: 1, action: "document_uploaded", at: "2026-11-27T09:00:00Z", actor: { userId: "u", via: "voice" }, entity: { type: "batch", id: "b1" }, before: null, after: { askedDate: { from: "2026-11-27", to: "2026-11-27" } }, summary: "Uploaded" }];
    const { container } = render(<DocumentWorkspace id="b1" initial={w} />);
    const note = await waitFor(() => container.querySelector("[data-invoice-date-check]") as HTMLElement);
    expect(note.dataset.invoiceDateCheck).toBe("differs");
    expect(note.textContent).toMatch(/asked for the invoice of 27 Nov 2026, but this document's own date is 24 Nov 2026/);
  });

  it("an ordinary upload (no day asked) has no date check", async () => {
    const { container } = render(<DocumentWorkspace id="b1" initial={workspace()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector("[data-invoice-date-check]")).toBeNull();
  });

  it("opens from what it was given: no second round of requests", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => /\/proposals|\/audit$|\/api\/batches\/b1$/.test(c.url))).toEqual([]);
  });

  it("alone, it opens with one request", async () => {
    answer = async () => ok(workspace());
    render(<DocumentWorkspace id="b1" />);
    await screen.findByRole("button", { name: /Approve/ });
    expect(calls.map((c) => c.url)).toEqual(["/api/batches/b1/workspace"]);
  });

  it("a double click is one action, the button shows it is working, and it ends with the result", async () => {
    let finish = (_: Response) => {};
    const reloaded = workspace().view; // a conflict reloads the document: the page shows the current truth
    answer = (url, method) => (method === "POST" ? new Promise((r) => (finish = r)) : Promise.resolve(ok(url === "/api/batches/b1" ? reloaded : { proposals: [], closed: [], events: [] })));
    const user = userEvent.setup();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    const button = screen.getByRole("button", { name: /Approve/ }) as HTMLButtonElement;
    await user.dblClick(button);
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    expect(button.disabled).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    finish(new Response(JSON.stringify({ ok: false, error: { code: "CONFLICT", message: "Changed elsewhere." } }), { status: 409 }));
    expect((await screen.findByRole("alert")).textContent).toContain("Changed elsewhere.");
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    expect(button.disabled).toBe(false);
  });
});
