/**
 * Structure-free understanding of change commands (D-079). Instead of matching whole sentence shapes, it finds the
 * parts of a command wherever they are said — the retailer and product (matched against the names on THIS document,
 * tolerant of Gnani's spellings), the action (from verb words in Hindi, Punjabi or English), the field, and the numbers
 * — and builds one structured action from them:
 *
 *   "Raju store mein Colgate 32 kar do"            → update Colgate quantity → 32 for Raju General Store
 *   "Colgate ki quantity 24 se 32 karni hai"         → update Colgate quantity 24 → 32
 *   "Raju ke yahan jo Colgate hai usko 32 kar do"    → update …
 *   "Quantity badha ke 32 kar dena"                  → update the line in context → 32
 *   "Is retailer mein Surf ke packets 10 kar do"     → update Surf quantity → 10 for the retailer in context
 *
 * It never guesses: a missing part becomes one specific question (`ask`), a number that may have been misheard or that
 * does not fit the line keeps its alternatives and `certain: false`, and names are passed on for the server to resolve
 * (an ambiguous name is asked about there). It only proposes; the server validates, applies and audits.
 */
import { normaliseUnit } from "@/domain/fields";
import { findNumbers, type NumberMention } from "./numbers";
import { FOCUSED_LINE, type InterpretContext } from "./ports";

export type Field = "quantity" | "selling_rate" | "unit";
/** What the conversation was about (the last command), so a follow-up can leave parts out ("32 kar do", "is retailer"). */
export interface Carry {
  action?: "update" | "add" | "remove" | "move";
  retailer?: string;
  product?: string;
  field?: Field;
  value?: string;
  unit?: string;
  toRetailer?: string;
}
export type Missing = "value" | "product" | "retailer" | "unit" | "to_retailer" | "which_number";

export type Understood =
  | {
      kind: "action";
      action: Record<string, unknown>;
      /** True only when every part was heard clearly and fits the document (safe to apply without asking again). */
      certain: boolean;
      notes: string[];
      /** Other numbers the value may have been (D-068). */
      alternatives: string[];
      carry: Carry;
    }
  | { kind: "ask"; missing: Missing; reason: string; carry: Carry; options?: string[] };

const GENERIC = new Set(["store", "stores", "general", "kirana", "shop", "mart", "the", "of", "and", "brothers", "traders", "provision", "provisions", "enterprises", "agency", "agencies"]);
const STOP = new Set([
  "mein", "me", "main", "mine", "may", "vich", "wich", "ch", "ke", "ka", "ki", "ko", "nu", "se", "ton", "de", "da", "di", "the", "a", "an", "for", "to", "in", "at", "of", "from", "and", "aur", "jo", "hai", "hain",
  "yahan", "yaha", "wahan", "usko", "isko", "iska", "iski", "uska", "uski", "is", "us", "isme", "usme", "wala", "wali", "wale", "liye", "lai", "kar", "do", "karo", "kardo", "cardo", "card",
  "dena", "dijiye", "karna", "karni", "karne", "please", "bhai", "ji", "ab", "abhi", "toh", "to", "bhi", "na", "haan", "ok", "okay", "tak", "jagah", "wahi", "same", "this", "that", "it", "its",
]);
const FIELD_WORDS: Record<string, Field> = {
  quantity: "quantity", qty: "quantity", quantities: "quantity", matra: "quantity", maatra: "quantity", kitna: "quantity", kitne: "quantity",
  rate: "selling_rate", price: "selling_rate", daam: "selling_rate", dam: "selling_rate", bhav: "selling_rate", bhaav: "selling_rate", rupaye: "selling_rate", rupees: "selling_rate", rs: "selling_rate", rupay: "selling_rate",
  unit: "unit",
};
const REMOVE = /^(?:remove|delete|hata|hatao|hatado|hatana|hataiye|hatayein|nikal|nikalo|nikaal|nikaalo|nikaldo|nikaliye|kaat|kaato|kaatdo|cancel)$/;
const MOVE = /^(?:move|shift|transfer|shifted)$/;
const ADD = /^(?:add|jod|jodo|joddo|jodna|jodiye|added|extra|naya|nayi|new)$/;
const UP = /^(?:badha|badhao|badhado|badhana|badhaiye|barha|barhao|increase|zyada|jyada)$/;
const DOWN = /^(?:ghata|ghatao|ghatado|ghatana|kam|decrease|reduce|less)$/;
const SET_VERB = /^(?:kar|karo|kardo|cardo|card|krdo|kro|karna|karni|karne|karde|kardena|kijiye|karein|karen|set|change|update|make|bana|banao|banado|rakh|rakho|rakhna|rakhdo|chahiye|chaahiye|hona|hone|chahie)$/;
const BULK = /\s(?:sab|sabhi|saari|saare|sari|sare|saara|sara|poori|poore|puri|pure|har|jitne|jitane|jitni|jinne|all|every|each)\s/;
/** Filler that is never a product name. */
const FILLER = /^(?:nahi|nahin|mat|bhejo|bhejna|wala|vala|wali|jo|hai|thoda|zara|bas|sirf|only|just|please|now|theek|thik|kuch|kuchh|yeh|ye|bhee|bhi|update|change|document|file|list|ise|isey|kya|kaise|kyun|badal|badlo|sahi|galat)$/;
const DEICTIC_RETAILER = /\b(?:is|isi|iss|usi|us|this|that|same|wahi|yahi)\s+(?:retailer|dukaan|dukan|store|shop|party)\b|\b(?:isme|isi\s+mein|yahan|same\s+retailer)\b/;
const DEICTIC_PRODUCT = /\b(?:isko|isse|iski|iska|usko|uski|uska|yeh|ye|this|it|isey|ise|is\s+product|is\s+item|is\s+line)\b/;

