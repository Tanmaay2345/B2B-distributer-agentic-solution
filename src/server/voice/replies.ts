/**
 * What the assistant says back, in the language the command was spoken in (D-082): English, Hindi (Devanagari),
 * Hinglish, Punjabi (Gurmukhi) or Punjabi-English (Latin letters). Built on the server from the server's own result —
 * the proposal's resolved line, its before/after values, the clarification or refusal — never from the command text and
 * never by a model, so the words always match what was (or was not) done. Retailer and product names, quantities and
 * units are always given exactly as stored, never translated. Only the wording changes with the language; nothing here
 * can change what is applied.
 */
import type { PreviewChange, Proposal } from "@/domain/actions";
import type { FieldSnapshot, ReviewState } from "@/domain/types";
import { GNANI_REPLY_VOICE, type LanguageContext, type ReplyLanguage } from "./language";

export interface Reply {
  /** The sentence shown. */
  text: string;
  /** What is said aloud when it should be shorter than what is shown (D-094); otherwise `text` is spoken. */
  spoken?: string;
  /** For a change applied at once: the line said while it is being saved ("Theek hai — … kar rahe hain…"). */
  working?: string;
  language: ReplyLanguage;
  /** How it is spoken: Gnani's documented language code and voice for this language. */
  speech: { language: string; voice: string };
}

type L = ReplyLanguage;
type Gender = "f" | "m";

/** Field words: the name used in each language (business words such as "quantity" stay as everyone says them). */
const FIELD: Record<string, { word: Record<L, string>; g: Gender }> = {
  quantity: { word: { en: "quantity", hi: "quantity", hinglish: "quantity", pa: "quantity", "pa-en": "quantity" }, g: "f" },
  rate: { word: { en: "rate", hi: "rate", hinglish: "rate", pa: "rate", "pa-en": "rate" }, g: "m" },
  unit: { word: { en: "unit", hi: "unit", hinglish: "unit", pa: "unit", "pa-en": "unit" }, g: "f" },
  discountOrScheme: { word: { en: "scheme", hi: "scheme", hinglish: "scheme", pa: "scheme", "pa-en": "scheme" }, g: "f" },
  productName: { word: { en: "name", hi: "नाम", hinglish: "naam", pa: "ਨਾਂ", "pa-en": "naam" }, g: "m" },
  retailerName: { word: { en: "name", hi: "नाम", hinglish: "naam", pa: "ਨਾਂ", "pa-en": "naam" }, g: "m" },
  deliveryOrInstructions: { word: { en: "delivery note", hi: "delivery note", hinglish: "delivery note", pa: "delivery note", "pa-en": "delivery note" }, g: "m" },
  details: { word: { en: "details", hi: "जानकारी", hinglish: "jaankari", pa: "ਜਾਣਕਾਰੀ", "pa-en": "jaankari" }, g: "f" },
};
/** The interpreter's field names, for a question about a command not yet resolved to a line. */
const ALIAS: Record<string, string> = { selling_rate: "rate", product_name: "productName", discount_or_scheme: "discountOrScheme", retailer_name: "retailerName", delivery_instructions: "deliveryOrInstructions" };
/** No field named means a quantity (the commonest change); an unknown one is never called a quantity. */
const fieldOf = (key: string | undefined) => (key === undefined ? FIELD.quantity : (FIELD[ALIAS[key] ?? key] ?? FIELD.details));

/** Possessive ("ki", "का", "ਦੀ" …) and perfect ("kar di hai", "कर दिया है" …) that agree with the field's gender. */
const OF: Record<L, Record<Gender, string>> = { en: { f: "", m: "" }, hi: { f: "की", m: "का" }, hinglish: { f: "ki", m: "ka" }, pa: { f: "ਦੀ", m: "ਦਾ" }, "pa-en": { f: "di", m: "da" } };
const DID: Record<L, Record<Gender, string>> = {
  en: { f: "", m: "" },
  hi: { f: "कर दी है", m: "कर दिया है" },
  hinglish: { f: "kar di hai", m: "kar diya hai" },
  pa: { f: "ਕਰ ਦਿੱਤੀ ਹੈ", m: "ਕਰ ਦਿੱਤਾ ਹੈ" },
  "pa-en": { f: "kar ditti hai", m: "kar ditta hai" },
};
const IN: Record<L, string> = { en: "at", hi: "में", hinglish: "mein", pa: "ਵਿੱਚ", "pa-en": "vich" };
const FROM: Record<L, string> = { en: "from", hi: "से", hinglish: "se", pa: "ਤੋਂ", "pa-en": "ton" };
const DONE: Record<L, string> = { en: "Done!", hi: "हो गया!", hinglish: "Ho gaya!", pa: "ਹੋ ਗਿਆ!", "pa-en": "Ho gaya!" };
const OK: Record<L, string> = { en: "Okay —", hi: "ठीक है —", hinglish: "Theek hai —", pa: "ਠੀਕ ਹੈ —", "pa-en": "Theek hai —" };
const NOTHING_CHANGED: Record<L, string> = {
  en: "Nothing was changed.",
  hi: "कुछ भी नहीं बदला।",
  hinglish: "Kuch bhi change nahi hua.",
  pa: "ਕੁਝ ਵੀ ਨਹੀਂ ਬਦਲਿਆ।",
  "pa-en": "Kuch vi change nahi hoya.",
};
const CONFIRM_FIRST: Record<L, string> = {
  en: "Nothing changes until you confirm.",
  hi: "आपके confirm करने पर ही बदलाव होगा।",
  hinglish: "Aap confirm karenge tabhi change hoga.",
  pa: "ਤੁਹਾਡੇ confirm ਕਰਨ 'ਤੇ ਹੀ ਬਦਲਾਅ ਹੋਵੇਗਾ।",
  "pa-en": "Tusi confirm karoge taan hi change hovega.",
};

