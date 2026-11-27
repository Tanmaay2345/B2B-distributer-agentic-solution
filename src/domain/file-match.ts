import { MAX_UPLOAD_BYTES } from "./upload";
import { dayDistance, dayInZone, type DateRange } from "./document-date";
import type { UploadDocumentType } from "./upload-intent";

/**
 * D-153: which of the person's shared files are the document they asked for. Pure and deterministic: the same files and
 * request always give the same candidates in the same order. No model takes part, and nothing here uploads anything:
 * the result is a QUESTION to the person (confirm one file, or choose among several), never a decision.
 *
 * Dates are kept apart, because they mean different things:
 *   - filename date ("Invoice_27-11-2026.pdf"): what the file was named for;
 *   - date in the document's text (a PDF's own text layer, read locally): the closest to the invoice date, still
 *     unverified;
 *   - PDF creation date (its metadata) and the file's modification date: when the FILE was made or changed — never
 *     proof of the invoice date. A file only modified today is never offered as "the" match.
 * The real invoice date is read from the document after it is confirmed and processed (the reader's `document_date`).
 */
export interface PdfFacts {
  title: string | null;
  subject: string | null;
  keywords: string | null;
  /** PDF metadata dates (ISO), when present. */
  created: string | null;
  modified: string | null;
  /** The text layer of the first pages (empty for a scanned PDF: no OCR here). */
  text: string;
}
export interface FileFacts {
  /** Local id: shared folder id + path inside it. */
  id: string;
  name: string;
  /** The shared folder's name and the path inside it (browsers never reveal full paths). */
  folder: string;
  path: string;
  size: number;
  type: string;
  lastModified: number;
  pdf?: PdfFacts | null;
}
export interface MatchCriteria {
  documentType: UploadDocumentType;
  date: DateRange | null;
  /** This organisation's own retailer names (already visible to the person), for names in file names. */
  retailerNames?: string[];
  /** The person's timezone, for the modification date's day. */
  timeZone: string;
  /** D-153 (retailer invoices): the retailer the person named, if any (matched to a record by the server, or as said). */
  retailer?: string | null;
}

export type EvidenceLabel = "type_words" | "retailer_name" | "filename_date" | "content_date" | "pdf_created_date" | "modified_date" | "near_date" | "other_type_words" | "content_type_words" | "asked_retailer" | "other_retailer";

export interface Evidence {
  typeWords: string[];
  retailer: string | null;
  otherTypes: UploadDocumentType[];
  filenameDate: { day: string; distance: number | null } | null;
  contentDate: { day: string; distance: number | null } | null;
  pdfCreatedDate: { day: string; distance: number | null } | null;
  modifiedDate: { day: string; distance: number | null };
}
export interface Candidate {
  file: FileFacts;
  score: number;
  confidence: "high" | "medium" | "low";
  evidence: Evidence;
  labels: EvidenceLabel[];
}
export interface MatchResult {
  decision: "one" | "several" | "none";
  candidates: Candidate[];
  considered: number;
  /** Counts only (never names): why files were left out. */
  excluded: { type_or_size: number; hidden: number; sensitive: number; no_date_match: number; no_evidence: number; unsupported_type: number };
  /** Every listed candidate in rank order (also when one of them is a clear match): what "options dikhao" shows. */
  options: Candidate[];
  /** Files that look like the asked one but are another, unsupported kind (payment receipt, UPI, bank, supplier): counted, never offered. */
  unsupported: { kind: "payment_receipt" | "supplier_invoice"; count: number }[];
}

export const MAX_CANDIDATES = 5;
/** One clear match: this score, a type signal, and this lead over the next candidate. */
export const ONE_MATCH = { score: 5, lead: 3 } as const;
/** Lower-confidence candidates may be one day off the asked date (late-night work, timezones); they are only listed. */
export const DATE_SLACK_DAYS = 1;