/** Lower-case words with digits in ASCII; "&" → "and"; punctuation (Gnani's commas) removed. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[À-ɏ]/g, (c) => c.normalize("NFD").replace(/[\u0300-\u036f]/g, "")) // "battī" is "batti"
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[੦-੯]/g, (d) => String(d.charCodeAt(0) - 0x0a66))
    .replace(/&/g, " and ")
    .replace(/(\d),(\d)/g, "$1$2")
    .replace(/[^\p{L}\p{N}.]+/gu, " ")
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Spelling-tolerant form of a word: Gnani writes the same name as "annapurna", "anapana", "annapoorna" … */
function phonetic(w: string): string {
  return w
    .replace(/aa/g, "a")
    .replace(/ee|ii/g, "i")
    .replace(/oo|uu/g, "u")
    .replace(/w/g, "v")
    .replace(/ph/g, "f")
    .replace(/sh/g, "s")
    .replace(/([a-z])\1+/g, "$1")
    .replace(/h(?=[^aeiou]|$)/g, "");
}
function levenshtein(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}
/** 0–1: how alike a heard word and a stored name word are. Short words must match exactly (after spelling folding). */
export function wordSimilarity(heard: string, stored: string): number {
  if (heard === stored) return 1;
  const a = phonetic(heard);
  const b = phonetic(stored);
  if (a === b) return 0.95;
  if (Math.min(a.length, b.length) < 4) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}
const threshold = (w: string) => (w.length >= 7 ? 0.7 : 0.78);

interface Hit {
  name: string;
  score: number;
  /** Token positions that matched. */
  at: number[];
}

