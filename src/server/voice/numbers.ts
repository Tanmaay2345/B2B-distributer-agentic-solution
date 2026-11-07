/**
 * Spoken numbers in a transcript (D-079): digits, English number words, and Hindi / Punjabi number words as Gnani
 * writes them in Latin letters (transliterate/codemix output). Every number found says how sure it is: a number that
 * speech recognition is known to confuse with another (13/30, 15/50, 18/80, "saat"/"saath" …) carries those
 * alternatives, so the caller asks instead of guessing (D-068). Nothing here decides what a number is FOR.
 */
import { readNumber } from "./offline";

/**
 * Hindi (and Punjabi) number words 1–100 in common romanisations, including Gnani's own spellings seen live ("batais" for
 * 32 and "pachchis" for 25, 2026-11-07). Every spelling belongs to one number. Ordinary words stay out ("chali" is "went",
 * not 40), and so do new spellings of numbers with a sound-alike (D-068): 7, 13, 17, 30, 60 and 70.
 */
export const NUMBER_WORDS: Record<number, string[]> = {
  1: ["ek", "ik", "ikk"],
  2: ["do", "doh"],
  3: ["teen", "tin", "tinn"],
  4: ["char", "chaar"],
  5: ["paanch", "panch", "panj", "punch"],
  6: ["chhe", "che", "chhah", "chah", "chhey", "chhai"],
  7: ["saat", "satt"],
  8: ["aath", "atth", "ath", "aat", "at"],
  9: ["nau", "nao"],
  10: ["das", "dus", "dass"],
  11: ["gyarah", "gyaarah", "gyara", "gyaran", "gyaraan", "igyara"],
  12: ["barah", "baarah", "bara", "baara", "baran", "baaran", "baaraan"],
  13: ["terah", "tera", "terha", "teraan"],
  14: ["chaudah", "chauda", "choda", "chodah", "chaudha", "chaudaan"],
  15: ["pandrah", "pandra", "pandran", "pandhra", "pandara", "panran", "pandraan"],
  16: ["solah", "sola", "solaan"],
  17: ["satrah", "satra", "satara", "sataaraan"],
  18: ["atharah", "athara", "attharah", "atthara", "athaaraan"],
  19: ["unnis", "unnees", "unees", "unis", "unni"],
  20: ["bees", "bis", "vih", "veeh"],
  21: ["ikkis", "ikkees", "ikees", "ekis", "ikki"],
  22: ["bais", "baees", "baais", "baies", "baai", "baaees"],
  23: ["teis", "teyis", "teish", "tais", "tei", "teeis", "teyees"],
  24: ["chaubis", "chaubees", "chobis", "chauvi", "chobees"],
  25: ["pachis", "pachees", "pacchis", "pachchi", "pachhis", "pacchees", "pachchees", "pachchis", "pachhees"],
  26: ["chhabbis", "chhabbees", "chabbis", "chhabbi", "chabbees", "chabis", "chhabees", "chhabis"],
  27: ["sattais", "sattaees", "satais", "sattai", "sataees"],
  28: ["atthais", "atthaees", "athais", "athaais", "atthai", "athaaees", "athaees"],
  29: ["untis", "untees", "unatis", "unatti", "unatais", "unatees", "unattis", "untais"],
  30: ["tees", "tis", "tih", "tease"],
  31: ["ikattis", "iktees", "ekatis", "ikatees", "ikatis", "ikatti", "ekatais", "ekatees", "ekattis", "ikatais", "ikattais", "ikattees"],
  32: ["battis", "battees", "batis", "batees", "batti", "baties", "batais", "battais"],
  33: ["taintis", "taintees", "tetis", "tentis", "tetti", "taintais", "tentais", "tentees", "tetais", "tetees"],
  34: ["chauntis", "chautees", "chautis", "chauntees", "chauti", "chauntais", "chautais", "chauttees", "chauttis"],
  35: ["paintis", "paintees", "pentis", "painti", "paintais", "pentais", "pentees"],
  36: ["chhattis", "chhattees", "chattis", "chhatti", "chatis", "chattais", "chattees", "chhatees", "chhatis", "chhattais"],
  37: ["saintis", "saintees", "sentis", "sainti", "saintais", "sentais", "sentees"],
  38: ["adtis", "artis", "adtees", "ardtis", "athatti", "adtais", "ardtais", "ardtees", "artais", "artees"],
  39: ["untalis", "untaalis", "unchalis", "untali", "unchalees", "untaalees", "untalees"],
  40: ["chalis", "chaalis", "chaali", "chaalees", "chalees"],
  41: ["iktalis", "ikatalis", "iktaalis", "ikatalees", "ikattalis", "iktaalees", "iktalees"],
  42: ["bayalis", "bayaalis", "biyalis", "bayaalees", "bayalees", "biyalees"],
  43: ["taintalis", "tentalis", "taintaalis", "taintaalees", "taintalees", "tentalees"],
  44: ["chavalis", "chauvalis", "chawalis", "chauvalees", "chavalees", "chawalees"],
  45: ["paintalis", "pentalis", "paintaalis", "paintaalees", "paintalees", "pentalees"],
  46: ["chhiyalis", "chhiyaalis", "chiyalis", "chhiyaalees", "chhiyalees", "chiyalees"],
  47: ["saintalis", "sentalis", "saintalees", "sentalees"],
  48: ["adtalis", "artalis", "adtaalis", "adtaalees", "adtalees", "artalees"],
  49: ["unchas", "unchaas"],
  50: ["pachas", "pachaas", "panjah", "pacchaas", "pacchas", "pachchaas", "pachchas"],
  51: ["ikyavan", "ikyaavan"],
  52: ["bavan", "baavan"],
  53: ["tirpan", "tirepan"],
  54: ["chauvan", "chauwan"],
  55: ["pachpan", "pachchpan"],
  56: ["chhappan", "chappan", "chapan", "chhapan"],
  57: ["sattavan", "sattaavan", "sataavan", "satavan"],
  58: ["atthavan", "athavan"],
  59: ["unsath", "unsaath"],
  60: ["saath"],
  61: ["iksath", "iksaath"],
  62: ["basath", "baasath"],
  63: ["tirsath", "tiresath"],
  64: ["chausath", "chausaath"],
  65: ["painsath", "painsaath"],
  66: ["chhiyasath", "chhiyaasath"],
  67: ["sadsath", "sarsath"],
  68: ["adsath", "arsath"],
  69: ["unhattar", "unhatar"],
  70: ["sattar", "satar"],
  71: ["ikhattar", "ikhatar"],
  72: ["bahattar", "bahatar"],
  73: ["tihattar", "tihatar"],
  74: ["chauhattar", "chauhatar"],
  75: ["pachhattar", "pachattar", "pacchattar", "pachatar", "pachchattar", "pachhatar"],
  76: ["chhihattar", "chhihatar"],
  77: ["satattar", "sathattar", "sathatar"],
  78: ["athattar", "atthattar", "athatar", "atthatar"],
  79: ["unasi", "unaasi"],
  80: ["assi", "asi"],
  81: ["ikyasi"],
  82: ["bayasi"],
  83: ["tirasi"],
  84: ["chaurasi"],
  85: ["pachasi"],
  86: ["chhiyasi"],
  87: ["sataasi", "satasi"],
  88: ["athasi", "atthasi"],
  89: ["navasi", "nawasi"],
  90: ["nabbe", "nabbay"],
  91: ["ikyanve"],
  92: ["banve", "baanve"],
  93: ["tiranve"],
  94: ["chauranve"],
  95: ["pachanve"],
  96: ["chhiyanve"],
  97: ["sattanve"],
  98: ["atthanve"],
  99: ["ninyanve", "ninnyanve"],
  100: ["sau"],
};