const shown = (v: FieldSnapshot | string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  return v.status === "present" && v.value !== null ? String(v.value) : null;
};

/** The line, retailer and values a proposal is about, read from the document as it was before the change. */
export interface ChangeFacts {
  kind: "update" | "add" | "remove" | "move" | "undo" | "restore" | "retailer" | "other";
  product: string | null;
  retailer: string | null;
  toRetailer: string | null;
  field: string | undefined;
  before: string | null;
  after: string | null;
  quantity?: string;
  unit?: string;
}

export function factsOf(proposal: Proposal, review: ReviewState | null): ChangeFacts {
  const change: PreviewChange | undefined = proposal.preview.changes[0];
  const op = proposal.ops?.[0] as { op?: string; row?: { productName: { value: string | null }; groupId: string | null }; groupId?: string; values?: { productName: string; quantity: string; unit: string } } | undefined;
  const rowOf = (id: string | undefined) => review?.rows.find((r) => r.id === id);
  const retailerOf = (groupId: string | null | undefined) => (groupId ? (review?.groups.find((g) => g.id === groupId)?.retailerName.value ?? null) : null);
  const a = proposal.action;
  const before = shown(change?.before);
  const after = shown(change?.after);
  if (op?.op === "restore_row" && op.row) return { kind: "restore", product: op.row.productName.value, retailer: retailerOf(op.row.groupId), toRetailer: null, field: undefined, before: null, after: null };
  if (a.action === "add_order_line") {
    const groupId = op?.groupId ?? null;
    return { kind: "add", product: a.product_name, retailer: retailerOf(groupId) ?? (typeof a.retailer === "string" ? a.retailer : null), toRetailer: null, field: "quantity", before: null, after: String(a.quantity), quantity: String(a.quantity), unit: a.unit };
  }
  const row = change?.target.kind === "row" ? rowOf(change.target.id) : undefined;
  const product = row?.productName.value ?? null;
  const retailer = change?.target.kind === "group" ? retailerOf(change.target.id) : retailerOf(row?.groupId);
  const field = change?.target.field;
  switch (a.action) {
    case "update_order_line":
      return { kind: "update", product, retailer, toRetailer: null, field: field ?? "quantity", before, after };
    case "remove_order_line":
      return { kind: "remove", product, retailer, toRetailer: null, field: undefined, before: null, after: null };
    case "move_order_line":
      return { kind: "move", product, retailer, toRetailer: after, field: undefined, before: null, after: null };
    case "revert_change":
      return { kind: "undo", product, retailer, toRetailer: null, field, before, after };
    case "update_retailer":
      return { kind: "retailer", product: null, retailer, toRetailer: null, field, before, after };
    default:
      return { kind: "other", product, retailer, toRetailer: null, field, before, after };
  }
}

const at = (l: L, retailer: string | null) => (retailer ? (l === "en" ? ` at ${retailer}` : `${retailer} ${IN[l]} `) : "");

/** "Done! …" after a change was saved. */
/**
 * Said aloud once the server has saved the change, and only then. Only ever built from an applied result (D-094). A table per language, so adding
 * a language to `ReplyLanguage` will not compile until it has its words.
 */
const COMPLETE: Record<L, string> = { en: "Done.", hi: "हो गया, भैया।", hinglish: "Ho gaya, bhaiya.", pa: "ਹੋ ਗਿਆ ਜੀ।", "pa-en": "Ho gaya ji." };
const UNDONE: Record<L, string> = { en: "Done, that's undone.", hi: "वापस कर दिया, भैया।", hinglish: "Undo ho gaya, bhaiya.", pa: "ਵਾਪਸ ਕਰ ਦਿੱਤਾ ਜੀ।", "pa-en": "Undo ho gaya ji." };
/** Closes the turn: the microphone stays off until the person presses the button again (D-100). */
const ANOTHER: Record<L, string> = { en: "Anything else to change?", hi: "और कुछ change करना है?", hinglish: "Aur kuch change karna hai?", pa: "ਹੋਰ ਕੁਝ change ਕਰਨਾ ਹੈ?", "pa-en": "Hor kuch change karna hai?" };
function saidDone(l: L, f: ChangeFacts): string {
  if (f.kind === "undo" || f.kind === "restore") return UNDONE[l];
  if (f.kind !== "update" || !f.product) return COMPLETE[l];
  const { word, g } = fieldOf(f.field);
  if (l === "en") return `Done. ${f.product} ${word.en} updated.`;
  return `${COMPLETE[l]} ${f.product} ${OF[l][g]} ${word[l]} update ${DID[l][g]}${l === "hi" || l === "pa" ? "।" : "."}`;
}
/** One utterance, so a turn costs one paid speech request and the two sentences can never overlap. */
export const completionSpoken = (l: L, f: ChangeFacts): string => `${saidDone(l, f)} ${ANOTHER[l]}`;

/** Said aloud as the two choices open (D-096): the question itself, and a word that says it can be answered by voice. */
export function whichQuantitySpoken(l: L, [a, b]: string[]): string {
  return { en: `${a} or ${b}?`, hi: `${a} या ${b}, भैया?`, hinglish: `${a} ya ${b}, bhaiya?`, pa: `${a} ਜਾਂ ${b} ਜੀ?`, "pa-en": `${a} ja ${b} ji?` }[l];
}

