import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { testFaultFor } from "@/server/extractors/test-faults";
import { bytesFor, expectedFor, providerKeysProblem, REAL_CASES, realRunCeiling, sameKeyAsEnvFile } from "./real-provider-plan";
import { expectedOutput, loadCases } from "./synthetic";

/** D-142: the real-provider plan (no provider is called here). */
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("the real-provider plan (D-142)", () => {
  it("seven synthetic cases; markers only where Cloud Vision should read or a refusal is expected", () => {
    expect(REAL_CASES.map((c) => [c.id, c.via])).toEqual([["R1", "gemini"], ["R2", "gemini"], ["R3", "cloud-vision"], ["R4", "cloud-vision"], ["R5", "cloud-vision"], ["R6", "refused"], ["R7", "refused"]]);
    for (const c of REAL_CASES) expect(Boolean(testFaultFor(c.name))).toBe(c.via === "cloud-vision" || c.id === "R6");
    const known = new Set(loadCases().map((c) => c.id));
    for (const c of REAL_CASES) for (const s of c.slips) expect(known.has(s)).toBe(true);
  });

  it("a PDF's answer key is its pages' keys in page order; a single slip's is its own", () => {
    const cases = loadCases();
    const r5 = expectedFor(REAL_CASES.find((c) => c.id === "R5")!, cases);
    const [p1, p2] = ["s01-single-store-clean", "s03-ambiguous-row"].map((id) => expectedOutput(cases.find((c) => c.id === id)!));
    expect(r5.retailer_groups).toEqual([...p1.retailer_groups, ...p2.retailer_groups]);
    expect(r5.unassigned_rows).toEqual([...p1.unassigned_rows, ...p2.unassigned_rows]);
    expect(expectedFor(REAL_CASES[0], cases)).toEqual({ ...expectedOutput(cases.find((c) => c.id === "s02-three-stores")!), document_notes: [] });
  });

  it("the PDFs have exactly their pages; the duplicate is byte-identical to R1; the others all differ", async () => {
    const { PDFDocument } = await import("pdf-lib");
    for (const id of ["R5", "R6"]) {
      const c = REAL_CASES.find((x) => x.id === id)!;
      const doc = await PDFDocument.load(await bytesFor(c));
      expect(doc.getPageCount()).toBe(c.slips.length);
    }
    const hashes = await Promise.all(REAL_CASES.map(async (c) => sha(await bytesFor(c))));
    expect(hashes[6]).toBe(hashes[0]);
    expect(new Set(hashes.slice(0, 6)).size).toBe(6);
  }, 30_000); // builds seven files, two of them PDFs of 1 MB slips: seconds under a busy full suite

  it("the ceiling: 2 Gemini readings × 3 requests × (6,000 + 16,000 tokens); Cloud Vision 6 pages × 2 attempts (its 4, plus R1 and R2 should Gemini really fail)", () => {
    expect(realRunCeiling("gemini-3.5-flash", undefined, new Date("2026-11-14"))).toEqual({ gemini: 0.387, vision: 0.018, total: 0.405 });
    expect(realRunCeiling("an-unlisted-model")).toBeNull();
  });

  it("the Production-key guard: the same key is caught however .env.local writes it; another key or none is not", () => {
    const key = "placeholder-key-not-real-0001";
    for (const written of [key, `"${key}"`, `'${key}'`, `  ${key}  `, `" ${key} "`]) expect(sameKeyAsEnvFile(`OTHER=1\nGEMINI_API_KEY=${written}\n`, key)).toBe(true);
    expect(sameKeyAsEnvFile(`  GEMINI_API_KEY=${key}`, key)).toBe(true);
    expect(sameKeyAsEnvFile(`GEMINI_API_KEY=placeholder-key-not-real-0002`, key)).toBe(false);
    expect(sameKeyAsEnvFile(`GEMINI_API_KEY=`, key)).toBe(false);
    expect(sameKeyAsEnvFile(`NOTHING=here`, key)).toBe(false);
  });

  it("the keys used must be exactly those in .env.providers.local, never a value from the shell, never .env.local's Gemini key", () => {
    const G = "placeholder-gemini-not-real-0004";
    const V = "placeholder-vision-not-real-0004";
    const file = `GEMINI_API_KEY="${G}"\nGOOGLE_CLOUD_VISION_API_KEY=${V}\n`;
    const env = (g?: string, v?: string) => ({ GEMINI_API_KEY: g, GOOGLE_CLOUD_VISION_API_KEY: v }) as unknown as NodeJS.ProcessEnv;
    expect(providerKeysProblem(env(G, V), file, null)).toBeNull();
    expect(providerKeysProblem(env(G, V), file, "GEMINI_API_KEY=placeholder-production-key-0004")).toBeNull();
    expect(providerKeysProblem(env(G, V), null, null)).toMatch(/Create \.env\.providers\.local/);
    expect(providerKeysProblem(env(G, V), `GEMINI_API_KEY=${G}`, null)).toMatch(/GOOGLE_CLOUD_VISION_API_KEY is not written/);
    // A key exported in the shell wins over the file with node --env-file: refused, named, value never shown.
    const shell = providerKeysProblem(env("placeholder-production-key-0004", V), file, null)!;
    expect(shell).toMatch(/GEMINI_API_KEY in this terminal differs.*unset GEMINI_API_KEY/);
    expect(shell).not.toMatch(/placeholder/);
    expect(providerKeysProblem(env(G, undefined), file, null)).toMatch(/GOOGLE_CLOUD_VISION_API_KEY in this terminal differs/);
    // The test file holding the same Gemini key as .env.local: refused.
    expect(providerKeysProblem(env(G, V), file, `GEMINI_API_KEY='${G}'`)).toMatch(/is the one in \.env\.local/);
  });
});
