/**
 * Deterministic reading of code-mixed commands (Hindi / Punjabi / English in Latin script, as Gnani's
 * `en-IN` returns them; DESIGN.md D-050, OPEN-Q53). Used by the rule interpreter ONLY after its English
 * rules found nothing, so English behaviour is unchanged. It rewrites a few fixed sentence shapes into
 * the interpreter's own English forms; resolution, validation and confirmation are untouched.
 *
 *   "<retailer> ke liye|lai|mein|vich <product> [ki|di] quantity <n> kar do" → change <product> quantity to <n> for <retailer>
 *   "<product> [ki] quantity <n> kar do|karo"                            → change <product> quantity to <n> (retailer resolved or asked)
 *   "<retailer> ke liye|lai|mein <product> de|ka <n> <unit> add kar do"  → add <n> <unit> <product> for <retailer>
 *   "<retailer> se|ton <product> remove|hata|nikal do"                    → remove <product> from <retailer> (D-076)
 *   "<product> [ko|nu] remove|hata|nikal do"                             → remove <product> (retailer resolved or asked)
 *   "<product> ko|nu [<from> se] <retailer> mein|vich move|shift|daal do" → move <product> [from <from>] to <retailer> (D-076)
 *   "pichla change undo kar do", "undo karo"                            → undo (D-076)
 *   "<retailer> ke liye|ko|nu <delivery words …>"                        → set that retailer's delivery instruction, as spoken (D-051)
 *
 * Never guesses: names are passed on exactly as heard (the server resolves them or asks back); a
 * missing retailer part, product, number or unit is a reason, not a default; a delivery clause inside
 * a quantity command is NOT saved but reported with how to save it, because one command is one
 * action; delivery text is stored exactly as spoken ("kal" means yesterday or tomorrow, so it is
 * never turned into a date). Anything else that looks code-mixed is refused naming the part understood.
 */
import { MIXED_SOUND_ALIKES } from "./number-doubt";
import { readNumber } from "./offline";

/** Start of the note for a part of a command that was understood but not saved; the server keeps it visible through a clarification. */
export const NOT_SAVED = "Not saved: ";

/** Either an English form for the rule grammar, or (delivery instructions) a structured action; or a refusal. */
export type CodeMixed = { english?: string; action?: Record<string, unknown>; understood: string; notes: string[]; alternatives?: string[] } | { reason: string };

// "lee" is how Gnani en-IN wrote Punjabi "lai" (ਲਈ) in the 2026-10-24 evaluation.
const FOR = String.raw`(?:ke\s+liye|ke\s+liey|ke\s+lie|keliye|ke\s+waste|ke\s+vaaste|lai|layi|lyi|lee|vaaste|waaste)`;
// "mine", "may": how Gnani wrote "mein" after a pause (live tests 2026-11-05).
const IN = String.raw`(?:mein|me|main|mine|may|vich|wich)`;
// "cardo" / "card do": how Gnani wrote "kar do" (Prisma v3.0 / v2.5, 2026-11-04).
const VERB = String.raw`(?:kar\s+do|kardo|cardo|card\s+do|kar\s+de|kar\s+dena|kar\s+dijiye|kar\s+deo|krdo|karo|kro|kar)`;
const OF = String.raw`(?:de|da|di|ke|ka|ki)`;
const QTY = String.raw`(?:quantity|qty|matra|maatra)`;

/**
 * Hindi / Punjabi number words (Latin script), read only in the quantity slot. "do" (2) is never read from "kar do".
 * Spellings are the common romanisations; a word not listed is refused ("No clear quantity"), never guessed (D-068).
 */
