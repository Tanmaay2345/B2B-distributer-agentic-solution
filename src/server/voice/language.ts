/**
 * Which language the person spoke, so the assistant answers in it (D-082). Deterministic: no model, no extra call.
 *
 * Gnani's Prisma v3.0 documents a `detected_language_code` in its response, but with language hints and the
 * transliterate format it is not returned in practice (live check 2026-11-05), and transliterated Hindi and Punjabi
 * both arrive in Latin letters. So the language is read from the sentence itself — its GRAMMAR words, not its nouns:
 *
 *   - Hindi markers: mein, ki/ka/ke, ko, se, kar do, karni hai, chahiye, hata do …
 *   - Punjabi markers: vich, di/da/de, nu, ton, kar deo, ditti, chahida, hun …
 *   - English grammar: to, for, the, of, from, please, change, set, make, show …
 *   - script: Devanagari is Hindi, Gurmukhi is Punjabi.
 *
 * Retailer and product names on the document, numbers, units and the business words everyone says in English
 * ("quantity", "stock", "packet", "rate") are not counted as English intent. English *content* (digits, English number
 * words, "update", "add", "five") inside Hindi or Punjabi grammar makes the sentence mixed: Hinglish or Punjabi-English,
 * answered in Latin letters; pure Hindi or Punjabi is answered in its own script. A sentence with no markers at all
 * ("Colgate 32") keeps the previous command's language. Each command is detected afresh, so a switch is followed.
 */

/** The languages the assistant answers in. */
export type ReplyLanguage = "en" | "hi" | "hinglish" | "pa" | "pa-en";
export const REPLY_LANGUAGES: readonly ReplyLanguage[] = ["en", "hi", "hinglish", "pa", "pa-en"];
export type Script = "roman" | "devanagari" | "gurmukhi";
type Base = "en" | "hi" | "pa";

export interface LanguageContext {
  /** The language the command was spoken in (the dominant grammar). */
  language: ReplyLanguage;
  /** Every language heard in it, dominant first ("hinglish" → ["hi", "en"]; Hindi and Punjabi together → ["pa", "hi"]). */
  mix: Base[];
  /** The language the reply is in: the spoken one, unless the person chose one on screen. */
  reply: ReplyLanguage;
  /** Script of the command as transcribed, and of the reply. */
  script: Script;
  replyScript: Script;
  /** How sure: high (clear grammar or script), medium (one marker), low (no markers: previous or default kept). */
  confidence: "high" | "medium" | "low";
  /** Where the answer came from. */
  source: "transcript" | "previous" | "default" | "chosen";
  /** The command as heard. */
  transcript: string;
}

const HI = new Set([
  "mein", "main", "me", "ka", "ki", "ke", "ko", "se", "hai", "hain", "kar", "karo", "kardo", "cardo", "karna", "karni", "karne", "kijiye", "karein", "dena",
  "dijiye", "wala", "wali", "wale", "yahan", "jo", "usko", "isko", "iska", "iski", "aur", "bhi", "nahi", "nahin", "chahiye", "hata", "hatao", "hatado", "badha",
  "badhao", "ghata", "pichla", "pichle", "wapas", "kya", "kitna", "kitni", "kitne", "mujhe", "abhi", "toh", "yeh", "woh", "ab", "dikhao", "batao", "bataiye",
  "liye", "raha", "rahi", "diya", "di", "gaya", "sab", "saare", "saara", "kuch",
]);
/**
 * Hindi words that are also Punjabi ("di" is Punjabi "of" and Hindi "gave") or English ("me", "main"): counted only
 * beside a word that is Hindi alone. English "do" is not an English marker: in these commands it is "kar do".
 */