/** An answer that settled nothing: the choices are said again, and nothing was changed. */
export function notOfferedText(l: L, [a, b]: string[]): string {
  return { en: `I didn't catch that. Say ${a} or ${b}, or tap one.`, hi: `समझ नहीं आया। ${a} या ${b} बोलिए, या एक चुनिए।`, hinglish: `Samajh nahi aaya. ${a} ya ${b} boliye, ya ek chuniye.`, pa: `ਸਮਝ ਨਹੀਂ ਆਇਆ। ${a} ਜਾਂ ${b} ਬੋਲੋ, ਜਾਂ ਇੱਕ ਚੁਣੋ।`, "pa-en": `Samajh nahi aaya. ${a} ja ${b} bolo, ja ikk chuno.` }[l];
}

/** Said aloud when a change is ready but not made: it never sounds finished (D-094). The card shows the full question. */
const READY: Record<L, string> = { en: "It's ready. Please confirm.", hi: "तैयार है, confirm कर दीजिए।", hinglish: "Taiyaar hai, bhaiya. Confirm kar dijiye.", pa: "ਤਿਆਰ ਹੈ ਜੀ, confirm ਕਰ ਦਿਓ।", "pa-en": "Tayyar hai ji, confirm kar deo." };
export const readySpoken = (l: L) => READY[l];

export function appliedText(l: L, f: ChangeFacts): string {
  const fd = fieldOf(f.field);
  const fw = fd.word[l];
  const of = OF[l][fd.g];
  const did = DID[l][fd.g];
  const p = f.kind === "retailer" ? (l === "en" ? "the retailer" : "Retailer") : (f.product ?? (l === "en" ? "the line" : l === "hi" ? "यह product" : l === "pa" ? "ਇਹ product" : l === "pa-en" ? "eh product" : "yeh product"));
  const where = f.kind === "retailer" ? null : f.retailer;
  const addTo = f.retailer ?? (l === "en" ? "the retailer" : "retailer");
  const change = (from: string | null, to: string | null) =>
    l === "en" ? (from ? `from ${from} to ${to}` : `to ${to}`) : from ? `${from} ${FROM[l]} ${to}` : `${to}`;
  switch (f.kind) {
    case "update":
    case "retailer":
      if (l === "en") return `${DONE.en} I've updated the ${fw} of ${p}${at(l, where)} ${change(f.before, f.after)}.`;
      return `${DONE[l]} ${at(l, where)}${p} ${of} ${fw} ${change(f.before, f.after)} ${did}${l === "hi" || l === "pa" ? "।" : "."}`;
    case "add":
      return {
        en: `${DONE.en} I've added ${f.quantity} ${f.unit} of ${p} to ${addTo}.`,
        hi: `${DONE.hi} ${addTo} में ${p} के ${f.quantity} ${f.unit} जोड़ दिए हैं।`,
        hinglish: `${DONE.hinglish} ${addTo} mein ${p} ke ${f.quantity} ${f.unit} add kar diye hain.`,
        pa: `${DONE.pa} ${addTo} ਵਿੱਚ ${p} ਦੇ ${f.quantity} ${f.unit} ਜੋੜ ਦਿੱਤੇ ਹਨ।`,
        "pa-en": `${DONE["pa-en"]} ${addTo} vich ${p} de ${f.quantity} ${f.unit} add kar ditte ne.`,
      }[l];
    case "remove":
      return {
        en: `${DONE.en} I've removed ${p}${f.retailer ? ` from ${f.retailer}` : ""}.`,
        hi: `${DONE.hi} ${p} को ${f.retailer ? `${f.retailer} से ` : ""}हटा दिया है।`,
        hinglish: `${DONE.hinglish} ${p} ko ${f.retailer ? `${f.retailer} se ` : ""}hata diya hai.`,
        pa: `${DONE.pa} ${p} ਨੂੰ ${f.retailer ? `${f.retailer} ਤੋਂ ` : ""}ਹਟਾ ਦਿੱਤਾ ਹੈ।`,
        "pa-en": `${DONE["pa-en"]} ${p} nu ${f.retailer ? `${f.retailer} ton ` : ""}hata ditta hai.`,
      }[l];
    case "move":
      return {
        en: `${DONE.en} I've moved ${p}${f.retailer ? ` from ${f.retailer}` : ""} to ${f.toRetailer}.`,
        hi: `${DONE.hi} ${p} को ${f.retailer ? `${f.retailer} से ` : ""}${f.toRetailer} में भेज दिया है।`,
        hinglish: `${DONE.hinglish} ${p} ko ${f.retailer ? `${f.retailer} se ` : ""}${f.toRetailer} mein move kar diya hai.`,
        pa: `${DONE.pa} ${p} ਨੂੰ ${f.retailer ? `${f.retailer} ਤੋਂ ` : ""}${f.toRetailer} ਵਿੱਚ ਭੇਜ ਦਿੱਤਾ ਹੈ।`,
        "pa-en": `${DONE["pa-en"]} ${p} nu ${f.retailer ? `${f.retailer} ton ` : ""}${f.toRetailer} vich move kar ditta hai.`,
      }[l];
    case "undo":
      if (f.after === null || !f.product) {
        return { en: `${DONE.en} I've undone the last change.`, hi: `${DONE.hi} पिछला बदलाव वापस कर दिया है।`, hinglish: `${DONE.hinglish} Pichla change undo kar diya hai.`, pa: `${DONE.pa} ਪਿਛਲਾ ਬਦਲਾਅ ਵਾਪਸ ਕਰ ਦਿੱਤਾ ਹੈ।`, "pa-en": `${DONE["pa-en"]} Pichhla change undo kar ditta hai.` }[l];
      }
      return {
        en: `${DONE.en} I've undone the last change — the ${fw} of ${p} is back to ${f.after}.`,
        hi: `${DONE.hi} पिछला बदलाव वापस कर दिया है — ${p} ${of} ${fw} अब फिर से ${f.after} है।`,
        hinglish: `${DONE.hinglish} Pichla change undo kar diya hai — ${p} ${of} ${fw} ab phir se ${f.after} hai.`,
        pa: `${DONE.pa} ਪਿਛਲਾ ਬਦਲਾਅ ਵਾਪਸ ਕਰ ਦਿੱਤਾ ਹੈ — ${p} ${of} ${fw} ਹੁਣ ਫਿਰ ${f.after} ਹੈ।`,
        "pa-en": `${DONE["pa-en"]} Pichhla change undo kar ditta hai — ${p} ${of} ${fw} hun pher ${f.after} hai.`,
      }[l];
    case "restore":
      return {
        en: `${DONE.en} I've put back the line ${p}${f.retailer ? ` for ${f.retailer}` : ""}.`,
        hi: `${DONE.hi} ${f.retailer ? `${f.retailer} में ` : ""}${p} की line वापस ला दी है।`,
        hinglish: `${DONE.hinglish} ${f.retailer ? `${f.retailer} mein ` : ""}${p} ki line wapas laa di hai.`,
        pa: `${DONE.pa} ${f.retailer ? `${f.retailer} ਵਿੱਚ ` : ""}${p} ਦੀ line ਵਾਪਸ ਲਿਆ ਦਿੱਤੀ ਹੈ।`,
        "pa-en": `${DONE["pa-en"]} ${f.retailer ? `${f.retailer} vich ` : ""}${p} di line wapas le aandi hai.`,
      }[l];
    default:
      return { en: `${DONE.en} The change is saved.`, hi: `${DONE.hi} बदलाव save हो गया है।`, hinglish: `${DONE.hinglish} Change save ho gaya hai.`, pa: `${DONE.pa} ਬਦਲਾਅ save ਹੋ ਗਿਆ ਹੈ।`, "pa-en": `${DONE["pa-en"]} Change save ho gaya hai.` }[l];
  }
}