const MIXED_NUMBERS: Record<string, number> = {
  ek: 1, ikk: 1, ik: 1, do: 2, teen: 3, tinn: 3, tin: 3, char: 4, chaar: 4, paanch: 5, panch: 5, panj: 5, chhe: 6, che: 6, chhey: 6,
  // "at" / "aat" / "ath": how Gnani wrote Punjabi/Hindi "atth"/"aath" (8) in the 2026-11-04 live test. Read only as the
  // whole number slot ("quantity at kar do"), and a spoken number is always re-typed before it is saved (D-052).
  // Gnani spellings from the edge-case round (2026-11-04): "punch" (panj 5), "bara" (baarah 12), "panran" (pandran 15),
  // "satar" (sattar 70). Number slot only; a spoken number is always re-typed (D-052).
  saat: 7, satt: 7, aath: 8, atth: 8, at: 8, aat: 8, ath: 8, nau: 9, das: 10, dus: 10, punch: 5, bara: 12, panran: 15, satar: 70,
  gyarah: 11, gyaarah: 11, gyaran: 11, barah: 12, baarah: 12, baran: 12, baaran: 12, terah: 13, tera: 13, chaudah: 14, chauda: 14, choda: 14,
  pandrah: 15, pandra: 15, pandran: 15, solah: 16, sola: 16, satrah: 17, satra: 17, atharah: 18, athara: 18, unnis: 19, unnees: 19,
  bees: 20, bis: 20, vih: 20, ikkees: 21, ikkis: 21, bais: 22, baees: 22, teis: 23, teyis: 23, chaubees: 24, chaubis: 24, chauvi: 24,
  pachees: 25, pachis: 25, pachchi: 25, chhabbees: 26, chhabbis: 26, sattaees: 27, sattais: 27, atthaees: 28, atthais: 28, untees: 29, untis: 29,
  // "tease": how Gnani wrote "tees" (Prisma v2.5 en-IN and v3.0 transliterate, 2026-11-04); always re-typed (D-068).
  tees: 30, tis: 30, tih: 30, tease: 30, ikatees: 31, iktees: 31, battees: 32, battis: 32, taintees: 33, tetis: 33, chauntees: 34, chautees: 34, chautis: 34,
  paintees: 35, paintis: 35, chhattees: 36, chhattis: 36, saintees: 37, saintis: 37, adtees: 38, artis: 38, untaalis: 39, untalis: 39,
  chaalis: 40, chalis: 40, chaali: 40, pachaas: 50, pachas: 50, panjah: 50, saath: 60, sath: 60, sattar: 70, assi: 80, nabbe: 90, sau: 100,
};

/** The number read from a Hindi/Punjabi word, with what it was heard as and any sound-alike (D-068). */
function mixedWord(word: string): { value: string; note: string; alternatives: string[] } {
  const value = String(MIXED_NUMBERS[word]);
  return { value, note: `"${word}" was read as ${value}.`, alternatives: MIXED_SOUND_ALIKES[word] ?? [] };
}

type HeardNumber = { value: string; notes: string[]; alternatives: string[] };
/** A whole slot that is exactly one number: digits, English words ("thirty four"), or one Hindi/Punjabi number word. */
function slotNumber(words: string[]): HeardNumber | null {
  if (words.length === 1 && Object.hasOwn(MIXED_NUMBERS, words[0])) {
    const w = mixedWord(words[0]);
    return { value: w.value, notes: [w.note], alternatives: w.alternatives };
  }
  const n = readNumber(words);
  return n && n.used === words.length ? { value: n.value, notes: [], alternatives: [] } : null;
}
/** A leading number and what follows it ("30 boxes" → 30 + boxes). */
function leadingNumber(words: string[]): (HeardNumber & { rest: string[] }) | null {
  if (words.length && Object.hasOwn(MIXED_NUMBERS, words[0])) {
    const w = mixedWord(words[0]);
    return { value: w.value, notes: [w.note], alternatives: w.alternatives, rest: words.slice(1) };
  }
  const n = readNumber(words);
  return n ? { value: n.value, notes: [], alternatives: [], rest: words.slice(n.used) } : null;
}

const DELIVERY_WORDS = /\b(?:kal|parso|parson|delivery|deliver\w*|bhej\w*|bhejo)\b/;
/** Splits off a trailing delivery clause ("te kal delivery rakhna", "baaki kal bhejna"). */
function splitDeliveryClause(t: string): { main: string; clause: string | null } {
  // The clause must START at a connector or a delivery word, so the command itself is never split off.
  const m = t.match(/^(.+?)(?:\s*,\s*|\s+)(?:(?:te|tey|ate|aur|and|thi|phir|fir)\s+)?((?:baaki|baki|kal|parso|parson|delivery)\b.*)$/);
  if (m && DELIVERY_WORDS.test(m[2]) && !DELIVERY_WORDS.test(m[1])) return { main: m[1].trim(), clause: m[2].trim() };
  return { main: t, clause: null };
}

/** Trims a name as heard; a comma inside it ("Raju, general store", Gnani 2026-11-04) is a pause, not a separator. */
const clean = (s: string) => s.replace(/\s*,\s*/g, " ").trim().replace(/^(?:the|a|an)\s+/i, "").trim();

/** "jitne bhi", "saari", "sab", "all", "every" … before quantity/maal/items: a request to change many lines ("quantity bahut saare" is not). */
const BULK = /\b(?:jitn[ae]|jitne|jitani|jitane|jinne|sab|sabhi|saar[aei]|sar[aei]|poor[aei]|all|every|each|har)\b.*\b(?:quantit(?:y|ies)|qty|maal|mal|items?|products?|lines?)\b/;

