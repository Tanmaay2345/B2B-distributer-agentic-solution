import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEV_ACTOR } from "@/server/auth";
import { getService } from "@/server/container";
import { ingestConfirmedInvoice, listInvoices } from "./ingest";

const kirana = {
  vendor_name: "Verma Kirana Store",
  invoice_number: "KS-0187",
  invoice_date: "17/10/2026",
  discount_percent: 5,
  discount_amount: 28,
  stated_total: 532,
  line_items: [{ description: "Tata Salt 1 kg", unit: "pcs", qty: 20, unit_price: 28 }],
};

let dir: string;
const globals = globalThis as unknown as { batchService?: unknown; repo?: unknown; agentService?: unknown };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kairo-mcp-"));
  process.env.DATA_DIR = dir;
  process.env.AUTH_MODE = "dev";
  process.env.PERSISTENCE = "local";
  process.env.EXTRACTION_PROVIDER = "disabled";
  delete globals.batchService;
  delete globals.repo;
  delete globals.agentService;
});

afterEach(async () => {
  delete globals.batchService;
  delete globals.repo;
  delete globals.agentService;
  await rm(dir, { recursive: true, force: true });
});

describe("Claude invoice ingest", () => {
  it("stores the confirmed kirana bill in review with the retailer line", async () => {
    const saved = await ingestConfirmedInvoice(DEV_ACTOR, kirana);
    expect(saved.duplicate).toBe(false);
    expect(saved.total).toBe(532);
    expect(saved.status).toBe("in_review");
    expect(saved.path).toBe(`/retailers/documents/${saved.batchId}`);

    const view = await getService().forActor(DEV_ACTOR).view(saved.batchId);
    expect(view.batch.review?.groups[0]?.retailerName.value).toBe("Verma Kirana Store");
    expect(view.batch.review?.rows[0]).toMatchObject({
      productName: { value: "Tata Salt 1 kg" },
      quantity: { value: 20 },
      unit: { value: "piece" },
      rate: { value: 28 },
    });
    expect(view.batch.review?.documentNotes).toContain("Invoice number: KS-0187");
    expect(view.batch.extraction).toBeNull();

    const again = await ingestConfirmedInvoice(DEV_ACTOR, kirana);
    expect(again.duplicate).toBe(true);
    expect(again.batchId).toBe(saved.batchId);

    const listed = await listInvoices(DEV_ACTOR, { retailer: "Verma" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.invoiceNumber).toBe("KS-0187");
  });
});
