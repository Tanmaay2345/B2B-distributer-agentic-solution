// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewSummary } from "@/domain/batch";
import { toReviewState } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import type { WorkspaceData } from "@/server/service";
import { DocumentWorkspace } from "./document-workspace";

/**
 * D-097: the Assistant button on Retailers brings in the Voice Assistant itself. These render the real workspace, so a pass
 * means the shared panel and tables are what appears; the whole spoken flow is checked in a browser.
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
  vi.unstubAllGlobals();
});
const section = () => screen.getByRole("heading", { name: "Assistant" }).closest("section")!;
const button = () => within(section()).getByRole("button", { name: "Assistant" });
const voiceRequests = () => calls.filter((c) => c.includes("/api/voice/transcriptions"));

describe("the Assistant button on Retailers (D-097)", () => {
  it("starts as the button alone: no microphone, nothing asked of the browser or the server", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(document.querySelector(".agent-stage")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(voiceRequests()).toEqual([]);
  });

  it("clicking it reveals the Voice Assistant's own button inside the section, over the same tables", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    const pill = await waitFor(() => {
      const el = section().querySelector(".vf-pill");
      expect(el).toBeTruthy();
      return el;
    });
    expect(pill!.closest(".vf-inline")).toBeTruthy();
    expect(document.querySelector(".agent-stage.voice.embedded")).toBeTruthy();
    await waitFor(() => expect(voiceRequests()).toHaveLength(1));
  });

  it("keeps the page's own look: one retailer keeps its heading, and values can still be corrected by hand", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(document.querySelector(".agent-stage")).toBeTruthy());
    expect(document.querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(false);
    expect(screen.getByLabelText(/Edit Retailer 1, row 1, Qty/).hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("button", { name: /Line…/ })).toBeNull();
  });

  it("does not open recording by itself: the person clicks the microphone", async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia, addEventListener: () => {}, removeEventListener: () => {}, enumerateDevices: async () => [] } });
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(section().querySelector(".vf-pill")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 30));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(document.querySelector(".vf-pill.recording")).toBeNull();
  });

  it("closing it returns to the page as it was", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(section().querySelector(".vf-pill")).toBeTruthy());
    fireEvent.click(within(section()).getByRole("button", { name: "Close assistant" }));
    expect(document.querySelector(".vf-pill")).toBeNull();
    expect(document.querySelector(".agent-stage")).toBeNull();
    expect(button()).toBeTruthy();
  });

  it("approval stays where it was: the assistant never replaces it", async () => {
    render(<DocumentWorkspace id="b1" initial={workspace()} />);
    fireEvent.click(button());
    await waitFor(() => expect(section().querySelector(".vf-pill")).toBeTruthy());
    expect(within(section()).getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(within(section()).getByRole("button", { name: "Request correction" })).toBeTruthy();
  });

  it("the Voice Assistant page itself is unchanged: its full-page voice, no extra button, read-only tables", async () => {
    render(<DocumentWorkspace id="b1" mode="conversation" initial={workspace()} />);
    await waitFor(() => expect(document.querySelector(".vf-pill")).toBeTruthy());
    expect(within(section()).queryByRole("button", { name: "Assistant" })).toBeNull();
    expect(document.querySelector(".vf-inline")).toBeNull();
    expect(document.querySelector(".agent-stage.embedded")).toBeNull();
    expect(document.querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(true);
    expect(screen.getByLabelText(/Edit Retailer 1, row 1, Qty/).hasAttribute("disabled")).toBe(true);
  });
});