/** How well the heard words name `name`; distinctive (non-generic) words decide, generic ones only break ties. */
function matchName(tokens: string[], name: string, used: Set<number>, ignore: (w: string) => boolean = () => false): Hit | null {
  const nameWords = words(name).filter((w) => !/^\d+(?:\.\d+)?(?:g|gm|kg|ml|l|ltr)?$/.test(w) && !ignore(w));
  const core = nameWords.filter((w) => !GENERIC.has(w));
  if (core.length === 0) return null;
  const at: number[] = [];
  let matched = 0;
  for (const cw of core) {
    let best = -1;
    let bestSim = 0;
    tokens.forEach((t, i) => {
      if (used.has(i) || at.includes(i) || STOP.has(t) || /^\d/.test(t)) return;
      // Gnani sometimes joins a Hindi/Punjabi case word to the name: "attadi" (atta di), "colgateki" (Colgate ki).
      const stem = t.replace(/(?:di|da|de|ki|ka|ke|ko|nu|ne|vich|mein)$/, "");
      const s = Math.max(wordSimilarity(t, cw), stem !== t && stem.length >= 3 ? wordSimilarity(stem, cw) : 0);
      if (s >= threshold(cw) && s > bestSim) {
        best = i;
        bestSim = s;
      }
    });
    if (best >= 0) {
      at.push(best);
      matched += bestSim;
    }
  }
  if (at.length === 0) return null;
  let generic = 0;
  for (const gw of nameWords.filter((w) => GENERIC.has(w) && !["the", "of", "and"].includes(w))) {
    const i = tokens.findIndex((t, k) => !used.has(k) && !at.includes(k) && t.replace(/s$/, "") === gw.replace(/s$/, ""));
    if (i >= 0) {
      generic++;
      at.push(i);
    }
  }
  return { name, score: matched / core.length + generic * 0.05, at };
}

/** The best-matching names; several when they tie (an ambiguous name is resolved, or asked about, by the server). */
function bestNames(tokens: string[], names: string[], used: Set<number>, minScore: number): { hits: Hit[]; spoken: string } | null {
  const scored = names.map((n) => matchName(tokens, n, used)).filter((h): h is Hit => h !== null && h.score >= minScore);
  if (scored.length === 0) return null;
  const top = Math.max(...scored.map((h) => h.score));
  const hits = scored.filter((h) => top - h.score < 0.04);
  const at = [...new Set(hits.flatMap((h) => h.at))].sort((a, b) => a - b);
  return { hits, spoken: at.map((i) => tokens[i]).join(" ") };
}

const uniq = <T,>(xs: T[]) => [...new Set(xs)];

/**
 * Reads one spoken change command. Returns null when it is not a change command at all (questions, navigation …
 * are handled elsewhere) so the caller can fall back to its other rules.
 */
