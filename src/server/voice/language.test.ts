import { describe, expect, it } from "vitest";
import { GNANI_REPLY_VOICE, detectLanguage, type ReplyLanguage } from "./language";

/** D-082: the language of a command, read from its grammar words and script. No network. */
const NAMES = ["Raju General Store", "Annapurna Stores", "Colgate 100g", "Maggi 70g", "Surf Excel 1kg"];
const of = (text: string, previous?: ReplyLanguage) => detectLanguage(text, { names: NAMES, previous });

describe("language detection", () => {
  it.each<[string, ReplyLanguage]>([
    ["Change Colgate quantity to 32", "en"],
    ["Show me what is missing", "en"],
    ["Colgate ki quantity battis kar do", "hi"],
    ["Colgate di quantity battī kar deo", "pa"],
    ["Raju store mein Colgate ki quantity 32 kar do", "hinglish"],
    ["Raju store vich Colgate di quantity 32 kar deo", "pa-en"],
    // The user's mixed examples: English words in Hindi or Punjabi grammar are not English intent.
    ["Raju store mein Colgate ka stock update kar do", "hinglish"],
    ["Raju store vich Maggi de five packets add kar deo", "pa-en"],
    ["Annapurna mein Surf Excel quantity ten kar do", "hinglish"],
    // Script decides, whatever the grammar words.
    ["Colgate की quantity 32 कर दो", "hi"],
    ["Colgate ਦੀ quantity 32 ਕਰ ਦਿਓ", "pa"],
  ])("%j → %s", (text, language) => {
    const c = of(text);
    expect(c).toMatchObject({ language, reply: language, source: "transcript", transcript: text });
  });

  it("keeps everything about the command together: mix, script, confidence and the words as heard", () => {
    expect(of("Raju store vich Colgate di quantity 32 kar deo")).toEqual({
      language: "pa-en",
      mix: ["pa", "en"],
      reply: "pa-en",
      script: "roman",
      replyScript: "roman",
      confidence: "high",
      source: "transcript",
      transcript: "Raju store vich Colgate di quantity 32 kar deo",
    });
    expect(of("Colgate की quantity 32 कर दो")).toMatchObject({ script: "devanagari", replyScript: "devanagari", mix: ["hi", "en"] });
    expect(of("Colgate ਦੀ quantity 32 ਕਰ ਦਿਓ")).toMatchObject({ script: "gurmukhi", replyScript: "gurmukhi", mix: ["pa", "en"] });
  });

  it("Hindi and Punjabi in one sentence: the dominant grammar answers, and both are recorded", () => {
    const c = of("Raju store vich Colgate di quantity kar deo aur Maggi hata do");
    expect(c.language).toBe("pa");
    expect(c.mix).toEqual(expect.arrayContaining(["pa", "hi"]));
  });

  it("product names, numbers and trade words alone are not a language: the previous one is kept", () => {
    expect(of("Colgate 32", "pa")).toMatchObject({ language: "pa", source: "previous", confidence: "low" });
    expect(of("Colgate 32", "en")).toMatchObject({ language: "en", source: "previous" });
    expect(of("Colgate 32")).toMatchObject({ language: "hinglish", source: "default", confidence: "low" });
  });

  it("a name that looks like a language word does not count, and each command is detected afresh", () => {
    expect(detectLanguage("Change Vich Traders quantity to 5", { names: ["Vich Traders"] }).language).toBe("en");
    expect(of("Change Colgate quantity to 32", "pa").language).toBe("en");
    expect(of("Colgate di quantity battī kar deo", "en").language).toBe("pa");
  });

  it("the reply is always the language spoken: nothing can choose another one (D-094)", () => {
    const c = detectLanguage("Colgate di quantity battī kar deo", { names: NAMES, chosen: "en" } as never);
    expect(c).toMatchObject({ language: "pa", reply: "pa", replyScript: "gurmukhi", source: "transcript" });
  });

  it("Hindi, Punjabi and English in one sentence: answered in the dominant language mixed with English (D-094)", () => {
    const punjabi = detectLanguage("Colgate di quantity vich update kar deo tusi hun mujhe please", { names: NAMES });
    expect(punjabi.mix).toEqual(["pa", "hi", "en"]);
    expect(punjabi.reply).toBe("pa-en");
    const hindi = detectLanguage("Colgate ki quantity update kar do mujhe abhi chahiye vich please", { names: NAMES });
    expect(hindi.mix).toEqual(["hi", "pa", "en"]);
    expect(hindi.reply).toBe("hinglish");
  });

  it("a language it does not know is not guessed: the previous one is kept, else the default", () => {
    expect(detectLanguage("கோல்கேட் அளவு மாற்று", { names: NAMES })).toMatchObject({ reply: "hinglish", confidence: "low", source: "default" });
    expect(detectLanguage("கோல்கேட் அளவு மாற்று", { names: NAMES, previous: "pa" })).toMatchObject({ reply: "pa", confidence: "low", source: "previous" });
  });

  it("every reply language has a documented Gnani language code and voice", () => {
    expect(GNANI_REPLY_VOICE).toEqual({
      en: { language: "en-IN", voice: "Kaveri" },
      hi: { language: "hi-IN", voice: "Nalini" },
      hinglish: { language: "hi-en", voice: "Nalini" },
      pa: { language: "pa-IN", voice: "Mehuli" },
      "pa-en": { language: "pa-IN", voice: "Mehuli" },
    });
  });
});