/** Every Hindi/Punjabi number word → its value. */
export const HINDI_NUMBERS: Record<string, number> = Object.fromEntries(Object.entries(NUMBER_WORDS).flatMap(([n, ws]) => ws.map((w) => [w, Number(n)])));

/**
 * Words that are also ordinary words: read as a number only in a number position (right before a verb such as
 * "kar do", or right after a field word such as "quantity"). "do" in "kar do" is never 2; "at" in "at Raju" is not 8;
 * "tera" (your), "bara" (big), "tin", "punch" … likewise.
 */
const NUMBER_ONLY_IN_SLOT = new Set(["do", "doh", "at", "ath", "aat", "tin", "bis", "tis", "che", "asi", "ik", "nao", "tera", "bara", "sola", "punch", "tease", "satt", "saath", "tih", "tei", "baai"]);
/** English look-alikes ("at", "do", "tin", "punch" …): a number only right after a field word ("quantity at kar do"). */
const ENGLISH_LOOKALIKE = new Set(["do", "doh", "at", "tin", "punch", "tease", "asi", "nao"]);
const FIELD_BEFORE = new Set(["quantity", "qty", "matra", "maatra", "rate", "price", "daam", "bhav", "se", "ton"]);

/** Hindi/Punjabi words one sound away from another number (D-068). */
const HINDI_SOUND_ALIKES: Record<string, string[]> = {
  tease: ["13"], // heard for "tees" (30); "terah" (13) is the near sound
  saat: ["60"],
  saath: ["7"],
  satt: ["70"],
  sattar: ["17"],
  satar: ["7", "17"],
  satrah: ["70"],
  satra: ["70"],
};

const ENGLISH = new Set([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand",
]);

/** 13↔30 … 19↔90: English "-teen" and "-ty" sound alike, in words and in the digits a recogniser writes for them. */
export function teenTyAlternatives(value: number): string[] {
  if (!Number.isInteger(value)) return [];
  if (value >= 13 && value <= 19) return [String((value - 10) * 10)];
  if (value >= 30 && value <= 90 && value % 10 === 0) return [String(value / 10 + 10)];
  return [];
}