export function understandCommand(text: string, context: InterpretContext & { focusedRetailer?: string | null; focusedProduct?: boolean; carry?: Carry }): Understood | null {
  const tokens = words(text);
  if (tokens.length === 0) return null;
  context = { ...context, retailers: context.retailers ?? [], products: context.products ?? [] };
  // Many lines at once ("saari quantity update kar do") is not one change: left to the rules that refuse it.
  if (BULK.test(` ${tokens.join(" ")} `)) return null;
  // A delivery clause ("baaki kal bhejna") is never saved inside another change: left to the rules that report it.
  if (/\s(?:kal|parso|parson|delivery|bhejna|baaki|baki)\s/.test(` ${tokens.join(" ")} `)) return null;
  const carry = context.carry ?? {};
  const used = new Set<number>();
  const joined = ` ${tokens.join(" ")} `;

  // --- Retailers (one, or two for a move). -------------------------------------------------------------------
  const retailerMatches: { name: string; spoken: string; ambiguous: boolean; at: number[] }[] = [];
  for (let k = 0; k < 2; k++) {
    const r = bestNames(tokens, context.retailers, used, 0.6);
    if (!r) break;
    const ambiguous = uniq(r.hits.map((h) => h.name)).length > 1;
    const at = uniq(r.hits.flatMap((h) => h.at));
    at.forEach((i) => used.add(i));
    retailerMatches.push({ name: ambiguous ? r.spoken : r.hits[0].name, spoken: r.spoken, ambiguous, at });
  }
  retailerMatches.sort((a, b) => Math.min(...a.at) - Math.min(...b.at));
  const saidThisRetailer = DEICTIC_RETAILER.test(joined);

  // --- Intent words. -----------------------------------------------------------------------------------------
  const has = (re: RegExp) => tokens.some((t, i) => !used.has(i) && re.test(t));
  const nahiChahiye = /\b(?:nahi|nahin|mat)\s+(?:chahiye|chaahiye|bhejo|bhejna|dena|chahie)\b/.test(joined);
  let intent: Carry["action"] | null = has(REMOVE) || nahiChahiye ? "remove" : has(MOVE) ? "move" : has(ADD) ? "add" : null;
  const up = has(UP);
  const down = has(DOWN);

  // --- Numbers and products. ---------------------------------------------------------------------------------
  const numbers = findNumbers(tokens).filter((n) => !used.has(n.start));
  const sizes = numbers.filter((n) => n.size);
  const inRetailer = (name: string | undefined) => (name ? context.products.filter((p) => p.retailer === name) : context.products);
  const knownRetailer = retailerMatches.find((r) => !r.ambiguous)?.name;
  // For a move, the line belongs to the "from" retailer (or any retailer); otherwise to the named one.
  let pool = intent === "move" ? context.products : inRetailer(knownRetailer);
  if (pool.length === 0) pool = context.products;
  const productNames = uniq(pool.map((p) => p.name).filter(Boolean));
  let product: { name: string; ambiguous: boolean } | null = null;
  const p = bestNames(tokens, productNames, used, 0.5);
  if (p) {
    let hits = p.hits;
    // A spoken size ("Colgate 200", "200 gram") picks between sizes of one product.
    if (hits.length > 1) {
      const sized = hits.filter((h) => numbers.some((n) => (n.size ? words(h.name).includes(n.size) : words(h.name).some((w) => w.startsWith(String(n.value)) && /\d(?:g|gm|kg|ml|l|ltr)$/.test(w)))));
      if (sized.length === 1) hits = sized;
    }
    // "24 se 32": the line that has 24 now is the one meant.
    if (uniq(hits.map((h) => h.name)).length > 1) {
      const said = new Set(numbers.map((n) => String(n.value)));
      const byValue = hits.filter((h) => pool.some((x) => x.name === h.name && x.quantity != null && said.has(String(Number(x.quantity)))));
      if (uniq(byValue.map((h) => h.name)).length === 1 && /\s(?:se|ton|from)\s/.test(joined)) hits = byValue;
    }
    const names = uniq(hits.map((h) => h.name));
    hits.flatMap((h) => h.at).forEach((i) => used.add(i));
    product = { name: names.length === 1 ? names[0] : p.spoken, ambiguous: names.length > 1 };
  }
  // A number said right next to the product name that is its size ("Colgate 200", "Atta 5 …") is part of the name.
  const productWords = product && !product.ambiguous ? words(product.name) : [];
  const productAt = p ? p.hits.flatMap((h) => h.at) : [];
  const isSize = (n: NumberMention) =>
    n.form === "digits" && productAt.some((i) => i === n.start - 1 || i === n.end) && ["g", "kg", "ml", "l"].some((u) => productWords.includes(`${n.value}${u}`));
  const values = numbers.filter((n) => !n.size && !isSize(n));
  void sizes;
  // A name said where a retailer goes ("Sharma store mein …", "… ke liye") that matches no retailer on this document is
  // passed on as said, so the server reports it as not found — it is never dropped (the change would hit another shop).
  const place = retailerMatches.length === 0 ? unmatchedPlace(tokens, used, numbers) : null;
  place?.at.forEach((i) => used.add(i));
  const unknownRetailer = place?.name ?? null;

  // --- Fill from context: "is retailer", "isko", and the last command. ---------------------------------------
  const retailer = intent === "move" ? (retailerMatches.length === 2 ? retailerMatches[0] : null) : (retailerMatches[0] ?? null);
  let retailerName = retailer?.name ?? (intent === "move" ? undefined : (unknownRetailer ?? undefined));
  let fromContext = false;
  if (!retailerName && saidThisRetailer) {
    retailerName = context.focusedRetailer ?? carry.retailer;
    fromContext = Boolean(retailerName);
    if (!retailerName) return { kind: "ask", missing: "retailer", reason: 'Which retailer do you mean by "this retailer"? Say the retailer\'s name.', carry: { ...carry } };
    // "Is retailer" is the one the conversation was about; a product that is not there is asked about, not moved.
    if (product && !product.ambiguous && !context.products.some((x) => x.name === product!.name && x.retailer === retailerName)) {
      const where = uniq(context.products.filter((x) => x.name === product!.name).map((x) => x.retailer).filter((r): r is string => Boolean(r)));
      return {
        kind: "ask",
        missing: "retailer",
        reason: `${product.name} is not on ${retailerName}'s table${where.length ? ` (it is on ${where.join(", ")})` : ""}. Which retailer do you mean?`,
        carry: { action: "update", product: product.name },
      };
    }
  }
  let productName = product?.name;
  let productFromFocus = false;
  if (!productName && carry.product && (!retailerName || inRetailer(retailerName).some((x) => x.name === carry.product))) {
    // A follow-up about the same line: "32 kar do", "rate 40 kar do", "quantity badha ke 32 kar dena".
    if (values.length > 0 || DEICTIC_PRODUCT.test(joined) || (intent && intent !== "add") || up || down) {
      productName = carry.product;
      if (!retailerName && carry.retailer) retailerName = carry.retailer;
    }
  }
  if (!productName && DEICTIC_PRODUCT.test(joined) && context.focusedProduct) productFromFocus = true;
  // Words that name no line on this document ("kalgat") are passed on as heard: the server says it is not found, or
  // offers the line a known mishearing points to (D-051) — never silently replaced by a similar name.
  let unknownProduct = false;
  if (!productName && !productFromFocus && intent !== "add" && (values.length > 0 || intent === "remove" || intent === "move")) {
    const heard = unmatchedWords(tokens, used, numbers);
    if (heard) {
      productName = heard;
      unknownProduct = true;
    }
  }
  if (!retailerName && productName && carry.retailer && inRetailer(carry.retailer).some((x) => x.name === productName) && context.products.filter((x) => x.name === productName).length > 1) {
    retailerName = carry.retailer;
    fromContext = true;
  }

  // --- Field. ------------------------------------------------------------------------------------------------
  let field: Field | null = null;
  for (const t of tokens) if (FIELD_WORDS[t]) field = field ?? FIELD_WORDS[t];
  if (!field && /₹/.test(text)) field = "selling_rate";
  const unitAfter = (n: NumberMention) => {
    const next = tokens[n.end];
    return next && normaliseUnit(next) !== null ? next : null;
  };

  // --- Which action? -----------------------------------------------------------------------------------------
  const anyEntity = Boolean(retailerName || productName || productFromFocus);
  if (!intent) {
    const setVerb = has(SET_VERB);
    if (values.length > 0 && (anyEntity || field || carry.product) && (setVerb || up || down || field)) intent = "update";
    else if ((up || down) && (anyEntity || carry.product)) intent = "update";
    // "Raju store mein Colgate kar do": a change of a named line without the number — asked for, not refused.
    else if (setVerb && (productName || productFromFocus) && values.length === 0) intent = "update";
    // A bare answer ("tees", "32") to the previous command.
    else if (values.length > 0 && carry.action && !product && retailerMatches.length === 0) intent = carry.action === "add" ? "add" : "update";
  }
  if (!intent) return null;

  const outCarry: Carry = { action: intent, retailer: retailerName ?? (intent === "move" ? undefined : carry.retailer), product: productName, field: field ?? undefined };
  const productRef = productName ?? (productFromFocus ? FOCUSED_LINE : null);
  const notes: string[] = [];
  if (fromContext && retailerName) notes.push(`"${retailerName}" was taken from the conversation.`);

  if (intent === "remove") {
    if (!productRef) return { kind: "ask", missing: "product", reason: "Which product should be removed? Say the product name.", carry: outCarry };
    return { kind: "action", action: { action: "remove_order_line", product: productRef, ...(retailerName ? { retailer: retailerName } : {}) }, certain: !product?.ambiguous && !retailer?.ambiguous && !unknownProduct, notes, alternatives: [], carry: outCarry };
  }

  if (intent === "move") {
    // Two retailers: the one said with "se"/"ton"/"from" is where it is now; the other is where it goes.
    let from = retailerMatches.length === 2 ? retailerMatches[0] : null;
    let to = retailerMatches.length === 2 ? retailerMatches[1] : (retailerMatches[0] ?? null);
    if (from && to) {
      const after = (r: { at: number[] }) => tokens[Math.max(...r.at) + 1] ?? "";
      if (/^(?:se|ton|from)$/.test(after(to)) || (tokens[Math.min(...to.at) - 1] ?? "") === "from") [from, to] = [to, from];
    }
    if (!productRef) return { kind: "ask", missing: "product", reason: "Which product should be moved? Say the product name.", carry: outCarry };
    if (!to) return { kind: "ask", missing: "to_retailer", reason: `Which retailer should ${productName ?? "the line"} move to?`, carry: { ...outCarry, retailer: undefined } };
    return {
      kind: "action",
      action: { action: "move_order_line", product: productRef, to_retailer: to.name, ...(from ? { retailer: from.name } : {}) },
      certain: !product?.ambiguous && !to.ambiguous,
      notes,
      alternatives: [],
      carry: { ...outCarry, retailer: from?.name, toRetailer: to.name },
    };
  }

  // update / add: a value is needed.
  const pick = pickValue(tokens, values, intent, productName ? context.products.find((x) => x.name === productName && (!retailerName || x.retailer === retailerName)) : undefined, field);
  if ("ask" in pick) return pick.options.length ? { kind: "ask", missing: "which_number", reason: pick.ask, carry: outCarry, options: pick.options } : { kind: "ask", missing: "value", reason: pick.ask, carry: { ...outCarry, field: field ?? "quantity" } };
  const value = pick.value;

  if (intent === "add") {
    // A new line: the product name is what was said (not necessarily on the document), the unit is needed.
    const r = retailerName;
    if (!r) return { kind: "ask", missing: "retailer", reason: "Which retailer should the line be added to?", carry: outCarry };
    if (!value) return { kind: "ask", missing: "value", reason: "How many should be added? Say the quantity.", carry: outCarry };
    const unitWord = unitAfter(value);
    const unit = unitWord ? normaliseUnit(unitWord) : null;
    const name = productName ?? spokenProductName(tokens, used, value);
    if (!name) return { kind: "ask", missing: "product", reason: `Which product should be added to ${r}?`, carry: outCarry };
    if (!unit) return { kind: "ask", missing: "unit", reason: `${value.value} what — boxes, packets or pieces?`, carry: { ...outCarry, product: name, value: String(value.value) } };
    return {
      kind: "action",
      action: { action: "add_order_line", retailer: r, product_name: name, quantity: String(value.value), unit },
      certain: value.alternatives.length === 0 && !retailer?.ambiguous && !unknownRetailer && Boolean(has(ADD)),
      notes: [...notes, ...(value.form === "hindi" ? [`"${value.raw}" was read as ${value.value}.`] : [])],
      alternatives: value.alternatives,
      carry: { ...outCarry, product: name, value: String(value.value), unit },
    };
  }

  // update
  if (!productRef) return { kind: "ask", missing: "product", reason: `Which product${retailerName ? ` at ${retailerName}` : ""}? Say the product name.`, carry: outCarry };
  const line = productName ? context.products.find((x) => x.name === productName && (!retailerName || x.retailer === retailerName)) : undefined;
  const f: Field = field ?? "quantity";
  if (!value) {
    const what = f === "selling_rate" ? "rate" : "quantity";
    return { kind: "ask", missing: "value", reason: `What should the ${what} of ${productName ?? "this line"} be? Say the number.`, carry: { ...outCarry, field: f } };
  }
  let newValue = value.value;
  let certain = !product?.ambiguous && !retailer?.ambiguous && !unknownRetailer && !unknownProduct && value.alternatives.length === 0;
  // "5 aur badha do" (by 5) vs "badha ke 32 kar do" (to 32): only "to" is read without asking.
  const relative = (up || down) && pick.relative;
  if (relative) {
    const current = Number(line?.quantity ?? NaN);
    if (!Number.isFinite(current)) return { kind: "ask", missing: "value", reason: `What should the new ${f === "selling_rate" ? "rate" : "quantity"} be? Say the final number.`, carry: { ...outCarry, field: f } };
    newValue = up ? current + value.value : current - value.value;
    notes.push(`${up ? "Increase" : "Decrease"} by ${value.value}: ${current} → ${newValue}.`);
    certain = false;
  }
  // Context checks: a "from" value that is not the stored one, a unit that is not the line's unit, a jump far out of range.
  if (pick.from !== undefined && line?.quantity != null && f === "quantity" && Number(line.quantity) !== pick.from) {
    notes.push(`You said "from ${pick.from}", but the stored quantity is ${line.quantity}. Check the line before applying.`);
    certain = false;
  }
  const unitWord = unitAfter(value);
  if (unitWord && f === "quantity" && line?.unit && normaliseUnit(unitWord) !== normaliseUnit(line.unit)) {
    notes.push(`"${unitWord}" was heard, but the line is in ${line.unit}; only the quantity changes.`);
    certain = false;
  }
  const current = Number(line?.quantity ?? NaN);
  if (f === "quantity" && Number.isFinite(current) && current > 0 && newValue >= Math.max(current * 5, 50)) {
    notes.push(`${newValue} is much more than the current ${current}. Check the number.`);
    certain = false;
  }
  if (value.form === "hindi") notes.push(`"${value.raw}" was read as ${value.value}.`);
  return {
    kind: "action",
    action: { action: "update_order_line", product: productRef, field: f, new_value: String(newValue), ...(retailerName ? { retailer: retailerName } : {}) },
    certain,
    notes,
    alternatives: relative ? [] : value.alternatives,
    carry: { ...outCarry, field: f, value: String(newValue) },
  };
}

