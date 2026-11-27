/**
 * Voice-command document upload (D-152, 2026-11-27): deterministic recognition of "upload a document from my computer"
 * commands in Hinglish, Hindi (Devanagari) and English. Pure: no I/O, no model. Whatever an interpreter (rules or an
 * LLM) may say, ONLY this module decides that a command is an upload request and which document type it names, and
 * ONLY the server's policy below decides whether that type may be uploaded into the reading workflow.
 *
 *   "Mere computer se retailer invoice upload karo"   → upload · retailer_invoice · local_computer
 *   "Retailer order slip upload karni hai"            → upload · retailer_order_slip · local_computer (the only source)
 *   "Computer se payment invoice select karo"         → upload · payment_invoice (recognised; refused by policy)
 *   "Invoice upload karo"                             → clarify: which invoice?
 *   "WhatsApp se invoice upload karo"                 → unsupported source
 *
 * It claims a command only when it names a document type word (invoice, bill, slip, parchi …) or the computer as the
 * source, together with an upload verb. "Upload a document" without either stays the existing "go to Upload" command.
 */

export const UPLOAD_DOCUMENT_TYPES = ["retailer_invoice", "retailer_order_slip", "payment_invoice", "product_invoice"] as const;
export type UploadDocumentType = (typeof UPLOAD_DOCUMENT_TYPES)[number];

/**
 * Which document types go into the existing reading workflow. That workflow reads retailers' sales documents (order
 * slips and the invoices made from them, `is_sales_document`); a payment invoice or a supplier's product invoice is not
 * one, so it is recognised (never confused with a retailer invoice) and refused with an explanation instead of read.
 */
export const UPLOADABLE_TYPES: ReadonlySet<UploadDocumentType> = new Set(["retailer_invoice", "retailer_order_slip"]);

export type UploadSource = "local_computer";

/** D-153: "upload" (find it, confirm, upload) or "find" (search only: dhoondo, search karo, find). */
export type UploadMode = "upload" | "find";

/** D-153 (retailer invoices): the shared folder the person named ("Download folder mein …"), if any. */
export type SourceFolder = "downloads" | "documents";

export type UploadIntent =
  | {
      kind: "upload";
      documentType: UploadDocumentType;
      source: UploadSource;
      mode: UploadMode;
      /** The retailer as said ("Sharma General Store ka invoice"), before the server matches it to its records. */
      retailer?: string | null;
      folder?: SourceFolder | null;
      /** "options dikhao": always list the candidates, even when one is a clear match. */
      showOptions?: boolean;
    }
  /** An upload command whose document type is missing or contradictory: ask, never guess. */
  | { kind: "clarify"; reason: "type_missing" | "type_conflict"; options: UploadDocumentType[]; mentioned: UploadDocumentType[]; mode: UploadMode }
  /** An upload from somewhere this app cannot take files from (only the user's own computer, through the browser). */
  | { kind: "unsupported_source"; source: string };

