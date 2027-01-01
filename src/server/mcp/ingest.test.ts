import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    expect(view.batch.review?.understanding?.documentDate).toBe("2026-10-17");
    expect(view.batch.review?.understanding?.placements[0]?.decision).toBe("new");
    expect(view.batch.extraction).toBeNull();

    const retailers = await getService().forActor(DEV_ACTOR).retailers();
    const verma = retailers.find((retailer) => retailer.name === "Verma Kirana Store");
    expect(verma?.pending.some((document) => document.batchId === saved.batchId)).toBe(true);
    expect(verma?.products.some((product) => product.name === "Tata Salt 1 kg" && product.quantity === 20)).toBe(true);

    const approved = await getService().forActor(DEV_ACTOR).confirm(saved.batchId, view.batch.revision);
    expect(approved.batch.status).toBe("populated");
    expect(approved.orders[0]?.header.partyName).toBe("Verma Kirana Store");
    expect(approved.orders[0]?.lines[0]).toMatchObject({ itemName: "Tata Salt 1 kg", qnty: 20, rate: 28 });

    const again = await ingestConfirmedInvoice(DEV_ACTOR, kirana);
    expect(again.duplicate).toBe(true);
    expect(again.batchId).toBe(saved.batchId);

    const listed = await listInvoices(DEV_ACTOR, { retailer: "Verma" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.invoiceNumber).toBe("KS-0187");
  });

  it("links a Claude invoice to a retailer already on record", async () => {
    const first = await ingestConfirmedInvoice(DEV_ACTOR, { ...kirana, invoice_number: "KS-0188" });
    const second = await ingestConfirmedInvoice(DEV_ACTOR, { ...kirana, invoice_number: "KS-0189", vendor_name: "verma kirana store" });
    const view = await getService().forActor(DEV_ACTOR).view(second.batchId);
    expect(view.batch.review?.groups[0]?.retailerName.value).toBe("Verma Kirana Store");
    expect(view.batch.review?.understanding?.placements[0]?.decision).toBe("known");
    const retailers = await getService().forActor(DEV_ACTOR).retailers();
    const matches = retailers.filter((retailer) => retailer.key === "verma kirana store");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.pending.map((document) => document.batchId).sort()).toEqual([first.batchId, second.batchId].sort());

    const sharma = await ingestConfirmedInvoice(DEV_ACTOR, { ...kirana, invoice_number: "SYN-0857", vendor_name: "Sharma Kirana Store" });
    const sharmaView = await getService().forActor(DEV_ACTOR).view(sharma.batchId);
    expect(sharmaView.batch.review?.understanding?.placements[0]?.decision).toBe("new");
    const listed = await getService().forActor(DEV_ACTOR).retailers();
    expect(listed.some((retailer) => retailer.name === "Sharma Kirana Store" && retailer.pending.some((document) => document.batchId === sharma.batchId))).toBe(true);
  });

  it("links an invoice that was stored before retailer placement ran", async () => {
    const saved = await ingestConfirmedInvoice(DEV_ACTOR, kirana);
    const file = path.join(dir, "db.json");
    const db = JSON.parse(await readFile(file, "utf8")) as { batches: Record<string, { review: { understanding?: unknown } }> };
    delete db.batches[saved.batchId]!.review.understanding;
    await writeFile(file, JSON.stringify(db));
    delete globals.batchService;
    delete globals.repo;
    delete globals.agentService;

    const retailers = await getService().forActor(DEV_ACTOR).retailers();
    expect(retailers.some((retailer) => retailer.name === "Verma Kirana Store" && retailer.pending.some((document) => document.batchId === saved.batchId))).toBe(true);
    const repaired = await getService().forActor(DEV_ACTOR).view(saved.batchId);
    expect(repaired.batch.review?.understanding?.documentDate).toBe("2026-10-17");
    expect(repaired.batch.review?.understanding?.placements[0]?.decision).toBe("new");
  });
});
