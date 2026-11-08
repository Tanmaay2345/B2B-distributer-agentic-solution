import type { PreviewChange, Proposal } from "@/domain/actions";
import type { FieldSnapshot, Issue, ReviewState } from "@/domain/types";
import type { ReplyLanguage } from "@/server/voice/language";

/**
 * What the conversational assistant says (D-075), in natural Hinglish by default or plain English (D-076). Everything
 * here is worked out from the document and the server's own proposal (its resolved targets and before/after values) —
 * never from the command text and never by a language model — so the words always match what the confirmation card
 * will change. Product names, retailer names, quantities and units are always shown exactly as stored.
 *
 * Hinglish lines avoid first-person verbs that change with gender ("kar raha/rahi"): they use "taiyaar hoon",
 * "maine … kar di hai" (agrees with the thing changed) or "hum" forms, so any voice can say them.
 */

export type Lang = "hinglish" | "english";

/** The two-choice dialog's words (D-096): in English as designed, and in the language of the conversation otherwise. */
export interface QuantityWords {
  title: string;
  /** The same dialog, when the question is which line. */
  whichLine: string;
  back: string;
  speak: string;
  listening: string;
  checking: string;
  saving: string;
  notHeard: string;
  saveFailed: string;
  /** Asked once a change is saved, beside the button: the person presses it for the next command (D-100). */
  another: string;
}

/** Where the assistant is working: the retailer (and, when known, the line and field) a proposal targets. */
export interface FocusTarget {
  groupId: string | null;
  rowId?: string;
  field?: string;
  /** The retailer's heading is part of the change (a move), so the screen goes there and not to the line. */
  heading?: boolean;
}