const HI_WEAK = new Set(["di", "hai", "hain", "kar", "aur", "ki", "nahi", "kuch", "me", "main"]);
const PA = new Set([
  "vich", "wich", "ch", "di", "da", "de", "nu", "ton", "tu", "deo", "ditti", "ditta", "ditte", "kitti", "kitta", "kiti", "hun", "ehnu", "sanu", "tusi", "tuhanu",
  "saade", "kithe", "kinna", "kinni", "kinne", "haiga", "hega", "lai", "layi", "chahida", "chahidi", "paa", "pao", "karde", "kardeo", "kardo", "hataa", "pichhla",
  "pichhle", "vapas", "ji", "naal", "baad", "taan", "veere", "bhaji",
]);
/** Punjabi words that Hindi speakers also say: counted only with a strong Punjabi word. */
const PA_WEAK = new Set(["de", "ji", "kardo", "karde", "paa", "baad", "tu", "lai", "layi"]);
const EN_GRAMMAR = new Set([
  "the", "to", "for", "of", "from", "please", "is", "are", "what", "which", "show", "change", "set", "make", "it", "this", "that", "my", "i", "you", "can", "and",
  "with", "by", "at", "an", "a", "all", "remove", "delete", "move", "into", "on", "how", "much", "many", "need", "needs", "review", "missing", "undo",
  "last", "approve", "open", "go", "list", "tell", "me", "now", "there",
]);
/** English words that are content inside Hindi/Punjabi grammar (they make it "mixed", not English). */
const EN_CONTENT = new Set([
  "update", "add", "change", "remove", "delete", "move", "shift", "stock", "order", "set", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
  "eighty", "ninety", "hundred", "undo", "last", "please", "okay", "ok", "done", "new", "extra", "more", "less", "check",
]);
/** Words everyone says in English in this trade: never a sign of English intent. */
const DOMAIN = new Set([
  "quantity", "qty", "rate", "price", "packet", "packets", "pack", "box", "boxes", "case", "cases", "carton", "cartons", "piece", "pieces", "pcs", "bag", "bags",
  "unit", "units", "dozen", "store", "stores", "shop", "kirana", "general", "retailer", "product", "item", "line", "kg", "gram", "grams", "litre", "ml", "g",
]);

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

export interface DetectInput {
  /** Names of retailers and products on the document: their words are not language signals. */
  names?: string[];
  /** Gnani's `detected_language_code`, when it is returned (documented for Prisma v3.0; not seen in practice). */
  providerLanguage?: string | null;
  /** The previous command's language: kept when this one gives no signal. */
  previous?: ReplyLanguage | null;
  /** A language the person chose on screen: the reply uses it, whatever was spoken. */
  chosen?: ReplyLanguage | null;
}

const PUNJABI_VERB = /\b(?:kar|kr|card|kard)\s+(?:deo|dyo|diyo)\b|\bkardeo\b|\b\w+kar\s+(?:deo|dyo|diyo)\b/i;
/**
 * How Gnani wrote spoken Punjabi on Production (live test 2026-11-05): "vich" as "which", "di" as "D" or "the", "kar deo"
 * as "card deo", "satt kar deo" as "satkar deo". Only inside a sentence that ends in the Punjabi verb, so English is
 * never rewritten; a sentence-opening "which" stays a question. The stored transcript keeps what was heard.
 */
export function readPunjabiSpelling(text: string): string {
  if (!PUNJABI_VERB.test(text)) return text;
  return text
    .replace(/\b(?:card|kard)\s+(deo|dyo|diyo)\b/gi, "kar $1")
    .replace(/\b(ek|ikk|tin|tinn|char|chaar|panj|chhe|sat|saat|satt|ath|aath|atth|nau|das)kar\s+(deo|dyo|diyo)\b/gi, (_, n: string, verb: string) => `${n.toLowerCase() === "sat" ? "satt" : n} kar ${verb}`)
    .replace(/(?<!^\s*)\bwhich\b/gi, "vich")
    .replace(/\b(?:d|the)\s+(?=(?:quantity|qty|rate|price)\b)/gi, "di ");
}

