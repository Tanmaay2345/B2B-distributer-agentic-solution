// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import { nextQuestion, understandDocument } from "@/domain/integration";
import type { ReviewState } from "@/domain/types";
import { validateReview } from "@/domain/validation";
import { IntegrationResult, PlacementQuestionCard, UnderstoodCard, agentRowStates, useIntegrationFlow } from "./integration-flow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.sessionStorage.clear();
});

let n = 0;
const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string) => ({ product_name: f("present", name), quantity: f("present", "4"), unit: f("present", "cs"), selling_rate: f("present", "50"), discount_or_scheme: f("missing") });
const output = (name: string, rows = 2): ExtractionOutput => ({
  is_sales_document: true,
  document_type: "order",
  retailer_groups: [{ retailer_name: f("present", name), delivery_date_or_instructions: f("missing"), rows: Array.from({ length: rows }, (_, i) => row(`Item ${i}`)) }],
  unassigned_rows: [],
  document_notes: [],
});
const review = (name = "Raju General Store", known = ["Raju General Store"]): ReviewState => understandDocument(toReviewState(output(name), () => `id-${++n}`), output(name), { knownRetailers: known, earlier: [] });

const flowProps = { id: "doc-1", requested: true, rowMs: 10, revealCapMs: 10_000, holdMs: 50, settleMs: 30, reviewStepMs: 20 };
type Status = "extracting" | "in_review" | "extraction_failed" | "uploaded";
const hook = (initial: { status: Status; review?: ReviewState | null; stuck?: boolean; requested?: boolean; readAt?: string }, onDone?: () => void) =>
  renderHook((p: typeof initial) => useIntegrationFlow({ ...flowProps, onDone, review: null, ...p }), { initialProps: initial });

