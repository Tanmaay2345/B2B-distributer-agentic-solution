import type { PreviewChange, Proposal } from "@/domain/actions";
import type { FieldSnapshot, Issue, ReviewState } from "@/domain/types";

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

/** Where the assistant is working: the retailer (and, when known, the line and field) a proposal targets. */
export interface FocusTarget {
  groupId: string | null;
  rowId?: string;
  field?: string;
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

const shown = (v: FieldSnapshot | string | null): string | null => {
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
  return { groupId: row?.groupId ?? null, rowId: c.target.id, field: c.target.field ?? "productName" };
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
        ? "Mujhe 1 missing detail mili hai. Chaliye ise theek karte hain — us par tap kijiye, woh table mein dikh jayegi; phir value boliye ya type kijiye."
        : `Mujhe ${n} missing details mili hain. Chaliye inhe theek karte hain — kisi par tap kijiye, woh table mein dikh jayegi; phir value boliye ya type kijiye.`,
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
    heardNothing: "(kuch sunai nahi diya)",
    notUnderstoodShort: "(samajh nahi aaya)",
    you: { spoken: "Aapne kaha", typed: "Aapne type kiya" },
    noneOfThese: "Inmein se koi nahi",
    hint: "Har change pehle aapko dikhaya jaata hai aur aapke confirm karne par hi save hota hai. Orders kabhi apne aap approve nahi hote.",
    placeholder: "jaise: Raju General Store mein Colgate ki quantity 30 kar do",
    confirmFirstPlaceholder: "Pehle upar wala change confirm ya cancel kijiye",
    send: "Bhejiye",
    speak: "Boliye",
    stop: "Rokiye aur bhejiye",
    discard: "Hataiye",
    aloud: "Jawab bol kar sunaiye",
  },
  english: {
    declined: "Okay, I left it as it was. Nothing was changed.",
    checkingMissing: "I'm checking whether any product information is missing.",
    nothingMissing: "Nothing required is missing.",
    foundMissing: (n: number) => `I found ${n} missing detail${n === 1 ? "" : "s"}. Let's resolve ${n === 1 ? "it" : "them"} — tap one to see it in the table, then tell me the value or type it in.`,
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
    heardNothing: "(nothing was heard)",
    notUnderstoodShort: "(not understood)",
    you: { spoken: "You said", typed: "You typed" },
    noneOfThese: "None of these",
    hint: "Every change is shown to you first and saved only when you confirm it. I never approve orders.",
    placeholder: "e.g. change Colgate quantity to 30 for Raju General Store",
    confirmFirstPlaceholder: "Confirm or cancel the change above first",
    send: "Send",
    speak: "Speak",
    stop: "Stop and send",
    discard: "Discard",
    aloud: "Read replies aloud",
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

/** Status line words per phase. */
export const PHASE_WORDS: Record<Lang, Record<"idle" | "listening" | "transcribing" | "thinking" | "confirming" | "applying" | "speaking", string>> = {
  hinglish: {
    idle: "Taiyaar — type kijiye ya mic dabaiye",
    listening: "Boliye, hum sun rahe hain…",
    transcribing: "Aapki baat likh rahe hain…",
    thinking: "Samajh rahe hain…",
    confirming: "Aapke confirm ka intezaar hai",
    applying: "Change save kar rahe hain…",
    speaking: "Jawab bol rahe hain…",
  },
  english: {
    idle: "Ready — type or tap the microphone",
    listening: "Listening…",
    transcribing: "Writing down what you said…",
    thinking: "Working out what you asked…",
    confirming: "Waiting for your decision",
    applying: "Saving the change…",
    speaking: "Speaking…",
  },
};

/** One-tap suggestions, sent like typed text (each is a phrasing the interpreter understands). */
export const SUGGESTIONS: Record<Lang, readonly string[]> = {
  hinglish: ["Kya missing hai?", "Saare products retailer tables mein daal do", "Saara data dikhao", "Pichla change undo kar do"],
  english: ["Show missing information", "Show all the data", "Undo the last change"],
};
