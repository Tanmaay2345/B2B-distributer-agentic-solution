// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentList, StatusStepper, type BatchSummary } from "./status";

afterEach(cleanup);

const doc = (id: string, status: string, over: Partial<BatchSummary> = {}): BatchSummary => ({
  id, status, createdAt: "2026-10-22T05:00:00.000Z", originalName: `${id}.png`, demo: false, retailerCount: 1, rowCount: 2, ...over,
});

const names = () => screen.queryAllByRole("link").map((a) => a.textContent);

describe("document list", () => {
  const batches = [doc("a", "in_review"), doc("b", "populated"), doc("c", "extraction_failed"), doc("d", "cancelled", { demo: true })];

  it("opens on the documents that need action, with the next step for each", () => {
    render(<DocumentList batches={batches} />);
    expect(screen.getByRole("button", { name: "Needs action (2)" }).getAttribute("aria-pressed")).toBe("true");
    expect(names()).toEqual(["a.png", "c.png"]);
    const row = screen.getByRole("link", { name: "c.png" }).closest("tr")!;
    expect(within(row).getByText("Retry, or enter manually")).toBeTruthy();
    expect(screen.getByRole("link", { name: "a.png" }).getAttribute("href")).toBe("/retailers/documents/a");
  });

  it("filters by status and shows all documents on request", async () => {
    const user = userEvent.setup();
    render(<DocumentList batches={batches} />);
    await user.click(screen.getByRole("button", { name: "Orders populated (draft) (1)" }));
    expect(names()).toEqual(["b.png"]);
    await user.click(screen.getByRole("button", { name: "All (4)" }));
    expect(names()).toEqual(["a.png", "b.png", "c.png", "d.png"]);
    expect(screen.getByText("DEMO DATA")).toBeTruthy();
  });

  it("shows everything when nothing needs action, and only offers filters that have documents", () => {
    render(<DocumentList batches={[doc("b", "populated")]} />);
    expect(screen.getByRole("button", { name: "All (1)" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: /Cancelled/ })).toBeNull();
    expect(names()).toEqual(["b.png"]);
  });
});

describe("status stepper", () => {
  it("marks the current step for assistive technology", () => {
    render(<StatusStepper status="in_review" manual={false} />);
    const current = screen.getByRole("list", { name: "Processing status" }).querySelector('[aria-current="step"]')!;
    expect(current.textContent).toContain("Review");
    expect(current.textContent).toContain("in progress");
  });

  it("states that reading stopped when extraction failed", () => {
    render(<StatusStepper status="extraction_failed" manual={false} />);
    expect(screen.getByText(/Reading failed/).textContent).toContain("stopped");
  });
});
