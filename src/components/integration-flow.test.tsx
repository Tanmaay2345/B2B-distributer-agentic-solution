// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import { nextQuestion, understandDocument } from "@/domain/integration";
import type { ReviewState } from "@/domain/types";
import { validateReview } from "@/domain/validation";
import { IntegrationResult, IntegrationSteps, PlacementQuestionCard, UnderstoodCard, revealedReview, useIntegrationFlow } from "./integration-flow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

describe("the steps follow the document", () => {
  it("stays on reading while the server reads, then reveals saved lines, then is done", () => {
    vi.useFakeTimers();
    const r = review();
    const onDone = vi.fn();
    const { result, rerender } = renderHook((p: { status: "extracting" | "in_review"; review: ReviewState | null }) => useIntegrationFlow({ requested: true, status: p.status, review: p.review, onDone, tickMs: 10, rowMs: 10 }), { initialProps: { status: "extracting" as "extracting" | "in_review", review: null as ReviewState | null } });
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current).toMatchObject({ phase: "reading", step: 0 });
    rerender({ status: "in_review", review: r });
    expect(result.current.phase).toBe("organising");
    for (let i = 0; i < 6; i++) act(() => void vi.advanceTimersByTime(10));
    expect(result.current.step).toBe(6);
    expect(result.current.shownRows).toBeLessThan(2);
    for (let i = 0; i < 12; i++) act(() => void vi.advanceTimersByTime(10));
    expect(result.current).toMatchObject({ phase: "done", shownRows: 2 });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a failed reading ends the steps: 'Done' is never shown for it", () => {
    const { result, rerender } = renderHook((p: { status: "extracting" | "extraction_failed" }) => useIntegrationFlow({ requested: true, status: p.status, review: null }), { initialProps: { status: "extracting" as "extracting" | "extraction_failed" } });
    rerender({ status: "extraction_failed" });
    expect(result.current.phase).toBe("off");
  });

  it("not requested: nothing plays", () => {
    const { result } = renderHook(() => useIntegrationFlow({ requested: false, status: "in_review", review: review() }));
    expect(result.current.phase).toBe("off");
  });

  it("shows retailers only as their lines appear", () => {
    const r = review();
    expect(revealedReview(r, 0)).toMatchObject({ rows: [], groups: [] });
    expect(revealedReview(r, 1).rows).toHaveLength(1);
    expect(revealedReview(r, 1).groups).toHaveLength(1);
  });

  it("names the three steps and what was found, without technical logs", () => {
    const r = review();
    render(<IntegrationSteps flow={{ phase: "organising", step: 4, shownRows: 0 }} review={r} issues={[]} />);
    for (const t of ["Step 1: Understanding", "Step 2: Organising", "Step 3: Updating", "Mapping quantities and units"]) expect(screen.getAllByText(t).length).toBeGreaterThan(0);
    expect(screen.getByText(/Raju General Store/)).toBeTruthy();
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