describe("the agent follows the server", () => {
  it("stays on reading however long the server reads, then applies saved lines, then says done", () => {
    vi.useFakeTimers();
    const r = review();
    const onDone = vi.fn();
    const { result, rerender } = hook({ status: "extracting" }, onDone);
    act(() => void vi.advanceTimersByTime(600_000));
    expect(result.current).toMatchObject({ phase: "reading", shownRows: 0 });
    rerender({ status: "in_review", review: r, readAt: "t1" });
    // D-109: saved, so act 1 completes, then act 2 states what the saved data shows, then act 3 applies the lines.
    expect(result.current).toMatchObject({ phase: "processed", shownRows: 0 });
    act(() => void vi.advanceTimersByTime(30));
    for (let step = 0; step < 4; step++) {
      expect(result.current).toMatchObject({ phase: "reviewing", reviewStep: step });
      act(() => void vi.advanceTimersByTime(20));
    }
    expect(result.current).toMatchObject({ phase: "applying", shownRows: 0 });
    act(() => void vi.advanceTimersByTime(10));
    expect(result.current).toMatchObject({ phase: "applying", shownRows: 1 });
    expect(onDone).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) act(() => void vi.advanceTimersByTime(10));
    expect(result.current.phase).toBe("finishing");
    expect(onDone).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(50));
    expect(result.current).toMatchObject({ phase: "done", shownRows: 2 });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a failed reading stops, says so, and never reaches a completion (D-109)", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const { result, rerender } = hook({ status: "extracting" }, onDone);
    rerender({ status: "extraction_failed" });
    expect(result.current.phase).toBe("failed");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(result.current.phase).toBe("failed");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("a read the server gave up on stops looking busy, and a retry shows the agent again", () => {
    const { result, rerender } = hook({ status: "extracting" });
    rerender({ status: "extracting", stuck: true });
    expect(result.current.phase).toBe("failed");
    rerender({ status: "extracting", stuck: false });
    expect(result.current.phase).toBe("reading");
  });

  it("after a failure, entering the order by hand leaves the stopped screen for the page", () => {
    const { result, rerender } = hook({ status: "extracting" });
    rerender({ status: "extraction_failed" });
    expect(result.current.phase).toBe("failed");
    rerender({ status: "in_review", review: { ...review(), understanding: undefined } as ReviewState });
    expect(result.current.phase).toBe("off");
  });

  it("act 2 never starts while the server reads, however long (D-109)", () => {
    vi.useFakeTimers();
    const { result } = hook({ status: "extracting" });
    for (let i = 0; i < 20; i++) {
      act(() => void vi.advanceTimersByTime(30_000));
      expect(result.current.phase).toBe("reading");
    }
  });

  it("with reduced motion the saved tables show at once", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }) as MediaQueryList); // jsdom has none
    const { result, rerender } = hook({ status: "extracting" });
    rerender({ status: "in_review", review: review(), readAt: "rm" });
    expect(result.current.phase).toBe("done");
    vi.unstubAllGlobals();
  });

  it("retrying after a failure shows the agent again, and the new result is applied", () => {
    const { result, rerender } = hook({ status: "extraction_failed", requested: false });
    expect(result.current.phase).toBe("off");
    rerender({ status: "extracting", requested: false });
    expect(result.current.phase).toBe("reading");
    rerender({ status: "in_review", review: review(), readAt: "retry", requested: false });
    expect(result.current.phase).toBe("processed");
  });

  it("a retry that finishes between two status checks is still applied", () => {
    const { result, rerender } = hook({ status: "extraction_failed", requested: false });
    rerender({ status: "in_review", review: review(), readAt: "instant", requested: false });
    expect(result.current.phase).toBe("processed");
  });

  it("returning to a document mid-read shows the agent even without the upload link", () => {
    expect(hook({ status: "extracting", requested: false }).result.current.phase).toBe("reading");
  });

  it("a reload after the lines were applied shows the tables, not the animation", () => {
    vi.useFakeTimers();
    const r = review();
    const first = hook({ status: "extracting" });
    first.rerender({ status: "in_review", review: r, readAt: "once" });
    expect(first.result.current.phase).toBe("processed");
    act(() => void vi.advanceTimersByTime(1));
    first.unmount();
    expect(hook({ status: "in_review", review: r, readAt: "once" }).result.current.phase).toBe("done");
    const other = hook({ status: "in_review", review: r, readAt: "a later read" });
    expect(other.result.current.phase).toBe("processed");
  });

  it("works when the browser refuses storage", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(hook({ status: "in_review", review: review(), readAt: "x" }).result.current.phase).toBe("processed");
    get.mockRestore();
    set.mockRestore();
  });

  it("not requested and not being read: nothing plays", () => {
    expect(hook({ status: "in_review", review: review(), requested: false }).result.current.phase).toBe("off");
  });

  it("stays off where the screen keeps its own layout", () => {
    const { result } = renderHook(() => useIntegrationFlow({ ...flowProps, enabled: false, status: "extracting", review: null }));
    expect(result.current.phase).toBe("off");
  });

  it("marks each line's place in the reveal", () => {
    const r = review();
    const states = agentRowStates(r, 1);
    expect(r.rows.map((x) => states.get(x.id))).toEqual(["done", "current"]);
    expect(r.rows.map((x) => agentRowStates(r, 2).get(x.id))).toEqual(["done", "done"]);
  });
});

describe("what the employee reads", () => {
  it("says what was understood before organising", () => {
    render(<UnderstoodCard review={review()} />);
    expect(screen.getByRole("status").textContent).toContain("This appears to be an order document for Raju General Store");
  });

  it("the completion says what was added, and that nothing was approved", () => {
    const r = review();
    render(<IntegrationResult review={r} issues={validateReview(r)} />);
    const text = screen.getByRole("status").textContent!;
    expect(text).toContain("Done! I've organised the information from your document in Raju General Store's dashboard.");
    expect(text).toContain("2 new lines added");
    expect(text).toContain("Nothing has been approved");
    expect(screen.getByRole("link", { name: "Open Raju General Store" }).getAttribute("href")).toBe("/retailers/raju%20general%20store");
  });

  it("asks one question with clear choices, and sends the choice", async () => {
    const r = review("Raju Store");
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    render(<PlacementQuestionCard question={nextQuestion(r)!} busy={false} onAnswer={onAnswer} />);
    expect(screen.queryByRole("textbox")).toBeNull(); // nothing to type when the choices are enough
    await user.click(screen.getByRole("button", { name: "Yes, Raju General Store" }));
    expect(onAnswer).toHaveBeenCalledWith(r.groups[0].id, { kind: "known", name: "Raju General Store" });
  });
});