/** Field words: English, the Hinglish possessive ("Colgate ki quantity") and the matching perfect ("kar di hai"). */
const FIELDS: Record<string, { en: string; of: string; done: string }> = {
  productName: { en: "name", of: "ka naam", done: "kar diya hai" },
  quantity: { en: "quantity", of: "ki quantity", done: "kar di hai" },
  unit: { en: "unit", of: "ki unit", done: "kar di hai" },
  rate: { en: "selling rate", of: "ka selling rate", done: "kar diya hai" },
  discountOrScheme: { en: "discount", of: "ki scheme", done: "kar di hai" },
  deliveryOrInstructions: { en: "delivery details", of: "ki delivery details", done: "kar di hain" },
  retailerName: { en: "name", of: "ka naam", done: "kar diya hai" },
};
const field = (key: string | undefined) => FIELDS[key ?? ""] ?? { en: "details", of: "ki details", done: "kar di hain" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function retailerName(review: ReviewState | null, groupId: string | null | undefined): string | null {
  if (!review || !groupId) return null;
  return review.groups.find((g) => g.id === groupId)?.retailerName.value ?? null;
}

/** The stored spelling of a spoken retailer name ("raju general store" → "Raju General Store"), or the words as heard. */
function storedRetailer(review: ReviewState | null, spoken: unknown): string | null {
  if (typeof spoken !== "string") return spoken && typeof spoken === "object" && "id" in spoken ? retailerName(review, String((spoken as { id: string }).id)) : null;
  const key = spoken.toLowerCase().replace(/\s+/g, " ").trim();
  return review?.groups.find((g) => g.retailerName.value?.toLowerCase().replace(/\s+/g, " ").trim() === key)?.retailerName.value ?? spoken;
}

function productName(review: ReviewState | null, rowId: string): string | null {
  return review?.rows.find((r) => r.id === rowId)?.productName.value ?? null;
}

export const shown = (v: FieldSnapshot | string | null): string | null => {
  if (v === null) return null;
  if (typeof v === "string") return v;
  return v.status === "present" ? v.value : null;
};

/** Each retailer with its number of lines, in document order: "Annapurna Stores (2), Raju General Store (3)". */
function perRetailer(review: ReviewState): string {
  return review.groups.map((g) => `${g.retailerName.value ?? "naam missing"} (${review.rows.filter((r) => r.groupId === g.id).length})`).join(", ");
}

/** The opening message once the document has been read: what is in it, then what the user wants next. */
export function greeting(review: ReviewState, issues: Issue[], lang: Lang = "hinglish"): string {
  const retailers = review.groups.length;
  const products = review.rows.length;
  // Counted as the server's "show missing information" answer counts them (unassigned lines are said separately).
  const missing = issues.filter((i) => i.code.endsWith("_MISSING")).length;
  const unassigned = review.rows.filter((r) => r.groupId === null).length;
  if (lang === "english") {
    const parts = [`I've read your document and found ${plural(retailers, "retailer")} and ${plural(products, "product")}.`];
    if (unassigned > 0) parts.push(`${plural(unassigned, "product")} ${unassigned === 1 ? "isn't" : "aren't"} linked to a retailer yet.`);
    if (missing > 0) parts.push(`${plural(missing, "detail")} ${missing === 1 ? "is" : "are"} missing.`);
    else if (unassigned === 0) parts.push("Nothing required is missing.");
    parts.push("What would you like me to do next?");
    return parts.join(" ");
  }
  const parts = [`Maine aapka document read kar liya hai. Ismein ${retailers} ${retailers === 1 ? "retailer" : "retailers"} aur ${products} products mile hain${retailers > 0 ? `: ${perRetailer(review)}` : ""}.`];
  if (unassigned > 0) parts.push(`${unassigned} ${unassigned === 1 ? "product kisi retailer se linked nahi hai" : "products kisi retailer se linked nahi hain"}.`);
  if (missing > 0) parts.push(`${missing} ${missing === 1 ? "zaroori detail missing hai" : "zaroori details missing hain"}.`);
  else if (unassigned === 0) parts.push("Koi zaroori detail missing nahi hai.");
  parts.push("Ab bataiye, aap kya karwana chahenge?");
  return parts.join(" ");
}

/** The retailer, line and field the first change of a proposal touches. */
export function proposalFocus(proposal: Proposal, review: ReviewState | null): FocusTarget {
  const a = proposal.action;
  const back = restoredRow(proposal);
  if (back) return { groupId: back.groupId };
  // A new line does not exist yet: point at the retailer it is added to.
  if (a.action === "add_order_line") {
    const name = storedRetailer(review, a.retailer);
    return { groupId: review?.groups.find((g) => g.retailerName.value === name)?.id ?? null };
  }
  const c = proposal.preview.changes[0];
  if (!c) return { groupId: null };
  if (c.target.kind === "group") return { groupId: c.target.id, field: c.target.field };
  const row = review?.rows.find((r) => r.id === c.target.id);
  const focus = { groupId: row?.groupId ?? null, rowId: c.target.id, field: c.target.field ?? "productName" };
  return c.moved?.fromGroupId ? { ...focus, heading: true } : focus;
}

/** Product and retailer of a change, read from the document (the line may not exist yet for an added product). */
function names(change: PreviewChange | undefined, review: ReviewState | null) {
  if (!change) return { product: null, retailer: null };
  if (change.target.kind === "group") return { product: null, retailer: retailerName(review, change.target.id) };
  const row = review?.rows.find((r) => r.id === change.target.id);
  return { product: productName(review, change.target.id), retailer: retailerName(review, row?.groupId) };
}

const possessive = (s: string) => (s.endsWith("s") ? `${s}'` : `${s}'s`);

/** The line an undo of a deletion puts back (D-077), read from the proposal's own operation. */
function restoredRow(proposal: Proposal): { name: string; groupId: string | null } | null {
  const op = proposal.ops?.[0] as { op?: string; row?: { productName: { value: string | null }; groupId: string | null } } | undefined;
  return op?.op === "restore_row" && op.row ? { name: op.row.productName.value ?? "product", groupId: op.row.groupId } : null;
}

/** What one proposal does, in words — shared by the "working on" line and the confirmation question. */
function describe(proposal: Proposal, review: ReviewState | null) {
  const a = proposal.action;
  const change = proposal.preview.changes[0];
  const { product, retailer } = names(change, review);
  const f = field(change?.target.field);
  const before = change ? shown(change.before) : null;
  const after = change ? shown(change.after) : null;
  return { a, change, product, retailer, f, before, after };
}

/** "Main Raju General Store mein Colgate 100g ki quantity 24 se 30 karne ke liye taiyaar hoon." — while the card is shown. */
export function workingOn(proposal: Proposal, review: ReviewState | null, lang: Lang = "hinglish"): string {
  const { a, change, product, retailer, f, before, after } = describe(proposal, review);
  const back = restoredRow(proposal);
  if (back) {
    const where = retailerName(review, back.groupId);
    return lang === "english"
      ? `I'm putting back the deleted line ${back.name}${where ? ` for ${where}` : ""}.`
      : `Main ${where ? `${where} mein ` : ""}${back.name} ki hataayi gayi line wapas laane ke liye taiyaar hoon.`;
  }
  if (lang === "english") {
    const forRetailer = retailer ? ` for ${retailer}` : "";
    switch (a.action) {
      case "update_order_line":
        return product ? `I'm updating ${possessive(product)} ${f.en}${forRetailer}.` : `I'm updating a product's ${f.en}${forRetailer}.`;
      case "add_order_line":
        return `I'm adding ${a.product_name} to ${storedRetailer(review, a.retailer) ?? "the retailer"}.`;
      case "remove_order_line":
        return `I'm removing ${product ?? "a product"}${retailer ? ` from ${retailer}` : ""}.`;
      case "move_order_line":
        return `I'm moving ${product ?? "a product"}${retailer ? ` from ${retailer}` : ""}${after ? ` to ${after}` : ""}.`;
      case "update_retailer":
        return change?.target.field === "retailerName" ? `I'm renaming ${retailer ?? "the retailer"}.` : `I'm updating the ${f.en}${forRetailer}.`;
      case "revert_change":
        return product ? `I'm undoing the last change to ${possessive(product)} ${f.en}${forRetailer}.` : "I'm undoing that change.";
      default:
        return `I'm preparing this change: ${proposal.preview.summary}.`;
    }
  }
  const at = retailer ? `${retailer} mein ` : "";
  switch (a.action) {
    case "update_order_line": {
      const what = `${at}${product ?? "is product"} ${f.of}`;
      if (after === null) return `Main ${what} khaali karne ke liye taiyaar hoon.`;
      return before === null ? `Main ${what} ${after} set karne ke liye taiyaar hoon.` : `Main ${what} ${before} se ${after} karne ke liye taiyaar hoon.`;
    }
    case "add_order_line":
      return `Main ${storedRetailer(review, a.retailer) ?? "is retailer"} mein ${a.product_name} ke ${a.quantity} ${a.unit} add karne ke liye taiyaar hoon.`;
    case "remove_order_line":
      return `Main ${retailer ? `${retailer} se ` : ""}${product ?? "yeh product"} remove karne ke liye taiyaar hoon.`;
    case "move_order_line":
      return `Main ${product ?? "yeh product"} ko ${retailer ? `${retailer} se ` : ""}${after ?? "doosre retailer"} mein move karne ke liye taiyaar hoon.`;
    case "update_retailer":
      return change?.target.field === "retailerName"
        ? `Main ${retailer ?? "is retailer"} ka naam ${after ?? ""} karne ke liye taiyaar hoon.`
        : `Main ${retailer ?? "is retailer"} ${f.of} "${after ?? ""}" set karne ke liye taiyaar hoon.`;
    case "revert_change":
      return product ? `Main ${at}${product} ${f.of} ka pichla change undo karne ke liye taiyaar hoon.` : "Main pichla change undo karne ke liye taiyaar hoon.";
    default:
      return `Main yeh change karne ke liye taiyaar hoon: ${proposal.preview.summary}.`;
  }
}

/** Said after the "working on" line: nothing happens until the user confirms. */
export const CONFIRM_FIRST: Record<Lang, string> = {
  hinglish: "Pehle check kar lijiye — aap confirm karenge tabhi change hoga.",
  english: "Please check it — nothing changes until you confirm.",
};

/**
 * "Maine Colgate 100g ki quantity 24 se 30 kar di hai. Change save ho gaya hai." — once the server has saved it.
 * `review` is the document as it was when the change was proposed, so a removed or moved line can still be named.
 */
export function doneText(proposal: Proposal, review: ReviewState | null = null, lang: Lang = "hinglish"): string {
  const { a, product, retailer, f, before, after } = describe(proposal, review);
  const back = restoredRow(proposal);
  if (back) {
    const where = retailerName(review, back.groupId);
    return lang === "english"
      ? `I've put back ${back.name}${where ? ` for ${where}` : ""}. It's saved.`
      : `Maine ${back.name} ki line ${where ? `${where} mein ` : ""}wapas laa di hai. Change save ho gaya hai.`;
  }
  if (lang === "english") {
    switch (a.action) {
      case "update_order_line":
      case "update_retailer":
        if (after === null) return `I've cleared the ${f.en}. It's saved.`;
        return before === null ? `I've set the ${f.en} to ${after}. It's saved.` : `I've updated the ${f.en} from ${before} to ${after}. It's saved.`;
      case "add_order_line":
        return `I've added ${a.product_name}. It's saved.`;
      case "remove_order_line":
        return `I've removed ${product ?? "that product"}. It's saved.`;
      case "move_order_line":
        return after ? `I've moved ${product ?? "that product"} to ${after}. It's saved.` : `I've moved ${product ?? "that product"}. It's saved.`;
      case "revert_change":
        return before !== null && after !== null ? `I've undone it: the ${f.en} is back to ${after}.` : "I've undone that change.";
      default:
        return `Done: ${proposal.preview.summary}.`;
    }
  }
  const saved = "Change save ho gaya hai.";
  const subject = `${product ?? (retailer && a.action === "update_retailer" ? retailer : "Is product")} ${f.of}`;
  switch (a.action) {
    case "update_order_line":
    case "update_retailer":
      if (after === null) return `Maine ${subject} khaali ${f.done}. ${saved}`;
      return before === null ? `Maine ${subject} ${after} ${f.done}. ${saved}` : `Maine ${subject} ${before} se ${after} ${f.done}. ${saved}`;
    case "add_order_line":
      return `Maine ${storedRetailer(review, a.retailer) ?? "retailer"} mein ${a.product_name} ke ${a.quantity} ${a.unit} add kar diye hain. ${saved}`;
    case "remove_order_line":
      return `Maine ${product ?? "woh product"} ko ${retailer ?? "table"} se remove kar diya hai. ${saved}`;
    case "move_order_line":
      return `Maine ${product ?? "woh product"} ko ${after ?? "doosre retailer"} mein move kar diya hai. ${saved}`;
    case "revert_change":
      return after !== null ? `Maine pichla change undo kar diya hai — ${subject} ab phir se ${after} hai.` : "Maine pichla change undo kar diya hai.";
    default:
      return `Ho gaya: ${proposal.preview.summary}. ${saved}`;
  }
}

/** One listed item of an answer (missing detail, unlinked line), worded from its target when it has one. */
export function itemText(item: { message: string; rowId?: string; groupId?: string; field?: string }, review: ReviewState | null, lang: Lang): string {
  if (lang === "english") return item.message;
  const product = item.rowId ? productName(review, item.rowId) : null;
  const retailer = item.groupId ? retailerName(review, item.groupId) : null;
  if (/not linked to a retailer|not linked to any retailer/i.test(item.message)) {
    return product ? `${product} kisi retailer se linked nahi hai.` : "Kuch products kisi retailer se linked nahi hain — har ek ke liye retailer chuniye.";
  }
  if (/missing/i.test(item.message) && item.field) {
    const owner = product ?? retailer;
    return owner ? `${owner} ${field(item.field).of} missing hai.` : item.message;
  }
  return item.message;
}

/** The question on the confirmation card, in the conversation's language (the card's table keeps the exact values). */
export function confirmQuestion(proposal: Proposal, review: ReviewState | null, lang: Lang = "hinglish"): string {
  if (lang === "english") return proposal.preview.question;
  const back = restoredRow(proposal);
  if (back) {
    const where = retailerName(review, back.groupId);
    return `${where ? `${where} mein ` : ""}${back.name} ki hataayi gayi line wapas laa dein (undo)?`;
  }
  const { a, product, retailer, f, before, after } = describe(proposal, review);
  const at = retailer ? `${retailer} mein ` : "";
  switch (a.action) {
    case "update_order_line":
      return before === null ? `${at}${product ?? "is product"} ${f.of} ${after ?? "khaali"} kar dein?` : `${at}${product ?? "is product"} ${f.of} ${before} se ${after ?? "khaali"} kar dein?`;
    case "add_order_line":
      return `${storedRetailer(review, a.retailer) ?? "Is retailer"} mein ${a.product_name} ke ${a.quantity} ${a.unit} add kar dein?`;
    case "remove_order_line":
      return `${retailer ? `${retailer} se ` : ""}${product ?? "yeh product"} remove kar dein?`;
    case "move_order_line":
      return `${product ?? "Yeh product"} ko ${retailer ? `${retailer} se ` : ""}${after ?? "doosre retailer"} mein move kar dein?`;
    case "update_retailer":
      return `${retailer ?? "Is retailer"} ${f.of} "${after ?? ""}" kar dein?`;
    case "revert_change":
      return `${at}${product ?? ""} ${f.of} wapas ${after ?? "pehle jaisi"} kar dein (undo)?`.replace(/^\s+/, "");
    default:
      return proposal.preview.question;
  }
}

/** The card's buttons in Hinglish; the server's own label is kept for English. */
export function confirmLabel(proposal: Proposal, lang: Lang): string {
  if (lang === "english") return proposal.preview.confirmLabel;
  switch (proposal.action.action) {
    case "remove_order_line":
      return "Haan, remove kijiye";
    case "move_order_line":
      return "Haan, move kijiye";
    case "add_order_line":
      return "Haan, add kijiye";
    case "revert_change":
      return "Haan, undo kijiye";
    default:
      return "Haan, change kijiye";
  }
}

/** Everything else the assistant says, per language. */
export const SAY = {
  hinglish: {
    declined: "Theek hai, maine kuch bhi change nahi kiya.",
    checkingMissing: "Chaliye, dekhte hain ki koi product information missing to nahi hai.",
    nothingMissing: "Sab theek hai — koi zaroori detail missing nahi hai.",
    foundMissing: (n: number) =>
      n === 1
        ? "Mujhe 1 missing detail mili hai. Chaliye ise theek karte hain — us par tap kijiye, woh table mein dikh jayegi; phir mic dabakar value boliye."
        : `Mujhe ${n} missing details mili hain. Chaliye inhe theek karte hain — kisi par tap kijiye, woh table mein dikh jayegi; phir mic dabakar value boliye.`,
    placed: (counts: string, loose: number) =>
      `Saare products pehle se apne-apne retailer ki alag table mein hain${counts ? `: ${counts}` : ""}. Maine kuch add ya merge nahi kiya — alag retailers ke products kabhi mix nahi hote.` +
      (loose ? ` ${loose} ${loose === 1 ? "product kisi retailer se linked nahi hai" : "products kisi retailer se linked nahi hain"}; bataiye kis retailer mein daalna hai, jaise "Kurkure ko Laxmi Provision mein move kar do".` : ""),
    summary: "Yeh rahi is document ki saari details, retailer ke hisaab se:",
    byRetailer: "Har retailer ne kitna maal order kiya hai:",
    needsReview: (n: number) => (n === 0 ? "Review ke liye kuch bhi baaki nahi hai." : `${n} ${n === 1 ? "cheez review karni hai" : "cheezein review karni hain"}:`),
    ambiguous: (query: string, what: string) => `"${query}" se ek se zyada ${what} milte hain. Aapka matlab kaunsa tha?`,
    notFound: (query: string, what: string) => `"${query}" naam ka koi ${what} is document mein nahi mila. Kuch bhi change nahi hua — sahi naam ke saath dobara boliye.`,
    bulk: 'Ek saath saari lines badalna supported nahi hai, isliye kuch bhi change nahi hua. Ek-ek line ke liye boliye, jaise "Raju General Store mein Colgate ki quantity 30 kar do".',
    noNumber: "Quantity saaf sunai nahi di, isliye kuch bhi change nahi hua. Number dobara boliye.",
    cannotUndo: 'Pichla change apne aap undo nahi ho sakta, kyunki usmein ek line hata di gayi thi. Kuch bhi change nahi hua. Line wapas chahiye to boliye, jaise "Raju General Store mein Dettol Soap 75g ke 1 box add kar do".',
    nothingToUndo: "Undo karne ke liye koi change nahi hai. Kuch bhi change nahi hua.",
    notUnderstood: 'Maaf kijiye, yeh command samajh mein nahi aayi, isliye kuch bhi change nahi hua. Aise boliye: "Raju General Store mein Colgate ki quantity 30 kar do".',
    approval: 'Orders mujhse approve nahi hote. Tables check karke neeche "Approve & populate" button khud dabaiye.',
    navigate: "Chaliye, woh page kholte hain.",
    notRead: (name: string) => `"${name}" abhi read nahi hua hai.`,
    error: (e: string) => `Kuch gadbad ho gayi: ${e}`,
    expired: "Yeh change expire ho gaya ya document badal gaya, isliye apply nahi hua. Kuch bhi change nahi hua.",
    discarded: "Recording hata di. Kuch bhi bheja nahi gaya.",
    micFailed: (e: string) => `Microphone shuru nahi ho paaya: ${e}`,
    droppedQuestion: "Theek hai, woh command chhod di. Kuch bhi change nahi hua.",
    chooseHint: "Abhi kuch bhi change nahi hua. Ek option chuniye — phir change aapke confirm ke liye dikhega.",
    heardNothing: "Kuch sunai nahi diya. Mic dabakar phir se boliye.",
    youSaid: "Aapne kaha",
    noneOfThese: "Inmein se koi nahi",
    hint: "Saaf command turant save hoti hai aur Undo se wapas ho sakti hai. Line hatana ya move karna, aur shaq wala number, pehle aapse poocha jaata hai. Orders kabhi apne aap approve nahi hote.",
    tapToSpeak: "Mic dabaiye aur boliye",
    speak: "Boliye",
    stop: "Rokiye aur bhejiye",
    discard: "Hataiye",
    retry: "Phir se koshish kijiye",
    stopSpeaking: "Bolna band kijiye",
    mute: "Awaaz band kijiye",
    unmute: "Awaaz chalu kijiye",
    confirmFirst: "Pehle yeh change confirm ya cancel kijiye — phir agli command boliye.",
    sayLike: "Aise boliye:",
    voiceOff: "Is installation par awaaz se command band hai. Retailers page par tables khud edit kijiye.",
    mic: {"title": "Microphone permission chahiye", "blocked": {"text": "Aapke browser mein microphone access blocked hai. Chrome settings mein is website ke liye microphone Allow kijiye, phir dobara try kijiye.", "steps": ["Chrome ke address bar ke paas site settings icon dabaiye.", "Site settings kholiye.", "Microphone dhoondhiye.", "Allow chuniye.", "Is page par wapas aakar \"Phir se koshish kijiye\" dabaiye."], "note": "Safari: Safari > Settings for This Website > Microphone > Allow."}, "dismissed": {"text": "Microphone permission ka sawaal bina jawab ke band ho gaya. \"Phir se koshish kijiye\" dabaiye aur browser ke popup mein Allow chuniye.", "steps": ["\"Phir se koshish kijiye\" dabaiye.", "Browser ke popup mein Allow chuniye.", "Popup na aaye to address bar ke paas site settings icon dabaiye, \"Reset permission\" chuniye, phir dobara try kijiye."]}, "system": {"text": "Aapke computer ne browser ke liye microphone band kiya hua hai, isliye website use nahi kar sakti.", "steps": ["Mac: System Settings > Privacy & Security > Microphone mein Google Chrome ko on kijiye.", "Windows: Settings > Privacy & security > Microphone mein microphone access aur Chrome ko on kijiye.", "Chrome dobara kholna pade to kholiye, phir \"Phir se koshish kijiye\" dabaiye."]}},
    quantity: { another: "Aur kuch change karna hai?", title: "Kaunsi quantity?", whichLine: "Kaunsa product?", back: "Wapas jaiye", speak: "Bolkar bataiye", listening: "Sun rahe hain… number boliye", checking: "Dekh rahe hain…", saving: "Save ho raha hai…", notHeard: "Samajh nahi aaya. Phir se boliye ya ek number chuniye.", saveFailed: "Change save nahi ho paya. Ek baar phir try karenge?" },
    steps: { heard: "Suna", understood: "Samjha", found: "Table mein mila", confirm: "Aapke confirm ka intezaar", saved: "Save ho gaya" },
    undo: "Undo kijiye",
    orSay: "Ya mic dabakar boliye",
    speakNow: "Boliye — poori baat aaram se boliye.",
    listenSpeaking: "Sun rahe hain…",
    checkingWords: "Sun liya — samajh rahe hain…",
    goOn: "Haan, aage boliye — hum sun rahe hain.",
    listenPaused: "Hum abhi bhi sun rahe hain…",
    takeYourTime: "Aaram se boliye — ruk kar sochna theek hai. Poora ho jaaye to 'Rokiye aur bhejiye' dabaiye.",
    sendingIn: (n: number) => `Aap ruk gaye hain — ${n} second mein bhej denge. Aur bolna ho to bas boliye.`,
    heardNothingSilent: "Kuch sunai nahi diya, isliye kuch bhi bheja nahi gaya. Mic dabakar phir se boliye.",
    micInterrupted: "Microphone beech mein band ho gaya, isliye recording bheji nahi gayi. Phir se koshish kijiye.",
  },
  english: {
    declined: "Okay, I left it as it was. Nothing was changed.",
    checkingMissing: "I'm checking whether any product information is missing.",
    nothingMissing: "Nothing required is missing.",
    foundMissing: (n: number) => `I found ${n} missing detail${n === 1 ? "" : "s"}. Let's resolve ${n === 1 ? "it" : "them"} — tap one to see it in the table, then tap the microphone and tell me the value.`,
    placed: (counts: string, loose: number) =>
      `Every product is already in its own retailer's table${counts ? `: ${counts}` : ""}. I didn't add or merge anything — products of different retailers are never combined.` +
      (loose ? ` ${loose} product${loose === 1 ? " isn't" : "s aren't"} linked to a retailer; tell me which retailer, e.g. "move Kurkure to Laxmi Provision".` : ""),
    summary: "Here is everything on this document, retailer by retailer:",
    byRetailer: "Quantity ordered by each retailer:",
    needsReview: (n: number) => (n === 0 ? "Nothing needs review." : `${n} item${n === 1 ? " needs" : "s need"} review:`),
    ambiguous: (query: string, what: string) => `More than one ${what} matches "${query}". Which one did you mean?`,
    notFound: (query: string, what: string) => `No ${what} called "${query}" is on this document. Nothing was changed — please say it again with the exact name.`,
    bulk: 'Changing many lines at once is not supported, so nothing was changed. Change one line at a time, e.g. "change Colgate quantity to 30 for Raju General Store".',
    noNumber: "No clear quantity was heard, so nothing was changed. Please say the number again.",
    notUnderstood: 'Sorry, I could not understand that, so nothing was changed. Try e.g. "change Colgate quantity to 30 for Raju General Store".',
    approval: 'I don\'t approve orders myself. When the tables look right, use "Approve & populate" below the tables.',
    navigate: "Opening that page for you.",
    notRead: (name: string) => `"${name}" hasn't been read yet.`,
    error: (e: string) => `Something went wrong: ${e}`,
    expired: "That change expired or the document changed before you decided, so I didn't apply it. Nothing was changed.",
    discarded: "I discarded that recording. Nothing was sent.",
    micFailed: (e: string) => e,
    droppedQuestion: "Okay, I've dropped that. Nothing was changed.",
    chooseHint: "Nothing has changed. Choosing one prepares the change for your confirmation.",
    heardNothing: "Nothing was heard. Tap the microphone and say it again.",
    youSaid: "You said",
    noneOfThese: "None of these",
    hint: "A clear command is saved at once and can be undone. Removing or moving a line, or a number that may be misheard, is asked first. I never approve orders.",
    tapToSpeak: "Tap the microphone and speak",
    speak: "Speak",
    stop: "Stop and send",
    discard: "Discard",
    retry: "Try again",
    stopSpeaking: "Stop speaking",
    mute: "Mute replies",
    unmute: "Speak replies",
    confirmFirst: "Confirm or cancel this change first, then say the next command.",
    sayLike: "Try saying:",
    voiceOff: "Voice commands are turned off on this installation. Edit the tables yourself on the Retailers page.",
    mic: {"title": "Microphone permission required", "blocked": {"text": "Microphone access is blocked. Allow microphone access in your browser settings and try again.", "steps": ["Click the site settings icon beside Chrome's address bar.", "Open Site settings.", "Find Microphone.", "Select Allow.", "Return to this page and click Try again."], "note": "Safari: Safari > Settings for This Website > Microphone > Allow."}, "dismissed": {"text": "The microphone request was closed without an answer. Click Try again and choose Allow in the browser's popup.", "steps": ["Click Try again.", "Choose Allow in the browser's popup.", "If no popup appears, click the site settings icon beside the address bar, choose Reset permission, then try again."]}, "system": {"text": "Your computer has turned off the microphone for the browser, so this website cannot use it.", "steps": ["Mac: System Settings > Privacy & Security > Microphone, turn on Google Chrome.", "Windows: Settings > Privacy & security > Microphone, turn on microphone access and Chrome.", "Reopen Chrome if it asks, then click Try again."]}},
    quantity: { another: "Anything else to change?", title: "Which quantity did you mean?", whichLine: "Which one did you mean?", back: "Go back", speak: "Say it instead", listening: "Listening… say the number", checking: "Checking…", saving: "Saving…", notHeard: "I didn't catch that. Say it again or tap a number.", saveFailed: "That change wasn't saved. Shall we try again?" },
    steps: { heard: "Heard", understood: "Understood", found: "Found in the table", confirm: "Waiting for your confirmation", saved: "Saved" },
    undo: "Undo",
    orSay: "Or tap the microphone and say it",
    speakNow: "Speak — take your time.",
    listenSpeaking: "Listening…",
    checkingWords: "Got it — working it out…",
    goOn: "Go on — I'm listening.",
    listenPaused: "I'm still listening…",
    takeYourTime: "Take your time — pausing is fine. When you've finished, tap Stop and send.",
    sendingIn: (n: number) => `You've paused — sending in ${n} s. Keep talking if you're not done.`,
    heardNothingSilent: "I didn't hear anything, so nothing was sent. Tap the microphone and speak again.",
    micInterrupted: "The microphone stopped in the middle, so the recording was not sent. Try again.",
  },
} as const;

/** Refusals worded in the conversation's language; the server's exact reason is kept as a detail when it adds something. */
export function refusal(reason: string, lang: Lang): { text: string; detail: string | null } {
  if (lang === "english") return { text: /Nothing was changed/.test(reason) ? reason : `${reason} Nothing was changed.`, detail: null };
  if (/many lines at once/i.test(reason)) return { text: SAY.hinglish.bulk, detail: null };
  if (/No clear quantity|No quantity was heard/i.test(reason)) return { text: SAY.hinglish.noNumber, detail: null };
  // Understood, but the last change deleted data, which is never restored automatically (it is re-added on purpose).
  if (/cannot be undone automatically/i.test(reason)) return { text: SAY.hinglish.cannotUndo, detail: reason };
  if (/nothing to undo/i.test(reason)) return { text: SAY.hinglish.nothingToUndo, detail: null };
  return { text: SAY.hinglish.notUnderstood, detail: reason };
}

/** The note above the retailer table the assistant is working on. */
export const WORKING_ON: Record<Lang, (retailer: string) => string> = {
  hinglish: (retailer) => `Is waqt ${retailer} ki table mein change taiyaar ho raha hai`,
  english: (retailer) => `The assistant is working on ${retailer}`,
};

/**
 * Said while a clear command is applied at once (D-079): "Theek hai — Raju General Store mein Colgate 100g ki quantity
 * 24 se 32 kar rahe hain…". From the same words as the confirmation line, as a progressive.
 */
export function startingText(proposal: Proposal, review: ReviewState | null, lang: Lang = "hinglish"): string {
  const w = workingOn(proposal, review, lang);
  if (lang === "english") return `Okay — ${w.replace(/^I'm /, "I'm ")}`;
  return `Theek hai — ${w.replace(/^Main /, "").replace(/ karne ke liye taiyaar hoon\.$/, " kar rahe hain…").replace(/ laane ke liye taiyaar hoon\.$/, " laa rahe hain…")}`;
}

/** Said when a change was applied at once (D-079): "Ho gaya! Maine … kar di hai. Change save ho gaya hai." */
export function appliedText(proposal: Proposal, review: ReviewState | null, lang: Lang = "hinglish"): string {
  return `${lang === "english" ? "Done!" : "Ho gaya!"} ${doneText(proposal, review, lang)}`;
}

/** The conversation's subject as the server returned it (names as stored). */
export interface CarryNames {
  retailer?: string;
  product?: string;
  field?: string;
  value?: string;
}

/**
 * One specific question about the missing or unclear part of a change (D-079), in Hinglish; English uses the server's
 * own question. `options` are the numbers offered when the number itself is in doubt.
 */
export function askText(missing: string, message: string, carry: CarryNames, options: string[] | undefined, lang: Lang = "hinglish"): string {
  if (lang === "english") return message;
  const what = carry.field === "selling_rate" ? "rate" : "quantity";
  switch (missing) {
    case "value":
      return `${carry.product ?? "Is product"} ki ${what} kitni karni hai? Bas number boliye.`;
    case "product":
      return `${carry.retailer ? `${carry.retailer} mein ` : ""}kaunsa product? Product ka naam boliye.`;
    case "retailer": {
      const elsewhere = message.match(/^(.+) is not on (.+)'s table(?: \(it is on (.+)\))?/);
      if (elsewhere) return `${elsewhere[1]} ${elsewhere[2]} ki table mein nahi hai${elsewhere[3] ? ` — ${elsewhere[3]} mein hai` : ""}. Kaunsa retailer? Naam boliye.`;
      return "Kaunsa retailer? Retailer ka naam boliye.";
    }
    case "unit":
      return `${carry.value ?? ""} kya — box, packet ya piece? Boliye.`.trim();
    case "to_retailer":
      return `${carry.product ?? "Yeh product"} kis retailer mein bhejna hai? Naam boliye.`;
    case "which_number":
      return /^Did you mean/.test(message) && options?.length
        ? `Maine ${options[0]} suna — ${options.join(" ya ")}? Sahi number chuniye ya dobara boliye.`
        : `Kaunsa number — ${(options ?? []).join(" ya ")}? Sahi number chuniye ya dobara boliye.`;
    default:
      return message;
  }
}

/** The voice screen's states (D-078). */
export type VoiceState = "ready" | "listening" | "transcribing" | "thinking" | "confirming" | "choosing" | "asking" | "applying" | "done" | "info" | "notice" | "error";

/** The state title on the voice screen, per language. */
export const PHASE_WORDS: Record<Lang, Record<VoiceState | "speaking", string>> = {
  hinglish: {
    ready: "Taiyaar — mic dabaiye aur boliye",
    listening: "Boliye, hum sun rahe hain…",
    transcribing: "Aapki baat sun li — likh rahe hain…",
    thinking: "Samajh rahe hain…",
    confirming: "Aapke confirm ka intezaar hai",
    choosing: "Kaunsa? Ek chuniye",
    asking: "Ek baat bataiye",
    applying: "Change save kar rahe hain…",
    done: "Ho gaya!",
    info: "Yeh rahi jaankari",
    notice: "Kuch bhi change nahi hua",
    error: "Kuch gadbad ho gayi",
    speaking: "Jawab bol rahe hain…",
  },
  english: {
    ready: "Ready — tap the microphone and speak",
    listening: "Listening…",
    transcribing: "Got it — writing down what you said…",
    thinking: "Working out what you asked…",
    confirming: "Waiting for your confirmation",
    choosing: "Which one? Choose one",
    asking: "One question",
    applying: "Saving the change…",
    done: "Done!",
    info: "Here is what I found",
    notice: "Nothing was changed",
    error: "Something went wrong",
    speaking: "Speaking…",
  },
};

/** Example commands shown (not sent) on the ready screen: phrasings the interpreter understands. */
export const EXAMPLES: Record<Lang, readonly string[]> = {
  hinglish: ["Raju General Store mein Colgate ki quantity 30 kar do", "Annapurna Stores mein Maggi ke 5 packet add kar do", "Good Day ko New Bharat Kirana mein move kar do", "Pichla change undo kar do", "Kya missing hai?"],
  english: ["Change Colgate quantity to 30 for Raju General Store", "Remove Dettol from Raju General Store", "Undo the last change", "Show missing information"],
};

/** Retailer › product › field of a proposal, for the "working on" breadcrumb; only the parts that are known. */
export function focusLabel(proposal: Proposal, review: ReviewState | null, lang: Lang = "hinglish"): string[] {
  const back = restoredRow(proposal);
  if (back) return [retailerName(review, back.groupId), back.name].filter((x): x is string => Boolean(x));
  const { a, change, product, retailer, f } = describe(proposal, review);
  if (a.action === "add_order_line") return [storedRetailer(review, a.retailer), a.product_name].filter((x): x is string => typeof x === "string" && x.length > 0);
  const fieldWord = change?.target.field && a.action !== "move_order_line" && a.action !== "remove_order_line" ? (lang === "english" ? f.en : f.of.replace(/^(ki|ka) /, "")) : null;
  return [retailer, product, fieldWord].filter((x): x is string => Boolean(x));
}

/** The assistant's reply languages (D-082). The screen's own wording exists in the languages below; the rest stays Hinglish. */
/** Which of the two full sets of screen words a reply language uses. */
export const screenLang = (l: ReplyLanguage): Lang => (l === "en" ? "english" : "hinglish");
export const HTML_LANG: Record<ReplyLanguage, string> = { en: "en", hi: "hi", hinglish: "hi-Latn", pa: "pa", "pa-en": "pa-Latn" };
export const BROWSER_VOICE_LANG: Record<ReplyLanguage, string> = { en: "en-IN", hi: "hi-IN", hinglish: "hi-IN", pa: "pa-IN", "pa-en": "pa-IN" };

type Wide<T> = T extends string ? string : T extends (...args: never[]) => unknown ? T : { [K in keyof T]: Wide<T[K]> };
export type Say = { [K in keyof typeof SAY.hinglish & keyof typeof SAY.english]: Wide<(typeof SAY.hinglish)[K]> };
type Extra = "hi" | "pa" | "pa-en";

/** What is said on the phone itself (recording and connection problems), which the server never words (D-082). */
const SAY_MORE: Record<Extra, Partial<Say>> = {
  hi: {
    declined: "ठीक है, कुछ भी नहीं बदला।",
    expired: "यह बदलाव expire हो गया या document बदल गया, इसलिए लागू नहीं किया। कुछ भी नहीं बदला।",
    discarded: "Recording हटा दी। कुछ भी भेजा नहीं गया।",
    droppedQuestion: "ठीक है, छोड़ दिया। कुछ भी नहीं बदला।",
    heardNothing: "कुछ सुनाई नहीं दिया। Mic दबाकर फिर से बोलिए।",
    heardNothingSilent: "कुछ सुनाई नहीं दिया, इसलिए कुछ भी भेजा नहीं गया। Mic दबाकर फिर से बोलिए।",
    micInterrupted: "Microphone बीच में बंद हो गया, इसलिए recording नहीं भेजी गई। दोबारा कोशिश कीजिए।",
    mic: {"title": "Microphone की permission चाहिए", "blocked": {"text": "आपके browser में microphone access blocked है। Chrome settings में इस website के लिए microphone Allow कीजिए, फिर दोबारा try कीजिए।", "steps": ["Chrome के address bar के पास site settings icon दबाइए।", "Site settings खोलिए।", "Microphone ढूँढिए।", "Allow चुनिए।", "इस page पर वापस आकर “दोबारा कोशिश करें” दबाइए।"], "note": "Safari: Safari > Settings for This Website > Microphone > Allow."}, "dismissed": {"text": "Microphone permission का सवाल बिना जवाब के बंद हो गया। “दोबारा कोशिश करें” दबाइए और browser के popup में Allow चुनिए।", "steps": ["“दोबारा कोशिश करें” दबाइए।", "Browser के popup में Allow चुनिए।", "Popup न आए तो address bar के पास site settings icon दबाइए, “Reset permission” चुनिए, फिर दोबारा try कीजिए।"]}, "system": {"text": "आपके computer ने browser के लिए microphone बंद किया हुआ है, इसलिए website इसे इस्तेमाल नहीं कर सकती।", "steps": ["Mac: System Settings > Privacy & Security > Microphone में Google Chrome को on कीजिए।", "Windows: Settings > Privacy & security > Microphone में microphone access और Chrome को on कीजिए।", "Chrome दोबारा खोलना पड़े तो खोलिए, फिर “दोबारा कोशिश करें” दबाइए।"]}},
    quantity: { another: "और कुछ change करना है?", title: "कौन सी quantity?", whichLine: "कौन सा product?", back: "वापस जाइए", speak: "बोलकर बताइए", listening: "सुन रहे हैं… number बोलिए", checking: "देख रहे हैं…", saving: "Save हो रहा है…", notHeard: "समझ नहीं आया। फिर से बोलिए या एक number चुनिए।", saveFailed: "Change save नहीं हो पाया। एक बार फिर try करेंगे?" },
    micFailed: (e) => `Microphone शुरू नहीं हो पाया: ${e}`,
    error: () => "कुछ गड़बड़ हो गई।",
    notRead: (name) => `"${name}" अभी read नहीं हुआ है।`,
    tapToSpeak: "Mic दबाइए और बोलिए",
    stop: "रोकें और भेजें",
    discard: "हटाएँ",
    retry: "दोबारा कोशिश करें",
    stopSpeaking: "बोलना बंद करें",
    speakNow: "बोलिए — आराम से।",
    listenPaused: "हम अभी भी सुन रहे हैं…",
    listenSpeaking: "सुन रहे हैं…",
    goOn: "हाँ, आगे बोलिए।",
    youSaid: "आपने कहा",
    undo: "वापस करें",
    noneOfThese: "इनमें से कोई नहीं",
  },
  pa: {
    declined: "ਠੀਕ ਹੈ, ਕੁਝ ਵੀ ਨਹੀਂ ਬਦਲਿਆ।",
    expired: "ਇਹ ਬਦਲਾਅ expire ਹੋ ਗਿਆ ਜਾਂ document ਬਦਲ ਗਿਆ, ਇਸ ਲਈ ਲਾਗੂ ਨਹੀਂ ਕੀਤਾ। ਕੁਝ ਵੀ ਨਹੀਂ ਬਦਲਿਆ।",
    discarded: "Recording ਹਟਾ ਦਿੱਤੀ। ਕੁਝ ਵੀ ਭੇਜਿਆ ਨਹੀਂ ਗਿਆ।",
    droppedQuestion: "ਠੀਕ ਹੈ, ਛੱਡ ਦਿੱਤਾ। ਕੁਝ ਵੀ ਨਹੀਂ ਬਦਲਿਆ।",
    heardNothing: "ਕੁਝ ਸੁਣਾਈ ਨਹੀਂ ਦਿੱਤਾ। Mic ਦਬਾ ਕੇ ਦੁਬਾਰਾ ਬੋਲੋ।",
    heardNothingSilent: "ਕੁਝ ਸੁਣਾਈ ਨਹੀਂ ਦਿੱਤਾ, ਇਸ ਲਈ ਕੁਝ ਵੀ ਭੇਜਿਆ ਨਹੀਂ ਗਿਆ। Mic ਦਬਾ ਕੇ ਦੁਬਾਰਾ ਬੋਲੋ।",
    micInterrupted: "Microphone ਵਿੱਚੋਂ ਬੰਦ ਹੋ ਗਿਆ, ਇਸ ਲਈ recording ਨਹੀਂ ਭੇਜੀ ਗਈ। ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ।",
    mic: {"title": "Microphone ਦੀ permission ਚਾਹੀਦੀ ਹੈ", "blocked": {"text": "ਤੁਹਾਡੇ browser ਵਿੱਚ microphone access blocked ਹੈ। Chrome settings ਵਿੱਚ ਇਸ website ਲਈ microphone Allow ਕਰੋ, ਫਿਰ ਦੁਬਾਰਾ try ਕਰੋ।", "steps": ["Chrome ਦੇ address bar ਦੇ ਕੋਲ site settings icon ਦਬਾਓ।", "Site settings ਖੋਲ੍ਹੋ।", "Microphone ਲੱਭੋ।", "Allow ਚੁਣੋ।", "ਇਸ page ਤੇ ਵਾਪਸ ਆ ਕੇ “ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਦਬਾਓ।"], "note": "Safari: Safari > Settings for This Website > Microphone > Allow."}, "dismissed": {"text": "Microphone permission ਦਾ ਸਵਾਲ ਬਿਨਾਂ ਜਵਾਬ ਦੇ ਬੰਦ ਹੋ ਗਿਆ। “ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਦਬਾਓ ਅਤੇ browser ਦੇ popup ਵਿੱਚ Allow ਚੁਣੋ।", "steps": ["“ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਦਬਾਓ।", "Browser ਦੇ popup ਵਿੱਚ Allow ਚੁਣੋ।", "Popup ਨਾ ਆਵੇ ਤਾਂ address bar ਦੇ ਕੋਲ site settings icon ਦਬਾਓ, “Reset permission” ਚੁਣੋ, ਫਿਰ ਦੁਬਾਰਾ try ਕਰੋ।"]}, "system": {"text": "ਤੁਹਾਡੇ computer ਨੇ browser ਲਈ microphone ਬੰਦ ਕੀਤਾ ਹੋਇਆ ਹੈ, ਇਸ ਲਈ website ਇਸਨੂੰ ਵਰਤ ਨਹੀਂ ਸਕਦੀ।", "steps": ["Mac: System Settings > Privacy & Security > Microphone ਵਿੱਚ Google Chrome ਨੂੰ on ਕਰੋ।", "Windows: Settings > Privacy & security > Microphone ਵਿੱਚ microphone access ਅਤੇ Chrome ਨੂੰ on ਕਰੋ।", "Chrome ਦੁਬਾਰਾ ਖੋਲ੍ਹਣਾ ਪਵੇ ਤਾਂ ਖੋਲ੍ਹੋ, ਫਿਰ “ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ” ਦਬਾਓ।"]}},
    quantity: { another: "ਹੋਰ ਕੁਝ change ਕਰਨਾ ਹੈ?", title: "ਕਿਹੜੀ quantity?", whichLine: "ਕਿਹੜਾ product?", back: "ਵਾਪਸ ਜਾਓ", speak: "ਬੋਲ ਕੇ ਦੱਸੋ", listening: "ਸੁਣ ਰਹੇ ਹਾਂ… number ਬੋਲੋ", checking: "ਵੇਖ ਰਹੇ ਹਾਂ…", saving: "Save ਹੋ ਰਿਹਾ ਹੈ…", notHeard: "ਸਮਝ ਨਹੀਂ ਆਇਆ। ਫਿਰ ਬੋਲੋ ਜਾਂ ਇੱਕ number ਚੁਣੋ।", saveFailed: "Change save ਨਹੀਂ ਹੋ ਸਕਿਆ। ਇੱਕ ਵਾਰ ਫਿਰ try ਕਰੀਏ?" },
    micFailed: (e) => `Microphone ਸ਼ੁਰੂ ਨਹੀਂ ਹੋ ਸਕਿਆ: ${e}`,
    error: () => "ਕੁਝ ਗੜਬੜ ਹੋ ਗਈ।",
    notRead: (name) => `"${name}" ਅਜੇ read ਨਹੀਂ ਹੋਇਆ।`,
    tapToSpeak: "Mic ਦਬਾਓ ਅਤੇ ਬੋਲੋ",
    stop: "ਰੋਕੋ ਅਤੇ ਭੇਜੋ",
    discard: "ਹਟਾਓ",
    retry: "ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ",
    stopSpeaking: "ਬੋਲਣਾ ਬੰਦ ਕਰੋ",
    speakNow: "ਬੋਲੋ — ਆਰਾਮ ਨਾਲ।",
    listenPaused: "ਅਸੀਂ ਅਜੇ ਵੀ ਸੁਣ ਰਹੇ ਹਾਂ…",
    listenSpeaking: "ਸੁਣ ਰਹੇ ਹਾਂ…",
    goOn: "ਹਾਂ, ਅੱਗੇ ਬੋਲੋ।",
    youSaid: "ਤੁਸੀਂ ਕਿਹਾ",
    undo: "ਵਾਪਸ ਕਰੋ",
    noneOfThese: "ਇਹਨਾਂ ਵਿੱਚੋਂ ਕੋਈ ਨਹੀਂ",
  },
  "pa-en": {
    declined: "Theek hai, kuch vi change nahi hoya.",
    expired: "Eh change expire ho gaya ja document badal gaya, is layi apply nahi kitta. Kuch vi change nahi hoya.",
    discarded: "Recording hata ditti. Kuch vi bhejya nahi gaya.",
    droppedQuestion: "Theek hai, chhad ditta. Kuch vi change nahi hoya.",
    heardNothing: "Kuch sunai nahi ditta. Mic daba ke dubara bolo.",
    heardNothingSilent: "Kuch sunai nahi ditta, is layi kuch vi bhejya nahi gaya. Mic daba ke dubara bolo.",
    micInterrupted: "Microphone vichon band ho gaya, is layi recording nahi bheji gayi. Dubara koshish karo.",
    mic: {"title": "Microphone di permission chahidi hai", "blocked": {"text": "Tuhade browser vich microphone access blocked hai. Chrome settings vich is website layi microphone Allow karo, pher dubara try karo.", "steps": ["Chrome de address bar de kol site settings icon dabao.", "Site settings kholo.", "Microphone labbho.", "Allow chuno.", "Is page te wapas aa ke \"Dubara koshish karo\" dabao."], "note": "Safari: Safari > Settings for This Website > Microphone > Allow."}, "dismissed": {"text": "Microphone permission da sawaal bina jawab de band ho gaya. \"Dubara koshish karo\" dabao te browser de popup vich Allow chuno.", "steps": ["\"Dubara koshish karo\" dabao.", "Browser de popup vich Allow chuno.", "Popup na aave taan address bar de kol site settings icon dabao, \"Reset permission\" chuno, pher dubara try karo."]}, "system": {"text": "Tuhade computer ne browser layi microphone band kitta hoya hai, is layi website isnu vart nahi sakdi.", "steps": ["Mac: System Settings > Privacy & Security > Microphone vich Google Chrome nu on karo.", "Windows: Settings > Privacy & security > Microphone vich microphone access te Chrome nu on karo.", "Chrome dubara kholna pave taan kholo, pher \"Dubara koshish karo\" dabao."]}},
    quantity: { another: "Hor kuch change karna hai?", title: "Kehdi quantity?", whichLine: "Kehda product?", back: "Wapas jao", speak: "Bol ke dasso", listening: "Sun rahe haan… number bolo", checking: "Vekh rahe haan…", saving: "Save ho reha hai…", notHeard: "Samajh nahi aaya. Phir bolo ja ikk number chuno.", saveFailed: "Change save nahi ho sakeya. Ik vaar phir try kariye?" },
    micFailed: (e) => `Microphone shuru nahi ho sakya: ${e}`,
    error: () => "Kuch gadbad ho gayi.",
    notRead: (name) => `"${name}" aje read nahi hoya.`,
    tapToSpeak: "Mic dabao te bolo",
    stop: "Roko te bhejo",
    discard: "Hatao",
    retry: "Dubara koshish karo",
    stopSpeaking: "Bolna band karo",
    speakNow: "Bolo — aaram naal.",
    listenPaused: "Assi aje vi sun rahe haan…",
    listenSpeaking: "Sun rahe haan…",
    goOn: "Haan, agge bolo.",
    youSaid: "Tusi keha",
    undo: "Undo karo",
    noneOfThese: "Inna vichon koi nahi",
  },
};
/** A voice session (D-101): one click, then the conversation goes on until it is ended. */
export interface SessionWords {
  end: string;
  /** Said once when the person ends the conversation. */
  ended: string;
  /** Beside anything that stopped it: how to start again. */
  resume: string;
  quiet: string;
  unclear: string;
}
export const SESSION_WORDS: Record<ReplyLanguage, SessionWords> = {
  en: { end: "End conversation", ended: "Okay, ending the conversation.", resume: "Press Listening to start again.", quiet: "I didn't hear anything, so I've stopped listening.", unclear: "I couldn't follow that, so I've stopped listening." },
  hinglish: { end: "Baat khatam kijiye", ended: "Theek hai, bhaiya. Baat yahin khatam karte hain.", resume: "Phir se shuru karne ke liye Listening dabaiye.", quiet: "Kuch sunai nahi diya, isliye sunna band kar diya.", unclear: "Samajh nahi aaya, isliye sunna band kar diya." },
  hi: { end: "बात खत्म कीजिए", ended: "ठीक है, भैया। बात यहीं खत्म करते हैं।", resume: "फिर से शुरू करने के लिए Listening दबाइए।", quiet: "कुछ सुनाई नहीं दिया, इसलिए सुनना बंद कर दिया।", unclear: "समझ नहीं आया, इसलिए सुनना बंद कर दिया।" },
  pa: { end: "ਗੱਲ ਖਤਮ ਕਰੋ", ended: "ਠੀਕ ਹੈ ਜੀ। ਗੱਲ ਇੱਥੇ ਹੀ ਖਤਮ ਕਰਦੇ ਹਾਂ।", resume: "ਮੁੜ ਸ਼ੁਰੂ ਕਰਨ ਲਈ Listening ਦਬਾਓ।", quiet: "ਕੁਝ ਸੁਣਾਈ ਨਹੀਂ ਦਿੱਤਾ, ਇਸ ਲਈ ਸੁਣਨਾ ਬੰਦ ਕਰ ਦਿੱਤਾ।", unclear: "ਸਮਝ ਨਹੀਂ ਆਇਆ, ਇਸ ਲਈ ਸੁਣਨਾ ਬੰਦ ਕਰ ਦਿੱਤਾ।" },
  "pa-en": { end: "Gall khatam karo", ended: "Theek hai ji. Gall ethe hi khatam karde haan.", resume: "Mud shuru karan layi Listening dabao.", quiet: "Kuch sunai nahi ditta, is layi sunna band kar ditta.", unclear: "Samajh nahi aaya, is layi sunna band kar ditta." },
};

/** Whole sentences that end a conversation, as heard after "Aur kuch change karna hai?". Never part of a longer command. */
const END_PHRASES = new Set([
  "stop", "stop listening", "stop it", "end", "end conversation", "end the conversation", "that's all", "thats all", "that is all", "nothing else", "no", "no thanks", "no thank you", "enough",
  "bas", "bas karo", "bas kar do", "bas kijiye", "bas ho gaya", "bas itna hi", "bas itna", "bas bhaiya", "band karo", "band kar do", "band kijiye", "sunna band karo", "sunna band kar do",
  "nahi", "nahin", "nahi bhaiya", "nahi bas", "nahi kuch nahi", "kuch nahi", "aur kuch nahi", "aur nahi", "nahi chahiye", "ruk jao", "ruko",
  "बस", "बस करो", "बस कर दो", "बस कीजिए", "बस हो गया", "बस इतना ही", "बंद करो", "बंद कर दो", "बंद कीजिए", "सुनना बंद करो", "नहीं", "नहीं बस", "नहीं भैया", "कुछ नहीं", "और कुछ नहीं", "नहीं चाहिए", "रुक जाओ", "रुको",
  "ਬਸ", "ਬਸ ਕਰੋ", "ਬੰਦ ਕਰੋ", "ਨਹੀਂ", "ਕੁਝ ਨਹੀਂ", "ਹੋਰ ਕੁਝ ਨਹੀਂ", "ਰੁਕੋ", "bas karo ji", "bas ji", "nahi ji", "hor kuch nahi",
]);
/** "Nahi, bas theek hai": a refusal or "enough", with only polite words around it. A product or a number makes it a command. */
const ENDING_WORDS = new Set(["bas", "nahi", "nahin", "no", "बस", "नहीं", "ਬਸ", "ਨਹੀਂ"]);
const POLITE_WORDS = new Set([
  "theek", "thik", "hai", "sahi", "bhaiya", "ji", "ab", "kuch", "aur", "hor", "itna", "hi", "ho", "gaya", "okay", "ok", "thanks", "thank", "you", "shukriya", "dhanyavaad", "dhanyawad",
  "ठीक", "है", "सही", "भैया", "जी", "अब", "कुछ", "और", "इतना", "ही", "हो", "गया", "शुक्रिया", "धन्यवाद", "ਠੀਕ", "ਹੈ", "ਸਹੀ", "ਜੀ", "ਹੁਣ", "ਕੁਝ", "ਹੋਰ",
]);
export function isEndPhrase(words: string): boolean {
  const said = words.toLowerCase().replace(/[.,!?।'’"]+$/gu, "").replace(/[.,!?।]/gu, " ").replace(/\s+/g, " ").trim();
  if (END_PHRASES.has(said)) return true;
  const parts = said.split(" ");
  return parts.some((w) => ENDING_WORDS.has(w)) && parts.every((w) => ENDING_WORDS.has(w) || POLITE_WORDS.has(w));
}

export const sayIn = (l: ReplyLanguage): Say => (l === "en" ? SAY.english : l === "hinglish" ? SAY.hinglish : { ...SAY.hinglish, ...SAY_MORE[l] });
/** Error text from the server is in English: in these languages it is kept as the detail under the translated line. */
export const errorDetailShown = (l: ReplyLanguage) => l === "hi" || l === "pa" || l === "pa-en";

const PHASE_MORE: Record<Extra, Partial<Record<VoiceState | "speaking", string>>> = {
  hi: { ready: "तैयार — mic दबाइए और बोलिए", listening: "बोलिए, हम सुन रहे हैं…", transcribing: "आपकी बात सुन ली — लिख रहे हैं…", thinking: "समझ रहे हैं…", confirming: "आपके confirm का इंतज़ार है", choosing: "कौन सा? एक चुनिए", asking: "एक बात बताइए", applying: "बदलाव save कर रहे हैं…", done: "हो गया!", info: "यह रही जानकारी", notice: "कुछ भी नहीं बदला", error: "कुछ गड़बड़ हो गई", speaking: "जवाब बोल रहे हैं…" },
  pa: { ready: "ਤਿਆਰ — mic ਦਬਾਓ ਅਤੇ ਬੋਲੋ", listening: "ਬੋਲੋ, ਅਸੀਂ ਸੁਣ ਰਹੇ ਹਾਂ…", transcribing: "ਤੁਹਾਡੀ ਗੱਲ ਸੁਣ ਲਈ — ਲਿਖ ਰਹੇ ਹਾਂ…", thinking: "ਸਮਝ ਰਹੇ ਹਾਂ…", confirming: "ਤੁਹਾਡੇ confirm ਦੀ ਉਡੀਕ ਹੈ", choosing: "ਕਿਹੜਾ? ਇੱਕ ਚੁਣੋ", asking: "ਇੱਕ ਗੱਲ ਦੱਸੋ", applying: "ਬਦਲਾਅ save ਕਰ ਰਹੇ ਹਾਂ…", done: "ਹੋ ਗਿਆ!", info: "ਇਹ ਰਹੀ ਜਾਣਕਾਰੀ", notice: "ਕੁਝ ਵੀ ਨਹੀਂ ਬਦਲਿਆ", error: "ਕੁਝ ਗੜਬੜ ਹੋ ਗਈ", speaking: "ਜਵਾਬ ਬੋਲ ਰਹੇ ਹਾਂ…" },
  "pa-en": { ready: "Tayaar — mic dabao te bolo", listening: "Bolo, assi sun rahe haan…", transcribing: "Tuhadi gall sun layi — likh rahe haan…", thinking: "Samajh rahe haan…", confirming: "Tuhade confirm di udeek hai", choosing: "Kehda? Ikk chuno", asking: "Ikk gall dasso", applying: "Change save kar rahe haan…", done: "Ho gaya!", info: "Eh rahi jaankari", notice: "Kuch vi change nahi hoya", error: "Kuch gadbad ho gayi", speaking: "Jawab bol rahe haan…" },
};
export const phaseWordsIn = (l: ReplyLanguage): Record<VoiceState | "speaking", string> => (l === "en" ? PHASE_WORDS.english : l === "hinglish" ? PHASE_WORDS.hinglish : { ...PHASE_WORDS.hinglish, ...PHASE_MORE[l] });

/** Said when the reply could not be spoken as intended: never pretend it was (D-082). */
export const SPEECH_NOTES: Record<ReplyLanguage, { fallback: string; browser: string; textOnly: string }> = {
  en: { fallback: "This reply was read in a general voice, so it may not sound like your language.", browser: "The speech service did not answer, so your browser's voice read this reply. It may not speak this language well.", textOnly: "This reply could not be read aloud. It is shown here as text." },
  hi: { fallback: "यह जवाब सामान्य आवाज़ में पढ़ा गया, इसलिए हिंदी जैसा न लगे।", browser: "Speech service ने जवाब नहीं दिया, इसलिए browser की आवाज़ में पढ़ा गया। यह आवाज़ हिंदी ठीक से न बोल पाए।", textOnly: "यह जवाब बोला नहीं जा सका। यहाँ text में दिखाया गया है।" },
  hinglish: { fallback: "Yeh jawab general awaaz mein padha gaya, isliye thoda alag lag sakta hai.", browser: "Speech service ne jawab nahi diya, isliye browser ki awaaz mein padha gaya. Yeh awaaz Hinglish theek se na bol paaye.", textOnly: "Yeh jawab bola nahi ja saka. Yahan text mein dikhaya gaya hai." },
  pa: { fallback: "ਇਹ ਜਵਾਬ ਆਮ ਆਵਾਜ਼ ਵਿੱਚ ਪੜ੍ਹਿਆ ਗਿਆ, ਇਸ ਲਈ ਪੰਜਾਬੀ ਵਰਗਾ ਨਾ ਲੱਗੇ।", browser: "Speech service ਨੇ ਜਵਾਬ ਨਹੀਂ ਦਿੱਤਾ, ਇਸ ਲਈ browser ਦੀ ਆਵਾਜ਼ ਵਿੱਚ ਪੜ੍ਹਿਆ ਗਿਆ। ਇਹ ਆਵਾਜ਼ ਪੰਜਾਬੀ ਠੀਕ ਨਾ ਬੋਲ ਸਕੇ।", textOnly: "ਇਹ ਜਵਾਬ ਬੋਲਿਆ ਨਹੀਂ ਜਾ ਸਕਿਆ। ਇੱਥੇ text ਵਿੱਚ ਦਿਖਾਇਆ ਗਿਆ ਹੈ।" },
  "pa-en": { fallback: "Eh jawab aam awaaz vich padhya gaya, is layi Punjabi varga na lagge.", browser: "Speech service ne jawab nahi ditta, is layi browser di awaaz vich padhya gaya. Eh awaaz Punjabi theek na bol sake.", textOnly: "Eh jawab bolya nahi ja sakya. Ithe text vich dikhaya gaya hai." },
};
