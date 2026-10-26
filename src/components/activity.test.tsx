// @vitest-environment jsdom
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { AuditEvent } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { FixtureExtractor } from "@/server/extractors/fixture";
import { BatchService } from "@/server/service";
import { ActivityPanel } from "./activity";
import { AgentPanel } from "./review";

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{
    retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"),
    rows: [{ product_name: f("present", "Maggi 70g"), quantity: f("present", "10"), unit: f("present", "box"), selling_rate: f("missing"), discount_or_scheme: f("missing") }],
  }],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);

let dir: string;
let svc: ReturnType<BatchService["forActor"]>;
let batchId: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "activity-ui-"));
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
  });
  svc = core.forActor({ userId: "anita", orgId: "org-a" });
  batchId = (await svc.upload({ bytes: PNG, originalName: "slip.png" })).id;
  await svc.runExtraction(batchId);
});
afterEach(async () => {
  cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function correctQuantity(value: string) {
  const { batch } = await svc.view(batchId);
  await svc.edit(batchId, { op: "set_row_field", rowId: batch.review!.rows[0].id, field: "quantity", status: "present", value }, batch.revision);
}
const qty = async () => (await svc.view(batchId)).batch.review!.rows[0].quantity;

describe("activity panel", () => {
  it("lists audit events newest first with who made each change and through which channel", async () => {
    await correctQuantity("12");
    render(<ActivityPanel events={await svc.audit(batchId)} />);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toContain("anita via app");
    expect(items[0]).toMatch(/quantity/);
    expect(items.at(-1)).toContain("Uploaded slip.png");
  });

  it("offers Undo only for field corrections, and only when reverting is allowed", async () => {
    await correctQuantity("12");
    const events = await svc.audit(batchId);
    const { rerender } = render(<ActivityPanel events={events} onRevert={() => {}} />);
    expect(screen.getAllByRole("button", { name: /^Undo:/ })).toHaveLength(1);
    rerender(<ActivityPanel events={events} />);
    expect(screen.queryByRole("button", { name: /^Undo:/ })).toBeNull();
  });

  it("Undo creates a server proposal; the value is restored only after confirmation", async () => {
    await correctQuantity("12");
    const proposals: string[] = [];
    const onRevert = vi.fn(async (e: AuditEvent) => {
      const outcome = await svc.proposeRevert(batchId, e.id);
      if (outcome.status === "proposal_created") proposals.push(outcome.proposal.id);
    });
    render(<ActivityPanel events={await svc.audit(batchId)} onRevert={onRevert} />);
    await userEvent.setup().click(screen.getByRole("button", { name: /^Undo:/ }));
    await vi.waitFor(() => expect(proposals).toHaveLength(1));
    expect((await qty()).value).toBe(12); // not applied yet

    await svc.confirmProposal(batchId, proposals[0]);
    const restored = await qty();
    expect(restored.value).toBe(10);
    expect(restored.source).toBe("extracted"); // back to the original AI reading
  });
});

describe("approval guard", () => {
  it("keeps Approve disabled and says why while a proposed change is undecided", async () => {
    const { proposed } = await svc.view(batchId);
    expect(proposed!.canConfirm).toBe(true);
    const props = { proposed: proposed!, busy: false, correcting: false, onApprove: () => {}, onCancel: () => {}, onRequestCorrection: () => {} };
    const { rerender } = render(<AgentPanel {...props} blockedReason="Decide on the proposed change below before approving." />);
    expect((screen.getByRole("button", { name: "Approve & populate" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Decide on the proposed change below before approving.")).toBeTruthy();
    rerender(<AgentPanel {...props} />);
    expect((screen.getByRole("button", { name: "Approve & populate" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