/** "Okay — updating …" while an applied change is shown being saved. */
export function workingText(l: L, f: ChangeFacts): string {
  if (f.kind === "undo" || f.kind === "other") {
    const undo = { en: "undoing the last change…", hi: "पिछला बदलाव वापस कर रहे हैं…", hinglish: "pichla change undo kar rahe hain…", pa: "ਪਿਛਲਾ ਬਦਲਾਅ ਵਾਪਸ ਕਰ ਰਹੇ ਹਾਂ…", "pa-en": "pichhla change undo kar rahe haan…" };
    const save = { en: "saving the change…", hi: "बदलाव save कर रहे हैं…", hinglish: "change save kar rahe hain…", pa: "ਬਦਲਾਅ save ਕਰ ਰਹੇ ਹਾਂ…", "pa-en": "change save kar rahe haan…" };
    return `${OK[l]} ${(f.kind === "undo" ? undo : save)[l]}`;
  }
  const done = appliedText(l, f).slice(DONE[l].length).trim();
  if (l === "en") return `${OK.en} ${done.replace(/^I've /, "").replace(/^updated/, "updating").replace(/^added/, "adding").replace(/^removed/, "removing").replace(/^moved/, "moving").replace(/^put back/, "putting back").replace(/\.$/, "…")}`;
  // The sentence as said when done, with its finished verb turned into "… rahe hain".
  const progressive: Record<Exclude<L, "en">, [RegExp, string]> = {
    hi: [/(कर|जोड़|हटा|भेज|ला) (?:दी|दिया|दिए) हैं?।$/, "$1 रहे हैं…"],
    hinglish: [/(kar|hata|laa) (?:di|diya|diye) hain?\.$/, "$1 rahe hain…"],
    pa: [/(ਕਰ|ਜੋੜ|ਹਟਾ|ਭੇਜ|ਲਿਆ) (?:ਦਿੱਤੀ|ਦਿੱਤਾ|ਦਿੱਤੇ) (?:ਹੈ|ਹਨ)।$/, "$1 ਰਹੇ ਹਾਂ…"],
    "pa-en": [/(kar|hata) (?:ditti|ditta|ditte) (?:hai|ne)\.$/, "$1 rahe haan…"],
  };
  const [re, by] = progressive[l];
  return `${OK[l]} ${done.replace(re, by).replace(/le aandi hai\.$/, "le aa rahe haan…")}`;
}

