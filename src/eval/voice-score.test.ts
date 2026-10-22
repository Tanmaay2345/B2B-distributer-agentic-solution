import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { toReviewState } from "@/domain/extraction";
import { expectedOutput, loadCases } from "./synthetic";
import { numbersIn, scoreClip, summarise, type VoiceCase } from "./voice-score";

/**
 * Voice evaluation scoring (DESIGN.md §J.0.6): transcription, parsing, entity resolution
 * and end to end are scored separately. In memory only — no repository, service or executor.
 */

const DIR = path.join(process.cwd(), "eval/voice");
const { cases } = JSON.parse(readFileSync(path.join(DIR, "cases.json"), "utf8")) as { cases: VoiceCase[] };
const known = JSON.parse(readFileSync(path.join(DIR, "known-transcripts.json"), "utf8")).transcripts as Record<string, { transcript: string }>;
const byId = (id: string) => cases.find((c) => c.id === id)!;
let n = 0;
const state = () => toReviewState(expectedOutput(loadCases().find((c) => c.id === "s02-three-stores")!), () => `s-${n++}`);

describe("numbers heard in a transcript", () => {
  it.each([
    ["change colgate quantity to 30 for raju general store", ["30"]],
    ["change colagate quantity to 34 raju general store", ["34"]],
    ["to thirty for raju", ["30"]],
    ["to thirty four for raju", ["34"]],
    ["set atta to three hundred", ["300"]],
    ["set dettol to 13", ["13"]],
    ["quantity 30 40", ["30", "40"]],
    ["approve this order", []],
  ])("%j → %j", (t, expected) => expect(numbersIn(t)).toEqual(expected));
});

describe("scoring layers", () => {
  it("a perfect transcript passes every layer", async () => {
    for (const c of cases) {
      const s = await scoreClip(c, c.text, state());
      expect(s.transcription.wer).toBe(0);
      if (s.endToEnd !== null) expect([c.id, s.endToEnd, s.strict]).toEqual([c.id, true, true]);
    }
  });

  it("the real Stage A transcript: 34 for 30 is a quantity error, 'colagate' a product error, and the command fails end to end although it parsed", async () => {
    const s = await scoreClip(byId("v01"), known.v01.transcript, state());
    expect(s.transcription).toMatchObject({ exact: false, numbersHeard: ["34"], quantity: false, product: false, retailer: true });
    expect(s.transcription.wer).toBeCloseTo(3 / 9);
    expect(s.parsing.intent).toBe(true); // the parser accepted the sentence…
    expect(s.resolution).toMatchObject({ outcome: "clarification (product, not_found)", product: false, retailer: true, quantity: false });
    expect(s.endToEnd).toBe(false); // …but that is not counted as success
    expect(s.strict).toBe(false);
  });

  it("a correctly spelled product with a misheard number still fails: the proposal would set the wrong quantity", async () => {
    const s = await scoreClip(byId("v01"), "change colgate quantity to 34 for raju general store", state());
    expect(s.transcription).toMatchObject({ quantity: false, product: true, retailer: true });
    expect(s.resolution).toMatchObject({ outcome: "proposal", product: true, retailer: true, quantity: false, proposed: { product: "Colgate 100g", retailer: "Raju General Store", value: "34" } });
    expect(s.endToEnd).toBe(false);
  });

  it("spoken number words count as the right quantity", async () => {
    const s = await scoreClip(byId("v01"), "change colgate quantity to thirty for raju general store", state());
    expect(s.transcription.quantity).toBe(true);
    expect(s.endToEnd).toBe(true);
  });

  it("two numbers are a quantity error", async () => {
    const s = await scoreClip(byId("v01"), "change colgate quantity to 30 40 for raju general store", state());
    expect(s.transcription.quantity).toBe(false);
    expect(s.parsing.intent).toBe(false);
    expect(s.endToEnd).toBe(false);
  });

  it("a misspelling rescued by name matching is end-to-end correct but not strict, and the product counts as misheard", async () => {
    const s = await scoreClip(byId("v03"), "move hide and sik to annapurna stores", state());
    expect(s.transcription.product).toBe(false);
    expect(s.resolution).toMatchObject({ outcome: "proposal", product: true, retailer: true });
    expect(s.endToEnd).toBe(true);
    expect(s.strict).toBe(false);
  });

  it("a wrong retailer is a retailer error even when the product is right", async () => {
    const s = await scoreClip(byId("v09"), "set the quantity of dettol soap to 13 for new bharat kirana", state());
    expect(s.transcription.retailer).toBe(false);
    expect(s.resolution.retailer).toBe(false);
    expect(s.endToEnd).toBe(false);
  });

  it("a misheard question is an intent error", async () => {
    const s = await scoreClip(byId("v02"), "show all products that need a view", state());
    expect(s.parsing.intent).toBe(false);
    expect(s.endToEnd).toBe(false);
  });

  it("the Hindi clip is scored on transcription only", async () => {
    const s = await scoreClip(byId("v10"), "कोलगेट की क्वांटिटी तीस कर दो", state());
    expect(s.endToEnd).toBeNull();
    expect(s.transcription.exact).toBe(true);
  });

  it("summaries count only applicable clips", async () => {
    const st = state();
    const scores = await Promise.all(cases.map((c) => scoreClip(c, c.id === "v01" ? known.v01.transcript : c.text, st)));
    expect(summarise(scores)).toMatchObject({
      clips: 10,
      quantityHeard: { correct: 2, of: 3 },
      productHeard: { correct: 3, of: 4 },
      retailerHeard: { correct: 4, of: 4 },
      intentParsed: { correct: 9, of: 9 },
      productResolved: { correct: 3, of: 4 },
      retailerResolved: { correct: 4, of: 4 },
      quantityProposed: { correct: 2, of: 3 },
      endToEnd: { correct: 8, of: 9 },
      strict: { correct: 8, of: 9 },
    });
  });
});

describe("isolation", () => {
  it("scoring never changes the document it is scored against", async () => {
    const st = state();
    const before = structuredClone(st);
    for (const c of cases) await scoreClip(c, c.id === "v01" ? known.v01.transcript : c.text, st);
    expect(st).toEqual(before);
  });

  it("the scorer and the eval script use no repository, service, storage or executor", () => {
    for (const file of ["src/eval/voice-score.ts", "scripts/voice-eval.ts"]) {
      const src = readFileSync(path.join(process.cwd(), file), "utf8");
      const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
      expect(imports.filter((i) => /adapters|service|container|repository|storage/.test(i))).toEqual([]);
      expect(src).not.toMatch(/applyEdit|applyReviewOp|confirmProposal|saveBatch/);
    }
  });

  it("only the 10 synthetic clips listed in cases.json can be sent", () => {
    expect(cases.map((c) => c.id)).toEqual(["v01", "v02", "v03", "v04", "v05", "v06", "v07", "v08", "v09", "v10"]);
    const script = readFileSync(path.join(process.cwd(), "scripts/voice-eval.ts"), "utf8");
    // Synthetic clips, or (with --own) the git-ignored folder of your own recordings — nothing else.
    expect(script).toMatch(/const clipsDir = own \? OWN_DIR : path\.join\(DIR, "clips"\);/);
    expect(script).toMatch(/const OWN_DIR = path\.join\(process\.cwd\(\), "eval\/private\/voice-own"\);/);
    expect(script).toMatch(/path\.join\(clipsDir, `\$\{c\.id\}\.wav`\)/);
    expect(script).toMatch(/const HARD_CAP = 20;/);
  });
});