/**
 * The value among the numbers heard: one number; or "X se Y" / "from X to Y" / "X ki jagah Y" (Y, from X); or, for
 * "badha/ghata", whether it is a target ("badha ke 32 kar do") or an amount ("5 aur badha do"). Several unrelated
 * numbers are asked about, never chosen.
 */
function pickValue(
  tokens: string[],
  numbers: NumberMention[],
  intent: "update" | "add",
  line: { quantity?: string | null } | undefined,
  field: Field | null,
): { value: NumberMention | null; from?: number; relative?: boolean } | { ask: string; options: string[] } {
  void field;
  if (numbers.length === 0) return { value: null };
  if (numbers.length === 1) {
    const n = numbers[0];
    const next = tokens.slice(n.end, n.end + 3).join(" ");
    const prev = tokens.slice(Math.max(0, n.start - 2), n.start).join(" ");
    // "chaalis se …" names what the line has NOW (from 40); the new value was not heard (live test 2026-11-05: Gnani
    // dropped "battees" after "chaalis se"). Asked for — never applied as the new value.
    if (/^(?:se|ton|from)\b/.test(next) || /\bfrom$/.test(prev)) {
      return { ask: `I heard "from ${n.value}" but not the new value. What should it be?`, options: [] };
    }
    // "5 aur badha do", "by 5", "5 se badha do": an amount; "badha ke 32 kar do", "badha kar 32", "32 tak": a target.
    const relative = /^(?:aur|or|more|extra|zyada)\b/.test(next) || /\bby$/.test(prev) || /^(?:se\s+)?(?:badha|ghata|kam|increase|decrease|reduce)/.test(next);
    const target = /\b(?:ke|kar|karke|to|tak)$/.test(prev) || /^(?:tak|kar|kardo|cardo|karo|karna|karni|kar\s+do)/.test(next);
    return { value: n, relative: relative && !target };
  }
  if (numbers.length === 2) {
    const [a, b] = numbers;
    const between = tokens.slice(a.end, b.start).join(" ");
    if (/^(?:se|ton|from|to|ki jagah|ke jagah|ki bajaye|instead of|ko)$/.test(between) || /\b(?:se|ton|jagah)\b/.test(between)) {
      return { value: b, from: a.value };
    }
    if (tokens[a.start - 1] === "from" && between === "to") return { value: b, from: a.value };
    // One of them is what the line already has: the other is the new value.
    const current = line?.quantity != null ? Number(line.quantity) : NaN;
    if (Number.isFinite(current) && intent === "update") {
      if (a.value === current && b.value !== current) return { value: b, from: a.value };
      if (b.value === current && a.value !== current) return { value: a, from: b.value };
    }
  }
  const options = uniq(numbers.map((n) => String(n.value)));
  return { ask: `I heard more than one number (${options.join(", ")}). Which one is the new value?`, options };
}