/** The question shown with a change that still needs one confirmation (removing or moving a line, a doubtful value). */
export function confirmText(l: L, f: ChangeFacts): string {
  const fd = fieldOf(f.field);
  const fw = fd.word[l];
  const of = OF[l][fd.g];
  const p = f.kind === "retailer" ? (l === "en" ? "the retailer" : "Retailer") : (f.product ?? (l === "en" ? "this line" : l === "hi" ? "यह product" : l === "pa" ? "ਇਹ product" : l === "pa-en" ? "eh product" : "yeh product"));
  const where = f.kind === "retailer" ? null : f.retailer;
  let q: string;
  switch (f.kind) {
    case "remove":
      q = { en: `Shall I remove ${p}${f.retailer ? ` from ${f.retailer}` : ""}?`, hi: `क्या ${f.retailer ? `${f.retailer} से ` : ""}${p} हटा दें?`, hinglish: `${f.retailer ? `${f.retailer} se ` : ""}${p} hata dein?`, pa: `ਕੀ ${f.retailer ? `${f.retailer} ਤੋਂ ` : ""}${p} ਹਟਾ ਦੇਈਏ?`, "pa-en": `Ki ${f.retailer ? `${f.retailer} ton ` : ""}${p} hata deyiye?` }[l];
      break;
    case "move":
      q = { en: `Shall I move ${p}${f.retailer ? ` from ${f.retailer}` : ""} to ${f.toRetailer}?`, hi: `क्या ${p} को ${f.retailer ? `${f.retailer} से ` : ""}${f.toRetailer} में भेज दें?`, hinglish: `${p} ko ${f.retailer ? `${f.retailer} se ` : ""}${f.toRetailer} mein move kar dein?`, pa: `ਕੀ ${p} ਨੂੰ ${f.retailer ? `${f.retailer} ਤੋਂ ` : ""}${f.toRetailer} ਵਿੱਚ ਭੇਜ ਦੇਈਏ?`, "pa-en": `Ki ${p} nu ${f.retailer ? `${f.retailer} ton ` : ""}${f.toRetailer} vich move kar deyiye?` }[l];
      break;
    case "undo":
    case "restore":
      q = { en: "Shall I undo the last change?", hi: "क्या पिछला बदलाव वापस कर दें?", hinglish: "Pichla change undo kar dein?", pa: "ਕੀ ਪਿਛਲਾ ਬਦਲਾਅ ਵਾਪਸ ਕਰ ਦੇਈਏ?", "pa-en": "Ki pichhla change undo kar deyiye?" }[l];
      break;
    case "add":
      q = { en: `Shall I add ${f.quantity} ${f.unit} of ${p} to ${f.retailer}?`, hi: `क्या ${f.retailer} में ${p} के ${f.quantity} ${f.unit} जोड़ दें?`, hinglish: `${f.retailer} mein ${p} ke ${f.quantity} ${f.unit} add kar dein?`, pa: `ਕੀ ${f.retailer} ਵਿੱਚ ${p} ਦੇ ${f.quantity} ${f.unit} ਜੋੜ ਦੇਈਏ?`, "pa-en": `Ki ${f.retailer} vich ${p} de ${f.quantity} ${f.unit} add kar deyiye?` }[l];
      break;
    default: {
      const ch = l === "en" ? (f.before ? `from ${f.before} to ${f.after}` : `to ${f.after}`) : f.before ? `${f.before} ${FROM[l]} ${f.after}` : `${f.after}`;
      q = {
        en: `Shall I change the ${fw} of ${p}${where ? ` at ${where}` : ""} ${ch}?`,
        hi: `क्या ${where ? `${where} में ` : ""}${p} ${of} ${fw} ${ch} कर दें?`,
        hinglish: `${where ? `${where} mein ` : ""}${p} ${of} ${fw} ${ch} kar dein?`,
        pa: `ਕੀ ${where ? `${where} ਵਿੱਚ ` : ""}${p} ${of} ${fw} ${ch} ਕਰ ਦੇਈਏ?`,
        "pa-en": `Ki ${where ? `${where} vich ` : ""}${p} ${of} ${fw} ${ch} kar deyiye?`,
      }[l];
    }
  }
  return `${q} ${CONFIRM_FIRST[l]}`;
}

export interface AskFacts {
  missing: string;
  product?: string;
  retailer?: string;
  field?: string;
  value?: string;
  options?: string[];
  /** The number may have been misheard (a sound-alike), as opposed to two different numbers heard. */
  soundAlike?: boolean;
}

