// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import { documentBeingRead } from "@/domain/opening";
import { understandDocument } from "@/domain/integration";
import { validateReview } from "@/domain/validation";
import type { ProgressEvent } from "@/domain/progress-events";
import { AgentApplying, AgentReading, AgentReviewing, AgentStopped, reviewSteps, timelineStatus } from "./agent-table";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const f = (value: string | null) => ({ status: value ? ("present" as const) : ("missing" as const), value, raw: value });
const output: ExtractionOutput = {
  is_sales_document: true,
  document_type: "order",
  retailer_groups: [{
    retailer_name: f("Raju General Store"),
    delivery_date_or_instructions: f(null),
    rows: ["Colgate 100g", "Lux soap"].map((n) => ({ product_name: f(n), quantity: f("4"), unit: f("cs"), selling_rate: f("50"), discount_or_scheme: f(null) })),
  }],
  unassigned_rows: [],
  document_notes: [],
};
let n = 0;
const review = understandDocument(toReviewState(output, () => `id-${++n}`), output, { knownRetailers: ["Raju General Store"], earlier: [] });

describe("while the server reads", () => {
  const started = () => new Date().toISOString();

  it("says the upload worked and what the agent is doing", () => {
    render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} />);
    expect(screen.getByRole("status").textContent).toBe("Upload successful. I'm reading slip.jpg to find its retailers and products.");
  });

  it("invents nothing: no percentage, no product, no number, and never done", () => {
    const { container } = render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} />);
    expect(container.textContent).not.toMatch(/%|\d|Its Done/);
    expect(container.querySelectorAll(".cell")).toHaveLength(13 * 5);
    for (const cell of container.querySelectorAll(".cell")) expect(cell.textContent).toBe("");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
  });

  it("says so when it takes longer than usual, from the real start time", () => {
    vi.useFakeTimers();
    render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} />);
    act(() => void vi.advanceTimersByTime(59_000));
    expect(screen.getByRole("status").textContent).toContain("Upload successful");
    act(() => void vi.advanceTimersByTime(2_000));
    expect(screen.getByRole("status").textContent).toBe("Still reading slip.jpg. This one is taking longer than usual.");
  });

  // D-159: no percentages; the bar names the document's current stage, and the fill covers only the stages passed.
  const bar = (c: HTMLElement) => ({ step: c.querySelector(".agent-progress-step")?.textContent, act: c.querySelector(".agent-progress-name")?.textContent, fill: Number.parseFloat((c.querySelector<HTMLElement>(".agent-progress-fill")!).style.width) });
  it.each([
    [undefined, "Document received", 33.3],
    ["received", "Document received", 33.3],
    ["reading", "Reading document", 33.3],
    ["read", "Identifying retailer and products", 44.4],
  ] as const)("the server's step %s: the bar says %s, filled by the stages passed", (stage, step, fill) => {
    const { container } = render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} stage={stage} />);
    expect(bar(container)).toEqual({ step, act: "Processing Document", fill });
    expect(container.querySelector(".agent-progress")?.className).toContain("working");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
  });

  it("the bar is complete only when told the lines are saved", () => {
    const { container } = render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} stage="done" />);
    expect(bar(container)).toEqual({ step: "Processing complete", act: "Processing Document", fill: 100 });
    expect(container.querySelector("[data-active-stage]")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("slip.jpg is processed and saved. Checking what I found.");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("false");
  });

  it("once the answer is in, says the lines are being placed and saved, not that they are saved", () => {
    render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} stage="read" />);
    expect(screen.getByRole("status").textContent).toBe("Information extracted from slip.jpg. Placing it under each retailer and saving it.");
  });

  it("says when the server cannot be reached, without claiming the reading failed", () => {
    render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable />);
    expect(screen.getByRole("status").textContent).toContain("can't reach the server");
    expect(screen.getByRole("status").textContent).not.toMatch(/failed/i);
  });
});