/** Content words left over after names, numbers, verbs and filler: a product name said that is not on the document. */
function unmatchedWords(tokens: string[], used: Set<number>, numbers: NumberMention[]): string | null {
  const isNumber = (i: number) => numbers.some((n) => i >= n.start && i < n.end);
  const left = tokens.filter(
    (w, i) =>
      !used.has(i) && !isNumber(i) && !STOP.has(w) && !NOT_A_NAME.has(w) && !FIELD_WORDS[w] && normaliseUnit(w) === null && !SET_VERB.test(w) && !REMOVE.test(w) && !MOVE.test(w) && !ADD.test(w) && !UP.test(w) && !DOWN.test(w) && !GENERIC.has(w) && !FILLER.test(w) && w.length >= 3,
  );
  return left.length > 0 && left.length <= 3 ? title(left.join(" ")) : null;
}

/** Words that name the place itself, not a retailer ("is retailer mein", "file mein", "table mein"). */
const NOT_A_NAME = new Set(["retailer", "retailers", "dukaan", "dukan", "party", "document", "file", "list", "order", "orders", "table", "slip", "line", "item", "product", "isme", "usme", "yahan", "wahan"]);

/**
 * The words right before a place marker ("<name> mein / me / vich / ke yahan / ke liye / lai / se / ko") that were not
 * matched as a retailer, product, number or filler: a retailer name that is not on this document. Null if none.
 */