/** One question about the part of a command that is missing or unclear. */
export function askText(l: L, a: AskFacts): string {
  const fd = fieldOf(a.field);
  const fw = fd.word[l];
  const of = OF[l][fd.g];
  const f = fd.g === "f";
  const p = a.product;
  switch (a.missing) {
    case "value":
      return {
        en: `What should the ${fw}${p ? ` of ${p}` : ""} be? Just say the number.`,
        hi: `${p ? `${p} ${of} ` : ""}${fw} ${f ? "कितनी करनी" : "कितना करना"} है? बस number बोलिए।`,
        hinglish: `${p ? `${p} ${of} ` : ""}${fw} ${f ? "kitni karni" : "kitna karna"} hai? Bas number boliye.`,
        pa: `${p ? `${p} ${of} ` : ""}${fw} ${f ? "ਕਿੰਨੀ ਕਰਨੀ" : "ਕਿੰਨਾ ਕਰਨਾ"} ਹੈ? ਬੱਸ number ਬੋਲੋ।`,
        "pa-en": `${p ? `${p} ${of} ` : ""}${fw} ${f ? "kinni karni" : "kinna karna"} hai? Bas number bolo.`,
      }[l];
    case "product":
      return {
        en: `Which product${a.retailer ? ` at ${a.retailer}` : ""}? Say the product name.`,
        hi: `${a.retailer ? `${a.retailer} में ` : ""}कौन सा product? Product का नाम बोलिए।`,
        hinglish: `${a.retailer ? `${a.retailer} mein ` : ""}kaunsa product? Product ka naam boliye.`,
        pa: `${a.retailer ? `${a.retailer} ਵਿੱਚ ` : ""}ਕਿਹੜਾ product? Product ਦਾ ਨਾਂ ਬੋਲੋ।`,
        "pa-en": `${a.retailer ? `${a.retailer} vich ` : ""}kehda product? Product da naam bolo.`,
      }[l];
    case "retailer":
      return { en: "Which retailer? Say the retailer's name.", hi: "कौन सा retailer? Retailer का नाम बोलिए।", hinglish: "Kaunsa retailer? Retailer ka naam boliye.", pa: "ਕਿਹੜਾ retailer? Retailer ਦਾ ਨਾਂ ਬੋਲੋ।", "pa-en": "Kehda retailer? Retailer da naam bolo." }[l];
    case "unit":
      return { en: `${a.value ?? ""} what — boxes, packets or pieces?`.trim(), hi: `${a.value ?? ""} क्या — box, packet या piece?`.trim(), hinglish: `${a.value ?? ""} kya — box, packet ya piece?`.trim(), pa: `${a.value ?? ""} ਕੀ — box, packet ਜਾਂ piece?`.trim(), "pa-en": `${a.value ?? ""} ki — box, packet ja piece?`.trim() }[l];
    case "to_retailer":
      return { en: `Which retailer should ${p ?? "it"} go to?`, hi: `${p ?? "इसे"} किस retailer में भेजना है?`, hinglish: `${p ?? "Yeh product"} kis retailer mein bhejna hai?`, pa: `${p ?? "ਇਸਨੂੰ"} ਕਿਹੜੇ retailer ਵਿੱਚ ਭੇਜਣਾ ਹੈ?`, "pa-en": `${p ?? "Ehnu"} kehde retailer vich bhejna hai?` }[l];
    case "which_number": {
      const o = a.options ?? [];
      const or = { en: " or ", hi: " या ", hinglish: " ya ", pa: " ਜਾਂ ", "pa-en": " ja " }[l];
      if (a.soundAlike && o.length) {
        return {
          en: `I heard ${o[0]} — did you mean ${o.join(or)}? Choose the number or say it again.`,
          hi: `मैंने ${o[0]} सुना — ${o.join(or)}? सही number चुनिए या दोबारा बोलिए।`,
          hinglish: `Maine ${o[0]} suna — ${o.join(or)}? Sahi number chuniye ya dobara boliye.`,
          pa: `ਮੈਂ ${o[0]} ਸੁਣਿਆ — ${o.join(or)}? ਸਹੀ number ਚੁਣੋ ਜਾਂ ਦੁਬਾਰਾ ਬੋਲੋ।`,
          "pa-en": `Main ${o[0]} sunya — ${o.join(or)}? Sahi number chuno ja dubara bolo.`,
        }[l];
      }
      return { en: `Which number — ${o.join(or)}?`, hi: `कौन सा number — ${o.join(or)}?`, hinglish: `Kaunsa number — ${o.join(or)}?`, pa: `ਕਿਹੜਾ number — ${o.join(or)}?`, "pa-en": `Kehda number — ${o.join(or)}?` }[l];
    }
    default:
      return { en: "Please say that again.", hi: "कृपया फिर से बोलिए।", hinglish: "Phir se boliye.", pa: "ਕਿਰਪਾ ਕਰਕੇ ਦੁਬਾਰਾ ਬੋਲੋ।", "pa-en": "Dubara bolo ji." }[l];
  }
}

/** A name heard that matches more than one, or none, on this document. */
export function clarifyText(l: L, c: { query: string; slot: string; reason: string; choose: boolean }): string {
  const what = c.slot === "product" ? "product" : "retailer";
  if (c.reason === "ambiguous" && c.choose) {
    return {
      en: `More than one ${what} matches "${c.query}". Which one did you mean?`,
      hi: `"${c.query}" से एक से ज़्यादा ${what} मिलते हैं। आपका मतलब कौन सा था?`,
      hinglish: `"${c.query}" se ek se zyada ${what} milte hain. Aapka matlab kaunsa tha?`,
      pa: `"${c.query}" ਨਾਲ ਇੱਕ ਤੋਂ ਵੱਧ ${what} ਮਿਲਦੇ ਹਨ। ਤੁਹਾਡਾ ਮਤਲਬ ਕਿਹੜਾ ਸੀ?`,
      "pa-en": `"${c.query}" naal ikk ton vadh ${what} milde ne. Tuhada matlab kehda si?`,
    }[l];
  }
  return {
    en: `No ${what} called "${c.query}" is on this document. ${NOTHING_CHANGED.en} Please say it again with the exact name.`,
    hi: `"${c.query}" नाम का कोई ${what} इस document में नहीं मिला। ${NOTHING_CHANGED.hi} सही नाम के साथ दोबारा बोलिए।`,
    hinglish: `"${c.query}" naam ka koi ${what} is document mein nahi mila. ${NOTHING_CHANGED.hinglish} Sahi naam ke saath dobara boliye.`,
    pa: `"${c.query}" ਨਾਂ ਦਾ ਕੋਈ ${what} ਇਸ document ਵਿੱਚ ਨਹੀਂ ਮਿਲਿਆ। ${NOTHING_CHANGED.pa} ਸਹੀ ਨਾਂ ਨਾਲ ਦੁਬਾਰਾ ਬੋਲੋ।`,
    "pa-en": `"${c.query}" naam da koi ${what} is document vich nahi milya. ${NOTHING_CHANGED["pa-en"]} Sahi naam naal dubara bolo.`,
  }[l];
}