const norm = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFC")
    .replace(/[.,!?;:"'“”‘’()[\]{}|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Each pattern is matched on the normalised text; Devanagari has no \b, so its words are matched as plain substrings.
// D-153: searching verbs ("dhoondo", "search karo", "find") — the document is looked for, not uploaded.
// Real speech (2026-11-27): "Mujhe Verma Kirana Store ka invoice chahiye", "options dikhao" are requests to find too.
const FIND_VERB = /\b(?:dhoondo|dhundo|dhoondh|dhundh|dhoondho|dhundho|dhoond|dhund|khojo|khoj|search|find|locate|look for|chahiye|chahie|chaiye|chaahiye|need|want)\b|ढूंढो|ढूँढो|ढूंढ|खोजो|खोज|चाहिए/u;
/**
 * "Show" verbs ask to find only with an invoice word ("aaj ke invoices dikhao"): "show the orders for Raju" and
 * "show documents" stay the existing navigation (audit fix 2026-11-27).
 */
const SHOW_VERB = /\b(?:dikhao|dikha|dikhaao|show)\b|दिखाओ/u;
/** "… aur mujhe options dikhao", "saare invoices dikhao": list every candidate, never pick one by itself. */
const SHOW_OPTIONS = /\b(?:options?|opshan|sab|sabhi|saare|sare|saari|list|all)\b|विकल्प|सारे|सभी/u;
const STRONG_UPLOAD_VERB = /\b(?:upload|uplod|apload|aplod|uplaod|attach)\b|अपलोड/u;
const UPLOAD_VERB = /\b(?:upload|uplod|apload|aplod|uplaod|select|chuno|chunna|chun|attach|bhejo|bhej|daalo|dalo|daal|dal|add)\b|अपलोड|सेलेक्ट|चुनो|चुनें|भेजो|डालो/u;
const COMPUTER = /\b(?:computer|computers|compute|komputer|laptop|pc|desktop|system|local|my files?|mere files?)\b|कंप्यूटर|कम्प्यूटर|लैपटॉप|सिस्टम/u;
const OTHER_SOURCE = /\b(whatsapp|whats app|email|e-mail|mail|gmail|drive|google drive|camera|phone|mobile|dropbox|link|url)\b|व्हाट्सएप|ईमेल|कैमरा|फ़ोन|फोन|मोबाइल/u;

const INVOICE = /\b(?:invoice|invoices|invoys|invoic|envoice|bill|bills|biil|challan|chalan)\b|इनवॉइस|इनवॉयस|इनवाइस|बिल|चालान/u;
const SLIP = /\b(?:slip|slips|parchi|parchiyan|parchee|purchi|order form)\b|स्लिप|पर्ची|परची/u;
const ORDER = /\b(?:order|orders|ordar|aadesh)\b|ऑर्डर|आर्डर|आदेश/u;
// "retail": how Gnani writes "retailer" in Hinglish speech ("Retail invoice … upload kar do", 2026-11-27).
const RETAILER = /\b(?:retailer|retailers|retailor|ritailer|retail|dukaan|dukan|dukandar|dukaandar|store|stores|kirana|shop|shopkeeper|traders|trader|general|provision|provisions|enterprises|agency|agencies|mart|bhandar)\b|रिटेलर|दुकान|दुकानदार|किराना|स्टोर|ट्रेडर्स|भंडार/u;
/** A day said with the request ("aaj ka document", "today's document"). */
const DAY_WORD = /\b(?:aaj|today|todays|kal|yesterday|parson)\b|आज|कल|परसों/u;
const DOWNLOADS = /\b(?:downloads?|download folder)\b|डाउनलोड/u;
// The Documents FOLDER only when named as one: "is document mein Maggi add karo" is an edit, not a folder (D-158).
const DOCUMENTS_FOLDER = /\b(?:documents? folder|my documents|mere documents)\b|डॉक्यूमेंट्स? फ़ोल्डर/u;
const PAYMENT = /\b(?:payment|payments|pement|bhugtan|bhugtaan|paisa|paise|receipt|rasid|raseed)\b|पेमेंट|भुगतान|रसीद/u;
const PRODUCT = /\b(?:product|products|prodct|maal|saaman|saman|stock|purchase|supplier|company)\b|प्रोडक्ट|माल|सामान|स्टॉक/u;
const GENERIC_DOC = /\b(?:document|documents|doc|docs|file|files|photo|scan|kagaz|kaagaz)\b|डॉक्यूमेंट|दस्तावेज़|दस्तावेज|फ़ाइल|फाइल|कागज़|कागज/u;

/** The document types the words name (none, one, or several when they contradict each other). */
function typesNamed(t: string): UploadDocumentType[] {
  const found = new Set<UploadDocumentType>();
  const invoice = INVOICE.test(t);
  const slip = SLIP.test(t);
  if (invoice && PAYMENT.test(t)) found.add("payment_invoice");
  if (invoice && PRODUCT.test(t)) found.add("product_invoice");
  if (invoice && RETAILER.test(t)) found.add("retailer_invoice");
  // Retailer sales invoices are the only invoices this workflow reads (2026-11-27): an invoice of no other kind is one.
  if (invoice && !found.size && !slip) found.add("retailer_invoice");
  // An order slip is a retailer's order slip in this app ("order slip", "parchi", "retailer ki parchi"); "retailer
  // orders" to upload are their order slips (D-153: "Kal ke retailer orders upload karo").
  if (slip || (ORDER.test(t) && (/\b(?:slip|form)\b/.test(t) || (RETAILER.test(t) && !invoice)))) found.add("retailer_order_slip");
  return [...found];
}

// Words around a retailer's name that are not part of it (dates, places, the request itself).
const NOT_NAME = new Set([
  "aaj", "aj", "kal", "parson", "today", "todays", "yesterday", "yesterdays", "mere", "mera", "meri", "my", "computer", "laptop", "pc", "system", "se", "mein", "me", "main", "ka", "ki", "ke",
  "download", "downloads", "folder", "documents", "document", "jo", "hai", "use", "usko", "ise", "the", "a", "an", "retailer", "retailers", "invoice", "invoices", "bill", "upload", "karo", "kar", "do",
  "dhoondo", "search", "find", "please", "from", "of", "for", "wala", "wali", "wale", "is", "this", "week", "hafte", "pichhle",
  "and", "upload", "uploads", "find", "koi", "bhi", "ek", "mujhe", "chahiye", "chahie", "options", "option", "aur", "sab", "sabhi", "saare", "sare", "dikhao", "dikha", "retail", "any", "all", "some", "one", "me", "show", "need", "want",
  "मेरे", "मेरा", "कंप्यूटर", "कम्प्यूटर", "से", "में", "आज", "कल", "परसों", "रिटेलर", "इनवॉइस", "बिल", "का", "की", "के", "जो", "है",
]);
/** A name made only of these is no name ("dukaan ka invoice", "store ka bill"). */
const GENERIC_ONLY = new Set(["dukaan", "dukan", "dukandar", "dukaandar", "store", "stores", "shop", "kirana", "shopkeeper", "general", "traders", "mart", "दुकान", "दुकानदार", "किराना", "स्टोर"]);
const DATEISH = /^(?:\d{1,4}(?:[-/.]\d{1,2}(?:[-/.]\d{2,4})?)?|\d{1,2}(?:st|nd|rd|th)|jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)$/;
const cleanName = (words: string[]) => {
  const kept = words.filter((w) => w && !NOT_NAME.has(w) && !DATEISH.test(w));
  if (!kept.length || kept.every((w) => GENERIC_ONLY.has(w))) return null;
  return kept.join(" ").length >= 3 ? kept.join(" ").slice(0, 60) : null;
};

/**
 * The retailer named in the command, as said: "Sharma General Store ka invoice", "Kal ka Gupta Traders ka retailer
 * invoice", "Sharma General Store's invoice", "the invoice of/for/from Raju Kirana". Null when none is said. The
 * server matches it against the organisation's records; an unknown name is still used, as said, to match file names.
 */
export function retailerPhrase(text: string): string | null {
  const t = norm(text.replace(/(\w)['’]s\b/g, "$1 ka"));
  // Hinglish: the segment right before "ka/ki/ke … invoice"; "aaj ka", "kal ka" are skipped as dates.
  const m = t.match(/^(.*?)\s(?:ka|ki|ke|का|की|के)\s(?:(?:aaj|kal|parson|today|yesterday|\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?|आज|कल)\s(?:wala|wali|wale|ka|ki|ke|वाला|वाली|का)\s)?(?:(?:retailer|retail|रिटेलर)\s)?(?:invoice|invoices|bill|document|documents|इनवॉइस|बिल|डॉक्यूमेंट)(?=\s|$)/u);
  if (m) {
    const segments = m[1].split(/\s(?:ka|ki|ke|का|की|के)\s/u);
    const name = cleanName(segments[segments.length - 1].split(" "));
    if (name) return name;
  }
  // English: "invoice of / for / from <name>" up to a date or the end.
  const e = t.match(/\b(?:invoice|bill|document)s?\s(?:of|for|from)\s(.+?)(?:\s(?:from|of|today|yesterday|dated|on)\b|$)/);
  if (e) return cleanName(e[1].split(" "));
  return null;
}

/** Null when the words are not an upload-from-computer command (the existing interpreter then handles them). */
export function parseUploadIntent(text: string, opts: { strict?: boolean } = {}): UploadIntent | null {
  const t = norm(text);
  if (!t || t.length > 300) return null;
  const finding = FIND_VERB.test(t) || (SHOW_VERB.test(t) && INVOICE.test(t));
  // D-156: inside a document ("strict"), only a real upload verb counts: "is invoice mein Maggi add karo" is an edit.
  const uploading = (opts.strict ? STRONG_UPLOAD_VERB : UPLOAD_VERB).test(t);
  if (!uploading && !finding) return null;
  // Uploading wins when both are said ("dhoondh ke upload karo"): it still searches first, then asks.
  const mode: UploadMode = uploading ? "upload" : "find";
  // D-158 (live Production, 2026-11-27): "retailer ka ek document upload kar do" — a retailer's (or today's) DOCUMENT
  // is a retailer invoice to find; inside a document's assistant (strict) a document to upload is one too.
  // Only with an upload verb in a document's assistant: "show documents that need review" is navigation (full suite).
  const genericDoc = GENERIC_DOC.test(t) && (RETAILER.test(t) || DAY_WORD.test(t) || (opts.strict === true && uploading));
  const docWord = INVOICE.test(t) || SLIP.test(t) || (ORDER.test(t) && RETAILER.test(t)) || genericDoc;
  const computer = COMPUTER.test(t) || DOWNLOADS.test(t) || DOCUMENTS_FOLDER.test(t);
  // Claimed only with a document-type word or the computer as source: "upload a document" stays navigation.
  if (!docWord && !computer) return null;
  // "Add" and "send" verbs are everyday edit words ("Maggi add karo"): they count only with a document or a source word.
  if (!docWord && !GENERIC_DOC.test(t)) return null;
  const other = t.match(OTHER_SOURCE);
  if (other && !computer) return { kind: "unsupported_source", source: other[0] };
  const types = typesNamed(t);
  // "Raju ka invoice": an invoice of a named party with no other kind said is that retailer's invoice.
  if (types.length === 0 && INVOICE.test(t) && retailerPhrase(text)) types.push("retailer_invoice");
  // "Retailer ka document", "today's retailer document": the retailer invoice search (D-158).
  if (types.length === 0 && genericDoc && !SLIP.test(t)) types.push("retailer_invoice");
  if (types.length === 1) {
    const folder: SourceFolder | null = DOWNLOADS.test(t) ? "downloads" : DOCUMENTS_FOLDER.test(t) ? "documents" : null;
    return { kind: "upload", documentType: types[0], source: "local_computer", mode, retailer: retailerPhrase(text), folder, showOptions: SHOW_OPTIONS.test(t) };
  }
  if (types.length > 1) return { kind: "clarify", reason: "type_conflict", options: types, mentioned: types, mode };
  // An invoice whose kind is not said, or only "a document from my computer": which one?
  const options: UploadDocumentType[] = INVOICE.test(t) ? ["retailer_invoice", "payment_invoice", "product_invoice"] : ["retailer_invoice", "retailer_order_slip"];
  return { kind: "clarify", reason: "type_missing", options, mentioned: [], mode };
}

/** How each type is said back to the person, in the conversation's language. */
export const TYPE_LABEL: Record<UploadDocumentType, { en: string; hi: string; hinglish: string }> = {
  retailer_invoice: { en: "retailer invoice", hi: "रिटेलर इनवॉइस", hinglish: "retailer invoice" },
  retailer_order_slip: { en: "retailer order slip", hi: "रिटेलर ऑर्डर स्लिप", hinglish: "retailer order slip" },
  payment_invoice: { en: "payment invoice", hi: "पेमेंट इनवॉइस", hinglish: "payment invoice" },
  product_invoice: { en: "product invoice", hi: "प्रोडक्ट इनवॉइस", hinglish: "product invoice" },
};
