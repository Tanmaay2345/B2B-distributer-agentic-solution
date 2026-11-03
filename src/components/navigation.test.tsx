// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEvent } from "@/domain/types";
import { ActivityPanel } from "./activity";
import { RETAILERS_HREF, RETAILERS_OVERVIEW_HREF, UPLOAD_HREF, documentHref } from "./opening";
import { DocumentList, reviewStatus } from "./status";

/**
 * D-072/D-073: the extracted information lives in Retailers (retailer-wise tables per document, plus the store
 * directory); Upload Doc only uploads; Order keeps the draft orders. Old addresses (/records…, /batches/:id,
 * /documents) keep working, the overview shows status and review status, and the activity says how each change arrived.
 */
let pathname = "/";
vi.mock("next/navigation", async (real) => ({ ...(await real<typeof import("next/navigation")>()), usePathname: () => pathname }));
afterEach(cleanup);

describe("sidebar", () => {
  it.each([
    ["/", "Upload Doc"],
    ["/retailers", "Retailers"],
    ["/retailers/documents/b1", "Retailers"],
    ["/retailers/raju%20general%20store", "Retailers"],
    ["/records/b1", "Retailers"],
    ["/batches/b1", "Retailers"],
    ["/documents", "Retailers"],
    ["/orders", "Order"],
    ["/orders/o1", "Order"],
    ["/assistant", "Voice Assistant"],
  ])("%s highlights %s, and only it", async (path, active) => {
    pathname = path;
    const { Sidebar } = await import("./sidebar");
    render(<Sidebar />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    const current = within(nav).getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page");
    expect(current.map((a) => a.textContent)).toEqual([active]);
  });

  it("lists Upload Doc, Retailers, Order, Voice Assistant — in that order, nothing else", async () => {
    pathname = "/";
    const { Sidebar } = await import("./sidebar");
    render(<Sidebar />);
    const links = within(screen.getByRole("navigation", { name: "Main" })).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Distributer Workspace", "/"],
      ["Upload Doc", UPLOAD_HREF],
      ["Retailers", RETAILERS_HREF],
      ["Order", "/orders"],
      ["Voice Assistant", "/assistant"],
    ]);
  });
});

describe("addresses", () => {
  it("a document's extracted tables open in Retailers; ids are encoded", () => {
    expect(documentHref("a3f1613f-90ef")).toBe("/retailers/documents/a3f1613f-90ef");
    expect(documentHref("a/b")).toBe("/retailers/documents/a%2Fb");
    expect(RETAILERS_OVERVIEW_HREF).toBe("/retailers?all=1");
  });

  const target = (e: unknown) => String((e as { digest?: string }).digest).split(";").slice(2, -2).join(";");
  it("/batches/:id and /records/:id (with their query), /documents and /records redirect to Retailers", async () => {
    const { default: oldDoc } = await import("@/app/batches/[id]/page");
    const { default: oldRecord } = await import("@/app/records/[id]/page");
    const { default: oldList } = await import("@/app/documents/page");
    const { default: oldRecords } = await import("@/app/records/page");
    await expect(oldDoc({ params: Promise.resolve({ id: "b1" }), searchParams: Promise.resolve({ assistant: "1" }) })).rejects.toSatisfy((e) => target(e) === "/retailers/documents/b1?assistant=1");
    await expect(oldDoc({ params: Promise.resolve({ id: "b1" }), searchParams: Promise.resolve({}) })).rejects.toSatisfy((e) => target(e) === "/retailers/documents/b1");
    await expect(oldRecord({ params: Promise.resolve({ id: "b2" }), searchParams: Promise.resolve({}) })).rejects.toSatisfy((e) => target(e) === "/retailers/documents/b2");
    await expect(oldList({ searchParams: Promise.resolve({ filter: "attention" }) })).rejects.toSatisfy((e) => target(e) === "/retailers?all=1&filter=attention");
    await expect(oldList({ searchParams: Promise.resolve({}) })).rejects.toSatisfy((e) => target(e) === "/retailers?all=1");
    await expect(oldRecords({ searchParams: Promise.resolve({}) })).rejects.toSatisfy((e) => target(e) === "/retailers?all=1");
  });
});

describe("documents overview (in Retailers)", () => {
  it("review status: to fix, ready, approved, or not in review", () => {
    expect(reviewStatus({ status: "in_review", blockingCount: 3 })).toBe("3 to fix before approval");
    expect(reviewStatus({ status: "in_review", blockingCount: 0 })).toBe("Ready to approve");
    expect(reviewStatus({ status: "populated" })).toBe("Approved — draft orders created");
    expect(reviewStatus({ status: "extracting" })).toBe("—");
  });

  it("each document shows name, upload date, status, review status, retailers and product lines; its name opens it", () => {
    render(
      <DocumentList
        initialFilter="all"
        batches={[{ id: "a3f1613f", createdAt: "2026-11-03T15:30:58Z", status: "in_review", originalName: "s02-e2e-run3.jpg", demo: false, retailerCount: 3, rowCount: 6, blockingCount: 0 }]}
      />,
    );
    const headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toEqual(["Uploaded", "File", "Status", "Review", "Next step", "Retailers", "Product lines"]);
    const row = screen.getAllByRole("row")[1];
    expect(row.textContent).toContain("Ready to approve");
    expect(within(row).getByRole("link", { name: "s02-e2e-run3.jpg" }).getAttribute("href")).toBe("/retailers/documents/a3f1613f");
    expect(within(row).getAllByRole("cell").slice(-2).map((c) => c.textContent)).toEqual(["3", "6"]);
  });
});

describe("activity history", () => {
  const ev = (id: string, via: AuditEvent["actor"]["via"], action: string, summary: string, after: unknown = null): AuditEvent =>
    ({ id, orgId: "o", at: "2026-11-03T16:00:00Z", actor: { userId: "u", via }, action, entity: { type: "batch", id: "b" }, batchId: "b", target: null, before: null, after, summary, revision: 1, requestId: null, proposalId: null }) as AuditEvent;

  it("tags every entry by how it arrived, marks undo, and shows what was said or typed", () => {
    render(
      <ActivityPanel
        events={[
          ev("1", "manual", "document_uploaded", "Uploaded s02.jpg"),
          ev("2", "system", "extraction_completed", "Extraction completed"),
          ev("3", "voice", "proposal_created", 'proposal created: Set quantity to "30"', { via: "voice", transcript: "change colgate quantity to 30 for raju general store" }),
          ev("4", "text_command", "proposal_created", 'proposal created: Set quantity to "2"', { via: "text_command", transcript: "Change Dettol quantity to 2 for Raju General Store" }),
          ev("5", "manual", "restore_field", 'Restored quantity to "1"'),
        ]}
      />,
    );
    const items = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    // Newest first.
    expect(items[0]).toMatch(/^In appUndo/);
    expect(items[1]).toMatch(/^Typed.*Typed: “Change Dettol quantity to 2 for Raju General Store”/);
    expect(items[2]).toMatch(/^Spoken.*Spoken — heard as: “change colgate quantity to 30 for raju general store”/);
    expect(items[3]).toMatch(/^Automatic.*Extraction completed/);
    expect(items[4]).toMatch(/^In app.*Uploaded s02.jpg/);
  });
});

describe("store directory cards (D-073)", () => {
  it("each store has its own card; category, contact and address show as not recorded — never assumed", async () => {
    const { RETAILER_DETAILS_NOT_RECORDED } = await import("@/domain/retailers");
    expect([...RETAILER_DETAILS_NOT_RECORDED]).toEqual(["Category", "Contact", "Address"]);
  });
});