function unmatchedPlace(tokens: string[], used: Set<number>, numbers: NumberMention[]): { name: string; at: number[] } | null {
  const isNumber = (i: number) => numbers.some((n) => i >= n.start && i < n.end);
  for (let m = 1; m < tokens.length; m++) {
    const t = tokens[m];
    const marker = /^(?:mein|me|main|mine|may|vich|wich|ch|lai|se|ton|ko)$/.test(t) || (t === "yahan" && tokens[m - 1] === "ke") || (t === "liye" && tokens[m - 1] === "ke");
    if (!marker) continue;
    const end = t === "yahan" || t === "liye" ? m - 1 : m;
    const name: string[] = [];
    const at: number[] = [];
    for (let i = end - 1; i >= 0 && name.length < 3; i--) {
      const w = tokens[i];
      if (used.has(i) || isNumber(i) || STOP.has(w) || NOT_A_NAME.has(w) || FIELD_WORDS[w] || normaliseUnit(w) !== null || SET_VERB.test(w)) break;
      name.unshift(w);
      at.push(i);
    }
    if (name.some((w) => w.length >= 3 && !GENERIC.has(w))) return { name: title(name.join(" ")), at };
  }
  return null;
}

/** For an addition of a product not on the document: the words around the number that are not retailer, verb or filler. */
function spokenProductName(tokens: string[], used: Set<number>, value: NumberMention): string | null {
  const skip = (t: string, i: number) =>
    used.has(i) || STOP.has(t) || ADD.test(t) || SET_VERB.test(t) || normaliseUnit(t) !== null || (i >= value.start && i < value.end) || /^\d/.test(t) || FIELD_WORDS[t] !== undefined;
  // Prefer the words right after the unit ("5 packet Maggi"), else right before the number ("Maggi ke 5 packet").
  const after: string[] = [];
  for (let i = value.end + 1; i < tokens.length && !skip(tokens[i], i); i++) after.push(tokens[i]);
  if (after.length) return title(after.join(" "));
  const before: string[] = [];
  for (let i = value.start - 1; i >= 0 && !skip(tokens[i], i); i--) before.unshift(tokens[i]);
  // "Maggi ke 5 packet": skip the "ke" right before the number.
  if (!before.length && STOP.has(tokens[value.start - 1] ?? "")) {
    for (let i = value.start - 2; i >= 0 && !skip(tokens[i], i); i--) before.unshift(tokens[i]);
  }
  return before.length ? title(before.join(" ")) : null;
}
const title = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
