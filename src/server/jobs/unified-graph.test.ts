import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { planNarration } from "@/domain/narration";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService } from "../service";

/**
 * D-131 (orchestration harness, M4): with JOB_SECTION_CHECKS=all, Gemini's reading goes through the same graph as the
 * fallback's — read → per-section retailer and product checks side by side → consolidation → one save — with the
 * organisation's records loaded once per job. The default keeps D-123 (checks on the fallback path only).
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (p: string, q: string) => ({ product_name: f(p), quantity: f(q), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const group = (name: string, rows: ReturnType<typeof row>[]) => ({ retailer_name: f(name), delivery_date_or_instructions: none, rows });
const EARLIER: ExtractionOutput = { is_sales_document: true, retailer_groups: [group("Raju General Store", [row("Maggi Masala 70g", "10")])], unassigned_rows: [], document_notes: [] };
const THREE: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [group("1) raju general store", [row("maggi masala 70g", "5")]), group("Patel Kirana", [row("Tata Salt 1kg", "3")]), group("Sharma Stores", [row("Surf Excel 500g", "2")])],
  unassigned_rows: [row("Lux Soap", "12")],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };

class CountingRepository extends JsonFileRepository {
  listings = 0;
  inGetJob = 0;
  mostInGetJob = 0;
  override async listBatches(orgId: string, options?: { edits?: boolean }) {
    this.listings++;
    void options;
    return super.listBatches(orgId);
  }
  override async getJob(id: string) {
    this.inGetJob++;
    this.mostInGetJob = Math.max(this.mostInGetJob, this.inGetJob);
    try {
      await new Promise((r) => setTimeout(r, 15)); // long enough for side-by-side steps to overlap here
      return await super.getJob(id);
    } finally {
      this.inGetJob--;
    }
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "graph-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(answers: ExtractionOutput[], sectionChecks?: "fallback" | "all") {
  const repo = new CountingRepository(path.join(dir, "db.json"));
  let n = 0;
  const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: async () => answers[Math.min(n++, answers.length - 1)] };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, sleep: async () => {}, documentJobs: true, sectionChecks });
  return { repo, s: service.forActor(ANITA), reads: () => n };
}
async function read(s: ReturnType<typeof setup>["s"], i: number) {
  const b = await s.upload({ bytes: PNG(i), originalName: `slip-${i}.png` });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  return b.id;
}
const shape = (steps: { step: string; stepKey: string }[]) => steps.map((x) => `${x.step}${x.stepKey ? `:${x.stepKey}` : ""}`).sort();

describe("one graph for both readers (D-131)", () => {
  it("Gemini's reading: per-section checks side by side, consolidation, one save; the path stays primary; nothing approved", async () => {
    const { s, repo, reads } = setup([EARLIER, THREE], "all");
    await read(s, 1); // the earlier document puts "Raju General Store" and "Maggi Masala 70g" on record
    repo.mostInGetJob = 0;
    const listingsBefore = repo.listings;
    const id = await read(s, 2);
    const [job] = await s.jobs(id);
    expect(job.path).toBe("primary");
    expect(shape(job.steps)).toEqual(
      ["read_document", "identify_retailer:s0", "identify_retailer:s1", "identify_retailer:s2", "recognise_products:s0", "recognise_products:s1", "recognise_products:s2", "recognise_products:unassigned", "consolidate", "save_reading"].sort(),
    );
    expect(job.steps.every((x) => x.status === "succeeded" && x.attempt === 1)).toBe(true);
    expect(reads()).toBe(2); // each document read once
    expect(repo.mostInGetJob).toBeGreaterThanOrEqual(2); // measured: section checks ran at the same time
    // One load of the organisation's records for all seven checks, one for the save (before: one per check).
    expect(repo.listings - listingsBefore).toBe(2);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => [g.retailerName.value, g.retailerName.raw])).toEqual([
      ["Raju General Store", "1) raju general store"], // the record's spelling; what Gemini read is kept
      ["Patel Kirana", "Patel Kirana"],
      ["Sharma Stores", "Sharma Stores"],
    ]);
    expect(view.batch.review!.rows.filter((r) => r.groupId === view.batch.review!.groups[0].id).map((r) => r.productName.value)).toEqual(["Maggi Masala 70g"]);
    expect(view.orders).toEqual([]);
    expect(((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood")).toHaveLength(1);
  });

  it("the progress events describe the real graph: separate checks, not one combined update", async () => {
    const { s } = setup([THREE], "all");
    const id = await read(s, 3);
    const events = (await s.view(id)).progress;
    expect(events.map((e) => e.kind)).toEqual(["received", "reading_started", "document_read", "checks_started", "retailer_checked", "products_checked", "retailer_checked", "products_checked", "retailer_checked", "products_checked", "products_checked", "consolidation_started", "consolidated", "saving", "saved"]);
    expect(events.find((e) => e.kind === "saving")).toMatchObject({ combined: false });
    // Narration follows the events: the read, the checks, then combining and saving (no "one combined update").
    const listen = (cuts: number[]) => {
      const said = new Set<string>();
      return cuts.map((upTo) => {
        const lines = planNarration(events.slice(0, upTo), said);
        lines.flatMap((l) => l.ids).forEach((x) => said.add(x));
        return lines.map((l) => l.kind);
      });
    };
    // Status checks that see: the read; the checks start; the checks and consolidation; the save (arriving on its own).
    expect(listen([3, 4, 13, 14, 15])).toEqual([["read"], ["checks"], ["combined_saving"], [], ["saved"]]);
    // Consolidation and the save seen in the same check: one line, as on the fallback path.
    expect(listen([3, 4, 14, 15])).toEqual([["read"], ["checks"], ["combined_saving"], ["saved"]]);
  });

  it("by default nothing changes: Gemini's reading is read, then saved (checks only on the fallback path)", async () => {
    const { s, repo } = setup([THREE]);
    const before = repo.listings;
    const id = await read(s, 4);
    expect(shape((await s.jobs(id))[0].steps)).toEqual(["read_document", "save_reading"]);
    expect(repo.listings - before).toBe(1);
    expect((await s.view(id)).progress.find((e) => e.kind === "saving")).toMatchObject({ combined: true });
  });
});