/** Checked only after the supported shapes found no clear number, so a product such as "All Out" still works. */
const bulkReason = (t: string) =>
  `Changing many lines at once is not supported ("${t}"). Change one line at a time: "<retailer> ke liye <product> quantity <number> kar do". Nothing was changed.`;

const SUPPORTED = `Supported mixed-language commands: "<retailer> mein <product> ki quantity <number> kar do", "<retailer> mein <product> ke <number> <unit> add kar do", "<retailer> se <product> remove kar do", "<product> ko <retailer> mein move kar do", "<retailer> ke liye <delivery instruction>".`;
/** Hindi/Punjabi words that mark a sentence as code-mixed (English words such as "me" or "add" are not markers). */
const MIXED_MARKERS = new RegExp(String.raw`(?:^|\s)(?:ke\s+liye|ke\s+lie|keliye|lai|layi|lee|kar\s+do|kardo|cardo|card\s+do|karo|kar\s+dena|mein|vich|nu|rakhna|bhejna)(?:\s|$)`);

/**
 * `isRetailer` says whether a spoken name resembles a retailer on the open document. It is only used to word a
 * refusal: a word such as "file" or "document" before "mein" is not presented as a retailer (D-069).
 */
export function fromCodeMixed(text: string, isRetailer: (spoken: string) => boolean = () => false): CodeMixed | null {
  const t = text.toLowerCase().replace(/[.?!।]+$/u, "").replace(/\s+/g, " ").trim();
  const understood = (english: string) => `Understood from mixed Hindi/Punjabi/English as: "${english}".`;
  let m: RegExpMatchArray | null;

  // A delivery instruction on its own: "<retailer> ke liye kal delivery rakhna" → update_retailer (as spoken).
  if ((m = t.match(new RegExp(String.raw`^(.+?)\s+(?:${FOR}|ko|nu)\s+(.+)$`))) && DELIVERY_WORDS.test(m[2]) && !new RegExp(String.raw`(?:^|\s)(?:${QTY}|add)(?:\s|$)`).test(m[2])) {
    const retailer = clean(m[1]);
    const instruction = m[2].replace(/^,\s*/, "").trim();
    return {
      action: { action: "update_retailer", retailer, field: "delivery_instructions", new_value: instruction, new_status: "present" },
      understood: `Understood from mixed Hindi/Punjabi/English as: set the delivery instruction for ${retailer} to "${instruction}".`,
      notes: [`It is saved exactly as spoken ("${instruction}"); "kal" is not turned into a date because it can mean yesterday or tomorrow.`],
    };
  }

  const { main, clause } = splitDeliveryClause(t);
  const notSaved = (retailer: string | null) =>
    clause ? [`${NOT_SAVED}"${clause}". A delivery instruction is saved as its own command — send "${retailer ?? "<retailer>"} ke liye ${clause}" next to save it.`] : [];

  // Undo: "pichla change undo kar do", "undo karo", "last change wapas lo" (the server plans which change; D-076).
  // "pitchla": how Gnani wrote "pichla" on Production (live test 2026-11-05).
  if (new RegExp(String.raw`^(?:(?:pichla|pichhla|pichhle|pichle|picchla|pitchla|pitchle|pichala|last|aakhri|akhri)\s+)?(?:(?:change|badlav|badlaav)\s+)?(?:ko\s+|nu\s+)?(?:undo|wapas|vapas)(?:\s+(?:le\s+lo|lo|${VERB}))?$`).test(main)) {
    return { english: "undo", understood: understood("undo the last change"), notes: [] };
  }

  // Change the quantity: "<retailer> ke liye|mein <product> [ki] quantity <n> kar do"
  if ((m = main.match(new RegExp(String.raw`^(.+?)\s+(?:${FOR}|${IN})\s+(.+?)\s+(?:${OF}\s+)?${QTY}\s+(.+?)\s+${VERB}$`)))) {
    const n = slotNumber(m[3].split(" "));
    if (!n) return { reason: BULK.test(t) ? bulkReason(t) : `No clear quantity was heard ("${m[3]}"). Nothing was changed; say the number again.` };
    const english = `change ${clean(m[2])} quantity to ${n.value} for ${clean(m[1])}`;
    return { english, understood: understood(english), notes: [...n.notes, ...notSaved(clean(m[1]))], alternatives: n.alternatives };
  }
  // The product is missing: "<retailer> ke liye quantity <n> kar do"
  if ((m = main.match(new RegExp(String.raw`^(.+?)\s+(?:${FOR}|${IN})\s+${QTY}\b.*$`)))) {
    return { reason: `Which product? "${t}" names the retailer ${clean(m[1])} but no product. Nothing was changed.` };
  }
  // No retailer named: "<product> quantity <n> kar do" (the server resolves the product, or asks which line)
  if ((m = main.match(new RegExp(String.raw`^(.+?)(?:\s+${OF})?\s+${QTY}\s+(.+?)\s+${VERB}$`))) && !MIXED_MARKERS.test(` ${m[1]} `)) {
    const n = slotNumber(m[2].split(" "));
    if (!n) return { reason: BULK.test(t) ? bulkReason(t) : `No clear quantity was heard ("${m[2]}"). Nothing was changed; say the number again.` };
    const english = `change ${clean(m[1])} quantity to ${n.value}`;
    return { english, understood: understood(english), notes: [...n.notes, ...notSaved(null)], alternatives: n.alternatives };
  }
  // Remove a line: "<retailer> se <product> remove kar do" / "<product> ko hata do" (D-076)
  const REMOVE = String.raw`(?:remove|delete|hata|hatao|hatado|hata\s+do|hata\s+dijiye|nikal|nikalo|nikaal|nikaal\s+do|nikal\s+do|kat|kaat|kaat\s+do)`;
  if ((m = main.match(new RegExp(String.raw`^(.+?)\s+(?:se|ton|to|tho)\s+(.+?)(?:\s+(?:ko|nu))?\s+${REMOVE}(?:\s+${VERB})?$`)))) {
    const english = `remove ${clean(m[2])} from ${clean(m[1])}`;
    return { english, understood: understood(english), notes: notSaved(clean(m[1])) };
  }
  if ((m = main.match(new RegExp(String.raw`^(.+?)(?:\s+(?:ko|nu))?\s+${REMOVE}(?:\s+${VERB})?$`))) && !MIXED_MARKERS.test(` ${m[1]} `) && !BULK.test(t)) {
    const english = `remove ${clean(m[1])}`;
    return { english, understood: understood(english), notes: notSaved(null) };
  }
  // Move a line to another retailer: "<product> ko <retailer> mein move kar do" (D-076)
  const MOVE = String.raw`(?:move|shift|transfer|daal|dal|daalo|dalo|daal\s+do|dal\s+do|daal\s+dijiye|bhej|bhejo|bhej\s+do|paa|pa\s+do|paa\s+do)`;
  if ((m = main.match(new RegExp(String.raw`^(.+?)\s+(?:ko|nu)\s+(?:(.+?)\s+(?:se|ton)\s+)?(.+?)\s+(?:${IN}|ch)\s+${MOVE}(?:\s+${VERB})?$`))) && !BULK.test(t)) {
    const english = m[2] ? `move ${clean(m[1])} from ${clean(m[2])} to ${clean(m[3])}` : `move ${clean(m[1])} to ${clean(m[3])}`;
    return { english, understood: understood(english), notes: notSaved(clean(m[3])) };
  }

  // Add a line: "<retailer> lai <product> de <n> <unit> add kar do" (product optional → asked for)
  if ((m = main.match(new RegExp(String.raw`^(.+?)\s+(?:${FOR}|${IN})\s+(?:(.+?)\s+${OF}\s+)?(.+?)\s+add\s+${VERB}$`)))) {
    const amount = leadingNumber(m[3].split(" "));
    if (!amount) return { reason: `No quantity was heard for the addition ("${m[3]}"). Nothing was changed; say the number again.` };
    const unit = amount.rest.join(" ");
    if (!unit) return { reason: "No unit was heard (boxes, cartons, packets…). Nothing was changed." };
    if (!m[2]) return { reason: `Which product? "${m[3]}" for ${clean(m[1])} names no product. Nothing was changed.` };
    const english = `add ${amount.value} ${unit} ${clean(m[2])} for ${clean(m[1])}`;
    return { english, understood: understood(english), notes: [...amount.notes, ...notSaved(clean(m[1]))], alternatives: amount.alternatives };
  }
  // Looks code-mixed but matches no supported shape: say which part was understood.
  if (MIXED_MARKERS.test(` ${t} `)) {
    // "file mein jitane bhee quantity hai usko update kar do": many lines at once is not one change.
    if (BULK.test(t)) return { reason: bulkReason(t) };
    const parts = t.match(new RegExp(String.raw`^(.+?)\s+(?:${FOR}|${IN})\s+(.+)$`));
    // Only a name that resembles a retailer on this document is called a retailer; "file", "document" … are not.
    return {
      reason:
        parts && isRetailer(clean(parts[1]))
          ? `I understood the retailer as "${clean(parts[1])}" but could not understand "${parts[2]}". ${SUPPORTED} Nothing was changed.`
          : `I could not understand "${t}" as a supported command. ${SUPPORTED} Nothing was changed.`,
    };
  }
  return null;
}