const EXTS = new Set(["pdf", "jpg", "jpeg", "png", "webp"]);
const TEMP = /(?:\.crdownload|\.part|\.tmp|\.download)$/i;
/** Never offered, whatever was asked: identity, banking, passwords, salary and medical files. */
const SENSITIVE = /(?:password|passwd|passport|aadhaa?r|\bpan\s*card\b|\bpan\b|bank\s*statement|statement\s*of\s*account|salary|pay\s*slip|payslip|medical|prescription|\bkyc\b|\botp\b|\bcvv\b|credit\s*card|debit\s*card|cheque\s*book|\bitr\b|income\s*tax\s*return|voter\s*id|driving\s*licen[cs]e)/i;

const WORDS: Record<UploadDocumentType, { core: string[]; party: string[] }> = {
  retailer_invoice: { core: ["invoice", "inv", "bill", "taxinvoice", "challan", "इनवॉइस", "बिल"], party: ["retailer", "store", "kirana", "shop", "dukaan", "dukan", "mart", "traders", "general", "रिटेलर", "दुकान", "किराना"] },
  retailer_order_slip: { core: ["slip", "parchi", "order", "orders", "orderslip", "पर्ची", "स्लिप", "ऑर्डर"], party: ["retailer", "store", "kirana", "shop", "dukaan", "salesman", "beat", "रिटेलर", "दुकान"] },
  payment_invoice: { core: ["payment", "receipt", "utr", "upi", "neft", "rtgs", "imps", "paid", "भुगतान", "रसीद"], party: ["invoice", "bill"] },
  product_invoice: { core: ["purchase", "supplier", "product", "products", "stock", "grn", "company"], party: ["invoice", "bill"] },
};
/** Words that point to ANOTHER type than the one asked for (a payment receipt is never a retailer invoice). */
const CONFLICTS: Record<UploadDocumentType, UploadDocumentType[]> = {
  retailer_invoice: ["payment_invoice", "product_invoice"],
  retailer_order_slip: ["payment_invoice", "product_invoice"],
  payment_invoice: ["product_invoice"],
  product_invoice: ["payment_invoice"],
};

/** Close relatives: an invoice is not an order slip and the other way round (a lighter penalty than another type). */
const NEAR_CONFLICTS: Partial<Record<UploadDocumentType, string[]>> = {
  retailer_invoice: ["slip", "parchi", "orderslip", "पर्ची", "स्लिप"],
  retailer_order_slip: ["invoice", "inv", "taxinvoice", "इनवॉइस"],
};