/** Why a command was not carried out, worded from the server's reason; nothing was changed. */
export function refusalText(l: L, reason: string): string {
  const pick = (m: Record<L, string>) => m[l];
  if (/many lines at once/i.test(reason))
    return pick({ en: `Changing many lines at once is not supported. ${NOTHING_CHANGED.en} Change one line at a time.`, hi: `एक साथ कई lines बदलना supported नहीं है। ${NOTHING_CHANGED.hi} एक-एक line के लिए बोलिए।`, hinglish: `Ek saath saari lines badalna supported nahi hai. ${NOTHING_CHANGED.hinglish} Ek-ek line ke liye boliye.`, pa: `ਇੱਕੋ ਵਾਰ ਕਈ lines ਬਦਲਣਾ supported ਨਹੀਂ ਹੈ। ${NOTHING_CHANGED.pa} ਇੱਕ-ਇੱਕ line ਲਈ ਬੋਲੋ।`, "pa-en": `Ikko vaar kai lines badalna supported nahi hai. ${NOTHING_CHANGED["pa-en"]} Ikk-ikk line layi bolo.` });
  if (/invoices|payments|credit|posting/i.test(reason))
    return pick({ en: `Invoices, payments and posting are not handled here. ${NOTHING_CHANGED.en}`, hi: `Invoice, payment और posting यहाँ नहीं होते। ${NOTHING_CHANGED.hi}`, hinglish: `Invoice, payment aur posting yahan nahi hote. ${NOTHING_CHANGED.hinglish}`, pa: `Invoice, payment ਅਤੇ posting ਇੱਥੇ ਨਹੀਂ ਹੁੰਦੇ। ${NOTHING_CHANGED.pa}`, "pa-en": `Invoice, payment te posting ithe nahi hunde. ${NOTHING_CHANGED["pa-en"]}` });
  if (/cannot be undone automatically/i.test(reason))
    return pick({ en: `The last change cannot be undone automatically. ${NOTHING_CHANGED.en}`, hi: `पिछला बदलाव अपने आप वापस नहीं हो सकता। ${NOTHING_CHANGED.hi}`, hinglish: `Pichla change apne aap undo nahi ho sakta. ${NOTHING_CHANGED.hinglish}`, pa: `ਪਿਛਲਾ ਬਦਲਾਅ ਆਪਣੇ ਆਪ ਵਾਪਸ ਨਹੀਂ ਹੋ ਸਕਦਾ। ${NOTHING_CHANGED.pa}`, "pa-en": `Pichhla change apne aap undo nahi ho sakda. ${NOTHING_CHANGED["pa-en"]}` });
  if (/nothing to undo/i.test(reason))
    return pick({ en: `There is no change to undo. ${NOTHING_CHANGED.en}`, hi: `वापस करने के लिए कोई बदलाव नहीं है। ${NOTHING_CHANGED.hi}`, hinglish: `Undo karne ke liye koi change nahi hai. ${NOTHING_CHANGED.hinglish}`, pa: `ਵਾਪਸ ਕਰਨ ਲਈ ਕੋਈ ਬਦਲਾਅ ਨਹੀਂ ਹੈ। ${NOTHING_CHANGED.pa}`, "pa-en": `Undo karan layi koi change nahi hai. ${NOTHING_CHANGED["pa-en"]}` });
  if (/No clear quantity|No quantity was heard|did not hear a number/i.test(reason))
    return pick({ en: `I didn't hear a clear number. ${NOTHING_CHANGED.en} Please say the number again.`, hi: `Number साफ़ सुनाई नहीं दिया। ${NOTHING_CHANGED.hi} Number दोबारा बोलिए।`, hinglish: `Number saaf sunai nahi diya. ${NOTHING_CHANGED.hinglish} Number dobara boliye.`, pa: `Number ਸਾਫ਼ ਸੁਣਾਈ ਨਹੀਂ ਦਿੱਤਾ। ${NOTHING_CHANGED.pa} Number ਦੁਬਾਰਾ ਬੋਲੋ।`, "pa-en": `Number saaf sunai nahi ditta. ${NOTHING_CHANGED["pa-en"]} Number dubara bolo.` });
  return pick({
    en: `Sorry, I couldn't understand that. ${NOTHING_CHANGED.en} Try e.g. "Change Colgate quantity to 30 for Raju General Store".`,
    hi: `माफ़ कीजिए, यह command समझ में नहीं आई। ${NOTHING_CHANGED.hi} ऐसे बोलिए: "Raju General Store में Colgate की quantity 30 कर दो"।`,
    hinglish: `Maaf kijiye, yeh command samajh mein nahi aayi. ${NOTHING_CHANGED.hinglish} Aise boliye: "Raju General Store mein Colgate ki quantity 30 kar do".`,
    pa: `ਮਾਫ਼ ਕਰਨਾ, ਇਹ command ਸਮਝ ਨਹੀਂ ਆਈ। ${NOTHING_CHANGED.pa} ਇੰਝ ਬੋਲੋ: "Raju General Store ਵਿੱਚ Colgate ਦੀ quantity 30 ਕਰ ਦਿਓ"।`,
    "pa-en": `Maaf karna, eh command samajh nahi aayi. ${NOTHING_CHANGED["pa-en"]} Inj bolo: "Raju General Store vich Colgate di quantity 30 kar deo".`,
  });
}