export interface NumberMention {
  value: number;
  /** Index of the first and one-past-last token used. */
  start: number;
  end: number;
  form: "digits" | "english" | "hindi";
  raw: string;
  /** Other numbers this may have been; empty = certain as heard. */
  alternatives: string[];
  /** A size such as "100g" or "5 kg": part of a product name, not a value. */
  size?: string;
}

const SIZE_UNIT = /^(?:g|gm|gms|gram|grams|kg|kgs|kilo|ml|l|ltr|litre|liter)$/;
const SLOT_BEFORE = new Set(["quantity", "qty", "matra", "maatra", "rate", "price", "daam", "bhav", "to", "se", "ko", "jagah", "tak", "ke", "ki", "kar", "karke", "nu", "di", "da"]);
const SLOT_AFTER = /^(?:kar|kardo|karo|kro|krdo|cardo|card|karna|karni|karne|karde|kardena|kardijiye|kijiye|karein|karen|rakh|rakho|rakhna|rakhdo|bana|banao|banado|set|hona|chahiye|chaahiye|hai|hain|piece|pieces|pcs|box|boxes|packet|packets|pack|packs|case|cases|carton|cartons|bag|bags|dozen|unit|units|bottle|bottles|se|ki|ko|tak)$/;
const sizeOf = (n: string, unit: string) => `${n}${unit.replace(/^(?:gram|grams|gm|gms)$/, "g").replace(/^(?:kgs|kilo)$/, "kg").replace(/^(?:ltr|litre|liter)$/, "l")}`;

/**
 * Finds every number in `tokens` (lower-cased, punctuation removed). Sizes attached to a unit ("100g", "5 kg") are
 * reported with `size` so the caller can treat them as part of a product name.
 */
export function findNumbers(tokens: string[]): NumberMention[] {
  const out: NumberMention[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const glued = t.match(/^(\d+(?:\.\d+)?)(g|gm|gms|kg|kgs|ml|l|ltr)$/);
    if (glued) {
      out.push({ value: Number(glued[1]), start: i, end: i + 1, form: "digits", raw: t, alternatives: [], size: sizeOf(glued[1], glued[2]) });
      continue;
    }
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      const value = Number(t);
      const next = tokens[i + 1] ?? "";
      if (SIZE_UNIT.test(next)) {
        out.push({ value, start: i, end: i + 2, form: "digits", raw: `${t} ${next}`, alternatives: [], size: sizeOf(t, next) });
        i++;
        continue;
      }
      out.push({ value, start: i, end: i + 1, form: "digits", raw: t, alternatives: teenTyAlternatives(value) });
      continue;
    }
    if (ENGLISH.has(t)) {
      const n = readNumber(tokens.slice(i));
      if (n) {
        const words = tokens.slice(i, i + n.used);
        const value = Number(n.value);
        // Only a single "-teen"/"-ty" word is in doubt; "thirty two" is not.
        out.push({ value, start: i, end: i + n.used, form: "english", raw: words.join(" "), alternatives: words.length === 1 ? teenTyAlternatives(value) : [] });
        i += n.used - 1;
        continue;
      }
    }
    if (Object.hasOwn(HINDI_NUMBERS, t)) {
      const prev = tokens[i - 1] ?? "";
      const next = tokens[i + 1] ?? "";
      // "kar do", "de do": the verb, not 2.
      if ((t === "do" || t === "doh") && /^(?:kar|de|bana|rakh|hata|nikal|daal|dal|bhej|badha|ghata|card|kr|le|laga)$/.test(prev)) continue;
      if (ENGLISH_LOOKALIKE.has(t) && !FIELD_BEFORE.has(prev) && next !== "sau") continue;
      if (NUMBER_ONLY_IN_SLOT.has(t) && !SLOT_BEFORE.has(prev) && !SLOT_AFTER.test(next) && next !== "sau") continue;
      let value = HINDI_NUMBERS[t];
      let end = i + 1;
      // "do sau" (200), "ek sau bees" (120)
      if (next === "sau" && value < 10) {
        value *= 100;
        end = i + 2;
        const rest = tokens[end];
        if (rest && Object.hasOwn(HINDI_NUMBERS, rest) && HINDI_NUMBERS[rest] < 100) {
          value += HINDI_NUMBERS[rest];
          end++;
        }
      }
      out.push({ value, start: i, end, form: "hindi", raw: tokens.slice(i, end).join(" "), alternatives: HINDI_SOUND_ALIKES[t] ?? [] });
      i = end - 1;
    }
  }
  return out;
}

/** Devanagari (०-९) and Gurmukhi (੦-੯) digits as 0-9. */
export function asciiDigits(text: string): string {
  return text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/[੦-੯]/g, (d) => String(d.charCodeAt(0) - 0x0a66));
}