/** Lowercase tokens; camelCase and digit/letter boundaries split ("Invoice27Nov" → invoice 27 nov). */
export function tokens(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([a-zA-Z])(\d)|(\d)([a-zA-Z])/g, (_, a, b, c, d) => (a ? `${a} ${b}` : `${c} ${d}`))
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12, january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const ymd = (y: number, m: number, d: number) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 && new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d ? `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null);
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

/** Calendar days written in a text, in the order found (day-first, as in India; ISO yyyy-mm-dd too). */
export function datesIn(text: string): string[] {
  const out: string[] = [];
  const push = (d: string | null) => d && !out.includes(d) && out.push(d);
  const t = text.toLowerCase();
  for (const m of t.matchAll(/(?<!\d)(20\d{2})[-_./]?(\d{2})[-_./]?(\d{2})(?!\d)/g)) push(ymd(Number(m[1]), Number(m[2]), Number(m[3])));
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})[-_./](\d{1,2})[-_./](\d{2}|\d{4})(?!\d)/g)) push(ymd(year(m[3]), Number(m[2]), Number(m[1])));
  for (const m of t.matchAll(/(?<!\d)(\d{2})(\d{2})(20\d{2})(?!\d)/g)) push(ymd(Number(m[3]), Number(m[2]), Number(m[1])));
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?[-_ .]?([a-z]{3,9})[-_ .,]*(\d{2}|\d{4})(?!\d)/g)) if (MONTHS[m[2]]) push(ymd(year(m[3]), MONTHS[m[2]], Number(m[1])));
  return out;
}

/** The date a document's own text gives for itself: the first date next to "date", "dated" or "invoice date", else the first date. */
export function documentDateInText(text: string): string | null {
  const labelled = text.match(/(?:invoice\s*date|bill\s*date|date(?:d)?|dt\.?|तारीख|दिनांक)\s*[:\-]?\s*([^\n]{0,24})/i);
  return (labelled && datesIn(labelled[1])[0]) || datesIn(text.slice(0, 1500))[0] || null;
}

const ext = (name: string) => name.toLowerCase().split(".").pop() ?? "";
const near = (days: string[], r: DateRange | null) => {
  if (!days.length) return null;
  if (!r) return { day: days[0], distance: null };
  const scored = days.map((day) => ({ day, distance: dayDistance(day, r) })).sort((a, b) => a.distance - b.distance);
  return scored[0];
};
const dist = (day: string | null, r: DateRange | null) => (day ? { day, distance: r ? dayDistance(day, r) : null } : null);
const pts = (d: { distance: number | null } | null, exact: number) => (!d || d.distance === null ? 0 : d.distance === 0 ? exact : d.distance <= DATE_SLACK_DAYS ? exact / 2 : 0);

/**
 * D-153 (retailer invoices): documents that are NOT a retailer's sales invoice even when their name says "invoice":
 * payment receipts, UPI or bank-transfer confirmations, supplier and purchase invoices. In the name or the PDF's text.
 */
const PAYMENT_SIGNS = /\b(?:payment|receipt|utr|upi|neft|rtgs|imps|txn|transaction|gpay|phonepe|paytm|bhim|credited|debited|bank transfer|fund transfer|amount paid|paid successfully|payment successful|ref no|reference no)\b|भुगतान|रसीद/u;
const SUPPLIER_SIGNS = /\b(?:supplier|purchase invoice|purchase order|purchase bill|grn|goods received|vendor|mfg|manufacturer|distributor invoice)\b/;

/** One asked retailer's distinctive words found in a token set (e.g. "sharma" of "Sharma General Store"). */
const GENERIC_NAME_WORDS = new Set(["store", "stores", "general", "kirana", "shop", "mart", "traders", "trader", "the", "and", "provision", "provisions", "enterprises", "agency", "bhandar", "co"]);
const nameWords = (name: string) => tokens(name).filter((w) => w.length >= 3 && !GENERIC_NAME_WORDS.has(w));
const mentions = (name: string, toks: Set<string>) => {
  const w = nameWords(name);
  return w.length > 0 && w.every((x) => toks.has(x));
};

export function matchCandidates(files: readonly FileFacts[], c: MatchCriteria): MatchResult {
  const excluded = { type_or_size: 0, hidden: 0, sensitive: 0, no_date_match: 0, no_evidence: 0, unsupported_type: 0 };
  const unsupported = { payment_receipt: 0, supplier_invoice: 0 };
  const words = WORDS[c.documentType];
  const asked = c.retailer?.trim() || null;
  const known = (c.retailerNames ?? []).filter((n) => nameWords(n).length);
  const scored: Candidate[] = [];
  for (const file of files) {
    if (/(?:^|\/)[.~]/.test(file.path) || TEMP.test(file.name)) {
      excluded.hidden++;
      continue;
    }
    if (!EXTS.has(ext(file.name)) || file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
      excluded.type_or_size++;
      continue;
    }
    const meta = file.pdf ? [file.pdf.title, file.pdf.subject, file.pdf.keywords].filter(Boolean).join(" ") : "";
    if (SENSITIVE.test(file.path.replace(/[_\-.]+/g, " ")) || SENSITIVE.test(meta)) {
      excluded.sensitive++;
      continue;
    }
    const nameText = `${file.path.replace(/[_\-.]+/g, " ")} ${meta}`.toLowerCase();
    const bodyText = (file.pdf?.text ?? "").toLowerCase();
    // Not a retailer sales invoice, whatever its name: counted, never offered.
    if (c.documentType === "retailer_invoice") {
      const kind = PAYMENT_SIGNS.test(nameText) || PAYMENT_SIGNS.test(bodyText) ? "payment_receipt" : SUPPLIER_SIGNS.test(nameText) || SUPPLIER_SIGNS.test(bodyText) ? "supplier_invoice" : null;
      if (kind) {
        const nameToksAll = new Set(tokens(nameText + " " + bodyText));
        const relevant = (!asked || mentions(asked, nameToksAll)) && (!c.date || [...datesIn(file.name), ...(file.pdf?.text ? [documentDateInText(file.pdf.text)].filter((x): x is string => !!x) : []), dayInZone(new Date(file.lastModified), c.timeZone)].some((d) => dayDistance(d, c.date!) <= DATE_SLACK_DAYS));
        excluded.unsupported_type++;
        if (relevant) unsupported[kind]++;
        continue;
      }
    }
    const nameToks = new Set(tokens(`${file.path} ${meta}`));
    const textToks = new Set(tokens(file.pdf?.text ?? ""));
    const hit = (list: string[], set: Set<string>) => list.filter((w) => set.has(w));
    const core = hit(words.core, nameToks);
    const party = hit(words.party, nameToks);
    const contentCore = hit(words.core, textToks);
    const otherTypes = CONFLICTS[c.documentType].filter((o) => WORDS[o].core.some((w) => nameToks.has(w) || textToks.has(w)));
    const nearConflict = (NEAR_CONFLICTS[c.documentType] ?? []).some((w) => nameToks.has(w));
    // 1. Retailer: the one asked for, in the name or the text; another known retailer counts against the file.
    const all = new Set([...nameToks, ...textToks]);
    const askedHit = asked ? mentions(asked, all) : false;
    const retailer = asked && askedHit ? asked : (known.find((n) => mentions(n, all)) ?? null);
    const otherRetailer = Boolean(asked && !askedHit && retailer);
    const evidence: Evidence = {
      typeWords: [...core, ...party],
      retailer,
      otherTypes,
      filenameDate: near(datesIn(file.name), c.date),
      contentDate: dist(file.pdf?.text ? documentDateInText(file.pdf.text) : null, c.date),
      pdfCreatedDate: dist(file.pdf?.created ? dayInZone(new Date(file.pdf.created), c.timeZone) : null, c.date),
      modifiedDate: { day: dayInZone(new Date(file.lastModified), c.timeZone), distance: c.date ? dayDistance(dayInZone(new Date(file.lastModified), c.timeZone), c.date) : null },
    };
    // A word for the asked type itself is required (name, PDF metadata or text): a retailer's name and a date alone
    // could be any of their documents.
    if (core.length + contentCore.length === 0) {
      excluded.no_evidence++;
      continue;
    }
    // Priorities (2026-11-27): 1 retailer name, 2 invoice date, 3 invoice wording, 4 type and format.
    let score = 0;
    score += askedHit ? 6 : !asked && retailer ? 1 : 0;
    score -= otherRetailer ? 4 : 0;
    if (c.date) {
      const any = [evidence.filenameDate, evidence.contentDate, evidence.pdfCreatedDate, evidence.modifiedDate].some((d) => d && d.distance !== null && d.distance <= DATE_SLACK_DAYS);
      if (!any) {
        excluded.no_date_match++;
        continue;
      }
      const contradicted = [evidence.filenameDate, evidence.contentDate].some((d) => d && d.distance !== null && d.distance > DATE_SLACK_DAYS);
      score += pts(evidence.filenameDate, 4) + pts(evidence.contentDate, 4) + pts(evidence.pdfCreatedDate, 1) + pts(evidence.modifiedDate, 0.5) - (contradicted ? 3 : 0);
    }
    score += (core.length ? 2 : 0) + (party.length ? 1 : 0) + (contentCore.length ? 2 : 0);
    score += ext(file.name) === "pdf" ? 0.5 : 0;
    score -= 4 * otherTypes.length + (nearConflict ? 3 : 0);
    const labels: EvidenceLabel[] = [];
    if (core.length || party.length) labels.push("type_words");
    if (contentCore.length) labels.push("content_type_words");
    if (askedHit) labels.push("asked_retailer");
    if (retailer) labels.push("retailer_name");
    if (otherRetailer) labels.push("other_retailer");
    if (otherTypes.length || nearConflict) labels.push("other_type_words");
    const exact = (d: { distance: number | null } | null) => Boolean(d && d.distance === 0);
    if (exact(evidence.filenameDate)) labels.push("filename_date");
    if (exact(evidence.contentDate)) labels.push("content_date");
    if (exact(evidence.pdfCreatedDate)) labels.push("pdf_created_date");
    if (exact(evidence.modifiedDate)) labels.push("modified_date");
    if (c.date && [evidence.filenameDate, evidence.contentDate, evidence.pdfCreatedDate, evidence.modifiedDate].every((d) => !d || d.distance !== 0)) labels.push("near_date");
    // "High": the asked day written IN the name or the text (file dates never prove the invoice date), the asked
    // retailer found when one was named, and nothing pointing to another type or retailer.
    const strongDate = !c.date || exact(evidence.filenameDate) || exact(evidence.contentDate);
    const strongRetailer = !asked || askedHit;
    const clean = !otherTypes.length && !nearConflict && !otherRetailer;
    const confidence: Candidate["confidence"] = score >= ONE_MATCH.score && strongDate && strongRetailer && clean ? "high" : score >= 3 && !labels.includes("near_date") && clean ? "medium" : "low";
    scored.push({ file, score, confidence, evidence, labels });
  }
  // Highest score first; then the newest file; then the name: a fixed order for the same input.
  scored.sort((a, b) => b.score - a.score || b.file.lastModified - a.file.lastModified || a.file.path.localeCompare(b.file.path));
  const listed = scored.filter((s) => s.score >= 2).slice(0, MAX_CANDIDATES);
  excluded.no_evidence += scored.length - scored.filter((s) => s.score >= 2).length;
  const [top, next] = listed;
  const one = top && top.confidence === "high" && (!next || top.score - next.score >= ONE_MATCH.lead);
  return {
    decision: one ? "one" : listed.length ? "several" : "none",
    candidates: one ? [top] : listed,
    options: listed,
    considered: files.length,
    excluded,
    unsupported: (["payment_receipt", "supplier_invoice"] as const).filter((k) => unsupported[k] > 0).map((kind) => ({ kind, count: unsupported[kind] })),
  };
}

/** PDFs worth opening locally for their metadata and text (pdf.js), at most `limit`: those a request could be about. */
export function pdfsWorthReading(files: readonly FileFacts[], c: Pick<MatchCriteria, "documentType" | "date" | "timeZone">, limit = 40): FileFacts[] {
  const words = WORDS[c.documentType];
  return files
    .filter((f) => ext(f.name) === "pdf" && f.size > 0 && f.size <= MAX_UPLOAD_BYTES && !/(?:^|\/)[.~]/.test(f.path) && !SENSITIVE.test(f.path.replace(/[_\-.]+/g, " ")))
    .filter((f) => {
      if (!c.date) return true;
      const named = datesIn(f.name).some((d) => dayDistance(d, c.date!) <= DATE_SLACK_DAYS);
      const modified = dayInZone(new Date(f.lastModified), c.timeZone);
      // Modified on the day or up to a week after it: an invoice is often saved or forwarded a few days later.
      const recent = modified >= addDaysIso(c.date.from, -DATE_SLACK_DAYS) && modified <= addDaysIso(c.date.to, 7);
      return named || recent || words.core.some((w) => tokens(f.name).includes(w));
    })
    .sort((a, b) => b.lastModified - a.lastModified || a.path.localeCompare(b.path))
    .slice(0, limit);
}
const addDaysIso = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * D-153: the real check of the invoice date, after the confirmed document was read. The day asked for (from the voice
 * request) against the date the reader found in the document itself (`understanding.documentDate`). Never a block:
 * the person sees it while reviewing.
 */
export function invoiceDateCheck(asked: { from: string; to: string } | null, documentDate: string | null): { status: "matches" | "differs" | "unknown"; day: string | null } | null {
  if (!asked) return null;
  const day = documentDate ? (datesIn(documentDate)[0] ?? null) : null;
  if (!day) return { status: "unknown", day: null };
  return { status: dayDistance(day, asked) === 0 ? "matches" : "differs", day };
}
