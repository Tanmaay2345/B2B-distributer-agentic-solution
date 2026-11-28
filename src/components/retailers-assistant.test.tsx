// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewSummary } from "@/domain/batch";
import { toReviewState } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import type { WorkspaceData } from "@/server/service";
import { DocumentWorkspace } from "./document-workspace";
import { dropOpenedMicrophone } from "./microphone-permission";

/**
 * D-097, D-104: the Assistant button on Retailers brings in the Voice Assistant itself, and its click opens the microphone.
 * These render the real workspace, so a pass means the shared panel and tables are what appears; the whole spoken flow is
 * checked in a browser.
 */
vi.mock("next/navigation", async (real) => ({ ...(await real<typeof import("next/navigation")>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const ONE_RETAILER = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Colgate"), quantity: f("24"), unit: f("cs"), selling_rate: f("50"), discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };

let n = 0;
const workspace = (): WorkspaceData => {
  const batch = { id: "b1", createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z", status: "in_review", document: { storageKey: "b.png", originalName: "slip.png", mimeType: "image/png", sizeBytes: 10, sha256: "x" }, extraction: null, review: toReviewState(ONE_RETAILER as never, () => `id-${++n}`), revision: 1, edits: [], population: null };
  return { view: { batch, ...reviewSummary(batch as unknown as Batch), orders: [], metrics: { corrections: 0, reviewSeconds: null, totalSeconds: null, ordersCreated: 0 }, canRetryExtraction: false }, proposals: [], closed: [], events: [] } as unknown as WorkspaceData;
};
const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ ok: true, data: { enabled: true, speechOutput: "browser", proposals: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  dropOpenedMicrophone(); // a prompt a test left open never reaches the next test
  vi.unstubAllGlobals();
});
const section = () => screen.getByRole("heading", { name: "Assistant" }).closest("section")!;
const button = () => within(section()).getByRole("button", { name: "Assistant" });
// D-161: the connection warm-up (`?warm=1`) is not the voice status the panel loads.
const voiceRequests = () => calls.filter((c) => c.includes("/api/voice/transcriptions") && !c.includes("warm=1"));
/** A microphone the browser has not yet been asked about; the prompt stays open until the test answers it. */
function promptMicrophone() {
  const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
  vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia, addEventListener: () => {}, removeEventListener: () => {}, enumerateDevices: async () => [] } });
  return getUserMedia;
}

describe("the Assistant button on Retailers (D-097, D-104)", () => {
  it("starts as one Assistant button: no voice panel, nothing asked of the browser or the server", async () => {
    const getUserMedia = promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(button().classList.contains("vf-pill")).toBe(true); // the green Listening button's own look
    expect(document.querySelector(".vf-inline")).toBeNull();
    expect(document.querySelector(".agent-stage")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(voiceRequests()).toEqual([]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("has no separate Voice Assistant entry in the page: the sidebar keeps the Voice Assistant page", () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    expect(screen.queryByRole("link", { name: /Voice Assistant/ })).toBeNull();
    expect(within(section()).getAllByRole("button").map((b) => b.textContent?.trim())).not.toContain("Close assistant");
  });

  it("one click opens the microphone in place of the button, over the same tables", async () => {
    const getUserMedia = promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    const pill = await waitFor(() => {
      const el = section().querySelector(".vf-inline .vf-pill");
      expect(el).toBeTruthy();
      return el;
    });
    expect(pill!.closest(".agent-voice")).toBeTruthy();
    expect(document.querySelector(".agent-stage.voice.embedded")).toBeTruthy();
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1)); // the browser asks first; nothing has been recorded
    await waitFor(() => expect(voiceRequests()).toHaveLength(1));
  });

  // D-106: the browser's own prompt needs a request made by the click itself, not one made later from an effect once the
  // voice status has loaded (Chrome then shows only a quiet icon in the address bar).
  it("the click itself asks the browser, before the voice status has loaded, and only once", async () => {
    const getUserMedia = promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    const order: string[] = [];
    getUserMedia.mockImplementation(() => (order.push("microphone"), new Promise<MediaStream>(() => {})));
    const fetchFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const realFetch = fetchFn.getMockImplementation() as (url: string) => Promise<Response>;
    fetchFn.mockImplementation(async (url: string) => (order.push(String(url).includes("/api/voice/") ? "voice status" : "other"), realFetch(url)));
    fireEvent.click(button());
    expect(getUserMedia).toHaveBeenCalledTimes(1); // synchronously, inside the click
    await waitFor(() => expect(voiceRequests()).toHaveLength(1));
    expect(order.filter((o) => o !== "other").slice(0, 2)).toEqual(["microphone", "voice status"]); // asked before anything loaded
    await new Promise((r) => setTimeout(r, 30));
    expect(getUserMedia).toHaveBeenCalledTimes(1); // the panel waits for that answer instead of asking again
  });

  it("closing and opening again while the browser is still asking does not ask a second time", async () => {
    const getUserMedia = promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    const close = await waitFor(() => within(section()).getByRole("button", { name: "Close assistant" }));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    fireEvent.click(close);
    fireEvent.click(button());
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("keeps the page's own look: one retailer keeps its heading, and values can still be corrected by hand", async () => {
    promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(document.querySelector(".agent-stage")).toBeTruthy());
    expect(document.querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(false);
    expect(screen.getByLabelText(/Edit Retailer 1, row 1, Qty/).hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("button", { name: /Line…/ })).toBeNull();
  });

  it("closing it returns to the page as it was", async () => {
    promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(section().querySelector(".vf-inline")).toBeTruthy());
    fireEvent.click(within(section()).getByRole("button", { name: "Close assistant" }));
    expect(document.querySelector(".vf-inline")).toBeNull();
    expect(document.querySelector(".agent-stage")).toBeNull();
    expect(button().getAttribute("aria-expanded")).toBe("false");
  });

  it("approval, correction and cancelling stay, under Review and approve, whether or not the assistant is open", async () => {
    promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    const more = () => section().querySelector("details.agent-more")!;
    expect(more().querySelector("summary")!.textContent).toMatch(/^Review and approve/);
    fireEvent.click(more().querySelector("summary")!);
    for (const name of [/Approve/, /^Request correction$/, /^Cancel$/]) expect(within(more() as HTMLElement).getByRole("button", { name })).toBeTruthy();
    fireEvent.click(button());
    await waitFor(() => expect(section().querySelector(".vf-inline")).toBeTruthy());
    expect(within(more() as HTMLElement).getByRole("button", { name: /Approve/ })).toBeTruthy();
    fireEvent.click(within(more() as HTMLElement).getByRole("button", { name: /^Cancel$/ }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy(); // the same cancel confirmation as before
    expect(screen.getByRole("button", { name: "Keep upload" })).toBeTruthy();
  });

  it("Request correction keeps its section open and still points at the issues", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    const more = section().querySelector("details.agent-more") as HTMLDetailsElement;
    fireEvent.click(more.querySelector("summary")!);
    fireEvent.click(within(more).getByRole("button", { name: "Request correction" }));
    await waitFor(() => expect(more.open).toBe(true));
    expect(within(more).getByText(/Click any value in the review table to correct it/)).toBeTruthy();
  });

  it("no green dot before a product name, for every retailer, with or without the assistant", async () => {
    promptMicrophone();
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    expect(screen.getByText("Colgate")).toBeTruthy();
    expect(document.querySelectorAll('img[src="/figma/dot.png"]')).toHaveLength(0);
    fireEvent.click(button());
    await waitFor(() => expect(document.querySelector(".agent-stage")).toBeTruthy());
    expect(document.querySelectorAll('img[src="/figma/dot.png"]')).toHaveLength(0);
  });

  it("the Voice Assistant page itself is unchanged: its full-page voice, no extra button, read-only tables, its dots", async () => {
    render(<DocumentWorkspace id="b1" mode="conversation" initial={workspace()} />);
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    expect(within(section()).queryByRole("button", { name: "Assistant" })).toBeNull();
    expect(section().querySelector("details.agent-more")).toBeNull();
    expect(within(section()).getByRole("button", { name: "Approve & populate" })).toBeTruthy();
    expect(document.querySelector(".vf-inline")).toBeNull();
    expect(document.querySelector(".agent-stage.embedded")).toBeNull();
    expect(document.querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(true);
    expect(screen.getByLabelText(/Edit Retailer 1, row 1, Qty/).hasAttribute("disabled")).toBe(true);
    expect(document.querySelectorAll('img[src="/figma/dot.png"]').length).toBeGreaterThan(0);
  });
});