/** Read-only answers: what was found, in a sentence (the items and tables are shown as they are stored). */
export function answerText(l: L, query: string, n: number, counts = ""): string {
  const pick = (m: Record<L, string>) => m[l];
  if (query === "missing_info")
    return n === 0
      ? pick({ en: "Nothing required is missing.", hi: "कोई ज़रूरी जानकारी missing नहीं है।", hinglish: "Koi zaroori detail missing nahi hai.", pa: "ਕੋਈ ਜ਼ਰੂਰੀ ਜਾਣਕਾਰੀ missing ਨਹੀਂ ਹੈ।", "pa-en": "Koi zaroori detail missing nahi hai." })
      : pick({ en: `I found ${n} missing detail${n === 1 ? "" : "s"}. Tap one to see it in the table.`, hi: `${n} ज़रूरी जानकारी missing है। देखने के लिए उस पर tap कीजिए।`, hinglish: `${n} zaroori ${n === 1 ? "detail missing hai" : "details missing hain"}. Dekhne ke liye tap kijiye.`, pa: `${n} ਜ਼ਰੂਰੀ ਜਾਣਕਾਰੀ missing ਹੈ। ਵੇਖਣ ਲਈ ਉਸ 'ਤੇ tap ਕਰੋ।`, "pa-en": `${n} zaroori ${n === 1 ? "detail missing hai" : "details missing ne"}. Vekhan layi tap karo.` });
  if (query === "needs_review")
    return pick({ en: n === 0 ? "Nothing needs review." : `${n} item${n === 1 ? " needs" : "s need"} review.`, hi: n === 0 ? "Review के लिए कुछ बाकी नहीं है।" : `${n} चीज़ें review करनी हैं।`, hinglish: n === 0 ? "Review ke liye kuch baaki nahi hai." : `${n} cheezein review karni hain.`, pa: n === 0 ? "Review ਲਈ ਕੁਝ ਬਾਕੀ ਨਹੀਂ ਹੈ।" : `${n} ਚੀਜ਼ਾਂ review ਕਰਨੀਆਂ ਹਨ।`, "pa-en": n === 0 ? "Review layi kuch baaki nahi hai." : `${n} cheezan review karniyan ne.` });
  if (query === "quantities_by_retailer")
    return pick({ en: "Here is how much each retailer ordered:", hi: "हर retailer ने कितना माल order किया है:", hinglish: "Har retailer ne kitna maal order kiya hai:", pa: "ਹਰ retailer ਨੇ ਕਿੰਨਾ ਮਾਲ order ਕੀਤਾ ਹੈ:", "pa-en": "Har retailer ne kinna maal order kitta hai:" });
  if (query === "populate") {
    const c = counts ? `: ${counts}` : ""; // retailer names and line counts, as stored
    const placed = pick({ en: `Every product is already in its own retailer's table${c}. Nothing was added or merged.`, hi: `सारे products पहले से अपने-अपने retailer की table में हैं${c}। कुछ जोड़ा या मिलाया नहीं गया।`, hinglish: `Saare products pehle se apne-apne retailer ki table mein hain${c}. Kuch add ya merge nahi kiya.`, pa: `ਸਾਰੇ products ਪਹਿਲਾਂ ਹੀ ਆਪਣੇ-ਆਪਣੇ retailer ਦੀ table ਵਿੱਚ ਹਨ${c}। ਕੁਝ ਜੋੜਿਆ ਜਾਂ ਮਿਲਾਇਆ ਨਹੀਂ।`, "pa-en": `Saare products pehlan hi apne-apne retailer di table vich ne${c}. Kuch add ya merge nahi kitta.` });
    if (n === 0) return placed;
    return `${placed} ${pick({ en: `${n} product${n === 1 ? " isn't" : "s aren't"} linked to a retailer.`, hi: `${n} product किसी retailer से नहीं जुड़े हैं।`, hinglish: `${n} product kisi retailer se linked nahi hain.`, pa: `${n} product ਕਿਸੇ retailer ਨਾਲ ਨਹੀਂ ਜੁੜੇ।`, "pa-en": `${n} product kise retailer naal linked nahi ne.` })}`;
  }
  return pick({ en: "Here is everything on this document, retailer by retailer:", hi: "यह रही इस document की सारी जानकारी, retailer के हिसाब से:", hinglish: "Yeh rahi is document ki saari details, retailer ke hisaab se:", pa: "ਇਹ ਰਹੀ ਇਸ document ਦੀ ਸਾਰੀ ਜਾਣਕਾਰੀ, retailer ਦੇ ਹਿਸਾਬ ਨਾਲ:", "pa-en": "Eh rahi is document di saari jaankari, retailer de hisaab naal:" });
}

export const approvalText = (l: L) =>
  ({
    en: 'I don\'t approve orders myself. When the tables look right, use "Approve & populate" below them.',
    hi: 'Orders मुझसे approve नहीं होते। Tables check करके नीचे "Approve & populate" button खुद दबाइए।',
    hinglish: 'Orders mujhse approve nahi hote. Tables check karke neeche "Approve & populate" button khud dabaiye.',
    pa: 'Orders ਮੇਰੇ ਤੋਂ approve ਨਹੀਂ ਹੁੰਦੇ। Tables check ਕਰਕੇ ਹੇਠਾਂ "Approve & populate" button ਆਪ ਦਬਾਓ।',
    "pa-en": 'Orders mere ton approve nahi hunde. Tables check karke hethan "Approve & populate" button aap dabao.',
  })[l];

export const navigateText = (l: L) => ({ en: "Opening that page for you.", hi: "चलिए, वह page खोलते हैं।", hinglish: "Chaliye, woh page kholte hain.", pa: "ਚਲੋ, ਉਹ page ਖੋਲ੍ਹਦੇ ਹਾਂ।", "pa-en": "Chalo, oh page kholde haan." })[l];
export const declinedText = (l: L) => ({ en: `Okay, I left it as it was. ${NOTHING_CHANGED.en}`, hi: `ठीक है, ${NOTHING_CHANGED.hi}`, hinglish: `Theek hai, maine kuch bhi change nahi kiya.`, pa: `ਠੀਕ ਹੈ, ${NOTHING_CHANGED.pa}`, "pa-en": `Theek hai, main kuch vi change nahi kitta.` })[l];

/** A reply with its spoken form: Gnani's language code and voice for this language. */
export function reply(context: Pick<LanguageContext, "reply">, text: string, working?: string, spoken?: string): Reply {
  return { text, ...(spoken ? { spoken } : {}), ...(working ? { working } : {}), language: context.reply, speech: GNANI_REPLY_VOICE[context.reply] };
}
