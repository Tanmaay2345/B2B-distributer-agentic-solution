import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scoreCodemix, type CodemixCase } from "./codemix-score";

/** Scoring of the code-mixed measurement (offline; transcripts below are hand-written examples, not Gnani output). */
const cases = (JSON.parse(readFileSync(path.join(process.cwd(), "eval/voice/codemix-cases.json"), "utf8")) as { cases: CodemixCase[] }).cases;
const c = (id: string) => cases.find((x) => x.id === id)!;

describe("code-mix scoring", () => {
  it("a Latin transcript with digits: everything found in Latin, usable by the app, WER computed", () => {
    const s = scoreCodemix(c("c01"), "raju general store ke liye colgate quantity 30 kar do");
    expect(s).toMatchObject({ retailer: "latin", product: "latin", quantity: "digits", appUsable: true });
    expect(s.scripts.latin).toBe(1);
    expect(s.wer).toBeCloseTo(0.1, 2); // "thirty" vs "30": one substitution in ten words
  });

  it("a Devanagari transcript: names found only in native script, not usable by the app, WER not comparable", () => {
    const s = scoreCodemix(c("c01"), "राजू जनरल स्टोर के लिए कोलगेट क्वांटिटी 30 कर दो");
    expect(s).toMatchObject({ retailer: "native", product: "native", quantity: "digits", appUsable: false, wer: null });
    expect(s.scripts.devanagari).toBe(1);
  });

  it("Gurmukhi number words and units are recognised as native forms", () => {
    const s = scoreCodemix(c("c02"), "ਰਾਜੂ ਜਨਰਲ ਸਟੋਰ ਲਈ ਕੋਲਗੇਟ ਦੇ ਤੀਹ ਬਾਕਸ ਐਡ ਕਰ ਦੋ");
    expect(s).toMatchObject({ retailer: "native", product: "native", quantity: "native-words", unit: "native", appUsable: false });
    expect(s.scripts.gurmukhi).toBe(1);
  });

  it("a misheard quantity (34) is missing, never counted as 30; delivery and unit are checked when expected", () => {
    const s = scoreCodemix(c("c03"), "raju general store ke liye colgate quantity 34 karo te kal delivery rakhna");
    expect(s.quantity).toBe("missing");
    expect(s.delivery).toBe("latin");
    expect(s.appUsable).toBe(false);
    expect(scoreCodemix(c("c04"), "sharma store mein 5 cartons add karo baaki kal bhejna")).toMatchObject({ retailer: "latin", product: null, quantity: "digits", unit: "latin", delivery: "latin" });
  });

  it("the case file has the four requested commands with the three language codes", () => {
    expect(cases.map((x) => x.id)).toEqual(["c01", "c02", "c03", "c04"]);
    const file = JSON.parse(readFileSync(path.join(process.cwd(), "eval/voice/codemix-cases.json"), "utf8"));
    expect(file.languageCodes).toEqual(["en-IN", "hi-IN", "pa-IN"]);
  });
});
