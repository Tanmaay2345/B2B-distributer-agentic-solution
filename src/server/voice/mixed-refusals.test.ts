import { describe, expect, it } from "vitest";
import { RuleBasedInterpreter } from "./offline";

/**
 * D-069: refusals of mixed-language commands, from real Gnani transcripts heard on Preview (2026-11-03). A word that
 * is not a retailer on the document ("file", "document") is never called a retailer; a request to change many lines
 * says so; each refusal says "Nothing was changed" once. Nothing is changed by any of them.
 */
const rules = new RuleBasedInterpreter();
const ON_DOCUMENT = { retailers: ["Annapurna Stores", "Raju General Store", "New Bharat Kirana"] } as never;
const NO_DOCUMENT = { retailers: [] } as never;
const reason = async (text: string, context = ON_DOCUMENT) => {
  const r = await rules.interpret(text, context);
  if (r.kind !== "unsupported") throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
  return r.reason;
};
const once = (s: string) => expect(s.match(/Nothing was changed/g)).toHaveLength(1);

describe('"file" is not a retailer', () => {
  it.each([
    "file mein jitane bhee quantity hai usko update kar do",
    "file mein kuch update kar do",
    "document mein yeh theek kar do",
    "is list mein badal do",
  ])("%s", async (text) => {
    for (const context of [ON_DOCUMENT, NO_DOCUMENT]) {
      const r = await reason(text, context);
      expect(r).not.toMatch(/understood the retailer/i);
      once(r);
    }
  });

  it("a name that is a retailer on the document is still named as understood", async () => {
    const r = await reason("Raju General Store ke liye kuch theek kar do");
    expect(r).toMatch(/I understood the retailer as "raju general store"/);
    once(r);
  });
});

describe("many lines at once", () => {
  it.each([
    "file mein jitane bhee quantity hai usko update kar do",
    "saari quantity update kar do",
    "sab maal ki quantity update kar do",
    "har product ki quantity kar do",
  ])("%s → one line at a time", async (text) => {
    const r = await reason(text);
    expect(r).toMatch(/^Changing many lines at once is not supported/);
    expect(r).toMatch(/ke liye <product> quantity <number> kar do/);
    once(r);
  });

  it("a supported single change is not mistaken for a bulk request, even for a product named \"All Out\"", async () => {
    expect(await rules.interpret("Raju General Store ke liye Colgate quantity tees kar do", ON_DOCUMENT)).toMatchObject({ kind: "action", action: { new_value: "30" } });
    expect(await rules.interpret("Raju General Store ke liye All Out quantity 5 kar do", ON_DOCUMENT)).toMatchObject({ kind: "action", action: { new_value: "5", product: "all out" } });
  });
});

describe("no number heard", () => {
  it('"colgate ka quantity ko update kar do": asks for the number, says "Nothing was changed" once', async () => {
    const r = await reason("colgate ka quantity ko update kar do");
    expect(r).toMatch(/No clear quantity was heard/);
    once(r);
  });
});