export function detectLanguage(transcript: string, input: DetectInput = {}): LanguageContext {
  const text = readPunjabiSpelling(transcript.trim());
  const deva = (text.match(/[ऀ-ॿ]/g) ?? []).length;
  const guru = (text.match(/[਀-੿]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const nameWords = new Set((input.names ?? []).flatMap((n) => words(n)));
  const all = words(text);
  const tokens = all.filter((w) => !nameWords.has(w) && !DOMAIN.has(w));

  let hi = 0;
  let pa = 0;
  let en = 0;
  let content = 0;
  let hiStrong = 0;
  let paStrong = 0;
  for (const w of tokens) {
    if (/^\d+(?:[.,]\d+)?$/.test(w)) {
      content++;
      continue;
    }
    if (PA.has(w)) {
      pa++;
      if (!PA_WEAK.has(w)) paStrong++;
    }
    if (HI.has(w)) {
      hi++;
      if (!HI_WEAK.has(w)) hiStrong++;
    }
    if (EN_GRAMMAR.has(w)) en++;
    if (EN_CONTENT.has(w)) content++;
  }
  // "kar do" (Hindi) vs "kar deo" (Punjabi): the verb decides as much as any marker.
  const joined = ` ${all.join(" ")} `;
  if (/\s(?:kar|kr)\s+(?:do|dijiye|dena)\s/.test(joined)) hiStrong += 1;
  if (/\s(?:kar|kr)\s+(?:deo|dyo|diyo)\s|\s(?:kar|kr)\s+ditt[aie]\s/.test(joined)) paStrong += 1;
  // A shared word counts only beside a word that belongs to that language alone.
  const hiScore = hiStrong > 0 ? hi + hiStrong : 0;
  const paScore = paStrong > 0 ? pa + paStrong : 0;
  const provider = (input.providerLanguage ?? "").slice(0, 2).toLowerCase();

  let mix: Base[] = [];
  let script: Script = "roman";
  let confidence: LanguageContext["confidence"] = "high";
  if (guru > deva && guru >= latin / 4) {
    script = "gurmukhi";
    mix = latin > 0 ? ["pa", "en"] : ["pa"];
  } else if (deva > 0 && deva >= latin / 4) {
    script = "devanagari";
    mix = guru > 0 ? ["hi", "pa"] : latin > 0 ? ["hi", "en"] : ["hi"];
  } else {
    const indic = Math.max(hiScore, paScore);
    if (indic === 0 && en === 0 && content === 0 && !provider) {
      return keep(transcript.trim(), input);
    }
    if (indic === 0) {
      // English grammar only (or English content with English grammar): English.
      mix = ["en"];
      confidence = en >= 2 ? "high" : en === 1 || provider === "en" ? "medium" : "low";
      if (confidence === "low") return keep(transcript.trim(), input);
    } else {
      const base: Base = paScore > hiScore || (paScore === hiScore && provider === "pa") ? "pa" : "hi";
      const other: Base = base === "pa" ? "hi" : "pa";
      mix = [base];
      if ((base === "pa" ? hiStrong : paStrong) > 0) mix.push(other);
      if (content > 0 || en > 0) mix.push("en");
      confidence = Math.abs(paScore - hiScore) >= 2 || indic >= 3 ? "high" : "medium";
    }
  }
  const language = languageOf(mix, script);
  const reply = input.chosen ?? language;
  return { language, mix, reply, script, replyScript: scriptOf(reply), confidence, source: input.chosen ? "chosen" : "transcript", transcript: transcript.trim() };
}

/** Pure Hindi or Punjabi is answered in its own script; mixed with English in Latin letters, as it was spoken. */
function languageOf(mix: Base[], script: Script): ReplyLanguage {
  const base = mix[0];
  const mixed = mix.includes("en");
  if (base === "en") return "en";
  if (base === "pa") return script === "gurmukhi" || !mixed ? "pa" : "pa-en";
  return script === "devanagari" || !mixed ? "hi" : "hinglish";
}

export const scriptOf = (l: ReplyLanguage): Script => (l === "hi" ? "devanagari" : l === "pa" ? "gurmukhi" : "roman");

/** No language signal: the previous command's language, else Hinglish (the screen's default). */
function keep(text: string, input: DetectInput): LanguageContext {
  const language = input.previous ?? "hinglish";
  const reply = input.chosen ?? language;
  return {
    language,
    mix: language === "en" ? ["en"] : language === "hi" ? ["hi"] : language === "pa" ? ["pa"] : language === "pa-en" ? ["pa", "en"] : ["hi", "en"],
    reply,
    script: "roman",
    replyScript: scriptOf(reply),
    confidence: "low",
    source: input.chosen ? "chosen" : input.previous ? "previous" : "default",
    transcript: text,
  };
}

/** The Gnani text-to-speech language and voice for each reply language (docs.gnani.ai voice catalog, read 2026-11-05). */
export const GNANI_REPLY_VOICE: Record<ReplyLanguage, { language: string; voice: string }> = {
  en: { language: "en-IN", voice: "Kaveri" },
  hi: { language: "hi-IN", voice: "Nalini" },
  hinglish: { language: "hi-en", voice: "Nalini" },
  pa: { language: "pa-IN", voice: "Mehuli" },
  // Punjabi in Latin letters: the Punjabi voice reads it as Punjabi (verified by speaking it and transcribing it back,
  // 2026-11-05); the Hinglish voice made it sound Hindi ("kar ditti hai" → "kar deti hai").
  "pa-en": { language: "pa-IN", voice: "Mehuli" },
};
