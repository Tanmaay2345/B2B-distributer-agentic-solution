import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { usePreparedStatements } from "./adapters/postgres";
import { FixtureExtractor } from "./extractors/fixture";
import { BatchService } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

/**
 * Supabase round trips (OPEN-Q54): every database call costs ≈150–300 ms from the app, so an operation
 * loads its document once, and prepared statements are used except behind the transaction pooler.
 */
describe("prepared statements", () => {
  it("on for direct connections and the session pooler (5432); off for the transaction pooler (6543) and unparseable URLs", () => {
    expect(usePreparedStatements("postgresql://postgres:x@db.abc.supabase.co:5432/postgres")).toBe(true);
    expect(usePreparedStatements("postgresql://postgres.abc:x@aws-0-ap-south-1.pooler.supabase.com:5432/postgres")).toBe(true);
    expect(usePreparedStatements("postgresql://postgres.abc:x@aws-0-ap-south-1.pooler.supabase.com:6543/postgres")).toBe(false);
    expect(usePreparedStatements("not a url")).toBe(false);
  });
});

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [{ product_name: f("Dettol Soap 75g"), quantity: f("1"), unit: f("box"), selling_rate: f(null), discount_or_scheme: f(null) }] }],
  unassigned_rows: [],
  document_notes: [],
};

describe("one document load per operation", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "kirana-trips-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("a command, a rejection and a confirmation each read the document once", async () => {
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    const a = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: new FixtureExtractor(SLIP), interpreter: new RuleBasedInterpreter() }).forActor({ userId: "u", orgId: "o" });
    const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), originalName: "s.png" });
    const { id } = await a.runExtraction(up.id);
    const loads = vi.spyOn(repo, "getBatch");
    const command = async () => {
      const o = await a.interpretCommand(id, { text: "Change Dettol quantity to 2 for Raju General Store" });
      if (o.status !== "proposal_created") throw new Error(o.status);
      return o.proposal;
    };
    const p1 = await command();
    expect(loads).toHaveBeenCalledTimes(1);
    loads.mockClear();
    const rejected = await a.rejectProposal(id, p1.id);
    expect(loads).toHaveBeenCalledTimes(1);
    const p2 = await command();
    loads.mockClear();
    const applied = await a.confirmProposal(id, p2.id, { confirmedValue: "2" });
    expect(loads).toHaveBeenCalledTimes(1);
    // The view returned without a second load is the saved state.
    expect(applied.view.batch).toEqual((await a.view(id)).batch);
    expect(applied.view.batch.review!.rows[0].quantity.value).toBe(2);
  });
});