describe("while saved lines are applied", () => {
  it("shows the real lines, the real store, and how far it has got", () => {
    const { container } = render(<AgentApplying flow={{ phase: "applying", shownRows: 1, reviewStep: 0 }} review={review} issues={[]} needsAnswer={false} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Retailer / Raju General Store");
    expect(screen.getByRole("status").textContent).toContain("2 of 2 lines");
    expect(container.textContent).toContain("Colgate 100g");
    expect([...container.querySelectorAll("tbody tr")].map((r) => r.getAttribute("data-agent"))).toEqual(["done", "current"]);
    expect(container.textContent).not.toContain("Its Done");
  });

  it("offers no way to change or approve anything", () => {
    const { container } = render(<AgentApplying flow={{ phase: "applying", shownRows: 0, reviewStep: 0 }} review={review} issues={[]} needsAnswer={false} />);
    expect(container.querySelector("select")).toBeNull();
    for (const b of container.querySelectorAll("button")) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(container.textContent).not.toMatch(/approve/i);
  });

  it("says done only in the finishing state, and asks when an answer is needed", () => {
    const { container, rerender } = render(<AgentApplying flow={{ phase: "finishing", shownRows: 2, reviewStep: 0 }} review={review} issues={[]} needsAnswer={false} />);
    expect(container.querySelector(".agent-done")?.textContent).toBe("Its Done");
    rerender(<AgentApplying flow={{ phase: "finishing", shownRows: 2, reviewStep: 0 }} review={review} issues={[]} needsAnswer />);
    expect(container.querySelector(".agent-done")?.textContent).toBe("One question");
    expect(screen.getByRole("status").textContent).toContain("I need one answer from you");
  });
});

describe("act 2: what the saved data shows (D-109)", () => {
  it("each step is a fact of the saved lines: retailers, lines under them, what is missing, saved", () => {
    expect(reviewSteps(review, validateReview(review))).toEqual(["1 retailer identified", "2 product lines placed under its retailer", "Every required detail found", "Saved to the retailer tables"]);
    const unclear = { ...review, rows: review.rows.map((r, i) => (i === 0 ? { ...r, quantity: { status: "unclear" as const, value: null, raw: "4?" } } : r)) } as typeof review;
    expect(reviewSteps(unclear, validateReview(unclear))[2]).toBe("1 detail needs your input");
  });

  it("shows the step on the Review bar, and the store's name; nothing can be changed", () => {
    const { container } = render(<AgentReviewing review={review} issues={[]} step={1} />);
    expect(container.querySelector(".agent-progress-name")?.textContent).toBe("Review Document");
    expect(container.querySelector(".agent-progress-step")?.textContent).toBe("2 product lines placed under its retailer");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Raju General Store");
    expect(container.querySelector("button, select, input")).toBeNull();
  });
});

describe("a stopped reading (D-109)", () => {
  const props = { fileName: "slip.jpg", reason: "The document could not be read.", busy: false, onRetry: vi.fn(), onManual: vi.fn(), onCancel: vi.fn() };

  it("stops the bar where the server's last step left it, says why, and is never a completion", () => {
    const { container } = render(<AgentStopped {...props} stage="reading" />);
    expect(container.querySelector(".agent-progress-step")?.textContent).toBe("Reading document — stopped");
    expect(Number.parseFloat(container.querySelector<HTMLElement>(".agent-progress-fill")!.style.width)).toBe(33.3);
    expect(container.querySelector('[data-stage="reading"]')?.getAttribute("data-state")).toBe("failed");
    expect(container.querySelector(".agent-progress")?.className).toContain("stopped");
    expect(screen.getByRole("alert").textContent).toBe("slip.jpg could not be processed. The document could not be read.");
    expect(container.textContent).not.toMatch(/Its Done|processed and saved|Saved to/);
  });

  it("offers the same ways on: retry, enter by hand, or cancel", () => {
    render(<AgentStopped {...props} stage={undefined} />);
    screen.getByRole("button", { name: "Retry extraction" }).click();
    screen.getByRole("button", { name: "Enter manually instead" }).click();
    screen.getByRole("button", { name: "Cancel upload" }).click();
    expect([props.onRetry, props.onManual, props.onCancel].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });
});

describe("returning through Retailers", () => {
  const at = Date.parse("2026-11-05T10:00:00Z");
  const doc = (id: string, status: string, minutesAgo: number) => {
    const t = new Date(at - minutesAgo * 60_000).toISOString();
    return { id, status, createdAt: t, updatedAt: t };
  };

  it("finds the document being read", () => {
    expect(documentBeingRead([doc("a", "in_review", 1), doc("b", "extracting", 1)], at)).toBe("b");
  });

  it("does not send anyone to a read the server has given up on", () => {
    expect(documentBeingRead([doc("b", "extracting", 6)], at)).toBeNull();
  });

  it("none being read", () => {
    expect(documentBeingRead([doc("a", "in_review", 1)], at)).toBeNull();
  });
});

describe("the timeline follows the server's progress events (D-124)", () => {
  const at = "2026-11-13T09:00:00.000Z";
  const e = (kind: ProgressEvent["kind"], extra: Record<string, unknown> = {}) => ({ id: `x:${kind}:${JSON.stringify(extra)}`, kind, at, ...extra }) as ProgressEvent;
  const started = () => new Date().toISOString();

  it("the bar's step comes from the events, not from a timer", () => {
    const { container, rerender } = render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} stage="received" events={[e("received"), e("reading_started", { reader: "primary", retry: false })]} />);
    expect(container.querySelector(".agent-progress-step")!.textContent).toBe("Reading document");
    expect(container.querySelector('[data-stage="reading"]')?.getAttribute("data-state")).toBe("active");
    rerender(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable={false} stage="received" events={[e("received"), e("reading_started", { reader: "primary", retry: false }), e("document_read", { reader: "primary", sections: 2, lines: 3 }), e("saving", { combined: true })]} />);
    expect(container.querySelector(".agent-progress-step")!.textContent).toBe("Identifying retailer and products");
    expect(container.querySelector('[data-stage="reading"]')?.getAttribute("data-state")).toBe("done");
    expect(container.querySelector('[data-stage="saving"]')?.getAttribute("data-state")).toBe("active");
    expect(container.querySelector('[data-stage="complete"]')?.getAttribute("data-state")).toBe("waiting");
    // Gemini's path keeps its one combined sentence for placing, checking and saving.
    expect(screen.getByRole("status").textContent).toBe("Information extracted from slip.jpg. Placing it under each retailer and saving it.");
  });

  it("a busy reader, the fallback and the section checks are said as they are stored", () => {
    expect(timelineStatus([e("received"), e("reading_waiting", { retryAt: at, reason: "busy" })], "slip.jpg")).toMatch(/^The reader is busy right now\. I'll try slip\.jpg again at .+, and read it another way if it is still busy\.$/);
    expect(timelineStatus([e("fallback_started", { reason: "quota" })], "slip.jpg")).toBe("The main reader is out of capacity for today, so I'm reading slip.jpg another way. You'll check every value before you approve anything.");
    expect(timelineStatus([e("checks_started", { sections: 3 }), e("retailer_checked", { section: 0, name: "Raju", outcome: "known" })], "slip.jpg")).toBe("Checking 3 shops and their products against your records.");
    expect(timelineStatus([e("consolidation_started")], "slip.jpg")).toBe("Both checks are done. Bringing them together.");
    expect(timelineStatus([e("step_retrying", { what: "saving", attempt: 2 })], "slip.jpg")).toBe("A step was interrupted, so I'm doing it again (attempt 2). Nothing is lost.");
    expect(timelineStatus([e("reading_started", { reader: "primary", retry: false })], "slip.jpg")).toBeNull(); // the stage's own words
  });

  it("a stopped reading's bar stops where the events say it got to", () => {
    const { container } = render(<AgentStopped fileName="slip.jpg" stage={undefined} events={[e("received"), e("reading_started", { reader: "primary", retry: false }), e("failed", { reason: "not_readable", canRetry: true })]} reason="Could not read." busy={false} onRetry={() => {}} onManual={() => {}} onCancel={() => {}} />);
    expect((container.querySelector(".agent-progress-fill") as HTMLElement).style.width).toBe("33.3%");
    expect(container.querySelector(".agent-progress-step")!.textContent).toBe("Reading document — stopped");
    expect(container.querySelector('[data-stage="reading"]')?.getAttribute("data-state")).toBe("failed");
    expect(container.querySelector('[data-stage="identifying"]')?.getAttribute("data-state")).toBe("waiting");
    expect(container.querySelector("[data-active-stage]")).toBeNull();
  });
});
