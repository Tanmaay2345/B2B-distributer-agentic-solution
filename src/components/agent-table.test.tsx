// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toReviewState, type ExtractionOutput } from "@/domain/extraction";
import { documentBeingRead } from "@/domain/opening";
import { understandDocument } from "@/domain/integration";
import { AgentApplying, AgentReading } from "./agent-table";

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

  it("a return visit continues the loop where it would be, without the opening", () => {
    const { container } = render(<AgentReading fileName="slip.jpg" startedAt={new Date(Date.now() - 30_000).toISOString()} unreachable={false} />);
    const stage = container.querySelector<HTMLElement>(".agent-stage")!;
    expect(stage.className).not.toContain("intro");
    expect(Number.parseInt(stage.style.getPropertyValue("--agent-offset"))).toBeLessThan(-5000);
  });

  it("says when the server cannot be reached, without claiming the reading failed", () => {
    render(<AgentReading fileName="slip.jpg" startedAt={started()} unreachable />);
    expect(screen.getByRole("status").textContent).toContain("can't reach the server");
    expect(screen.getByRole("status").textContent).not.toMatch(/failed/i);
  });
});

describe("while saved lines are applied", () => {
  it("shows the real lines, the real store, and how far it has got", () => {
    const { container } = render(<AgentApplying flow={{ phase: "applying", shownRows: 1 }} review={review} issues={[]} needsAnswer={false} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Retailer / Raju General Store");
    expect(screen.getByRole("status").textContent).toContain("2 of 2 lines");
    expect(container.textContent).toContain("Colgate 100g");
    expect([...container.querySelectorAll("tbody tr")].map((r) => r.getAttribute("data-agent"))).toEqual(["done", "current"]);
    expect(container.textContent).not.toContain("Its Done");
  });

  it("offers no way to change or approve anything", () => {
    const { container } = render(<AgentApplying flow={{ phase: "applying", shownRows: 0 }} review={review} issues={[]} needsAnswer={false} />);
    expect(container.querySelector("select")).toBeNull();
    for (const b of container.querySelectorAll("button")) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(container.textContent).not.toMatch(/approve/i);
  });

  it("says done only in the finishing state, and asks when an answer is needed", () => {
    const { container, rerender } = render(<AgentApplying flow={{ phase: "finishing", shownRows: 2 }} review={review} issues={[]} needsAnswer={false} />);
    expect(container.querySelector(".agent-done")?.textContent).toBe("Its Done");
    rerender(<AgentApplying flow={{ phase: "finishing", shownRows: 2 }} review={review} issues={[]} needsAnswer />);
    expect(container.querySelector(".agent-done")?.textContent).toBe("One question");
    expect(screen.getByRole("status").textContent).toContain("I need one answer from you");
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
