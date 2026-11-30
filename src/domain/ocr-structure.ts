import type { ExtractionOutput } from "./extraction";
import type { FieldEvidence } from "./extraction-result";
import { normaliseUnit, parsePlainNumber } from "./fields";

/**
 * The fallback path's structuring (D-122, Phase 5 P5.3, "F2"): OCR text and positions turned into the same
 * `ExtractionOutput` Gemini returns, by deterministic rules. Pure: no I/O, no model, no guessing.
 *
 * The rules are written to be wrong only by leaving things for a person, never by being confidently wrong:
 *   * Lines are rebuilt from the OCR's words: words whose vertical middles line up are one line, read left to right.
 *   * A line with a quantity ("40 pcs", "x 24", "- 10", "40") at its end is a product line; the text before it is the
 *     product name (the slip's own numbering removed). A rate ("@ 12", "Rs 12", "₹12") and a scheme ("2 free",
 *     "10% off", "scheme ...") are taken out first, so their numbers are never read as the quantity.
 *   * A count unit (pcs, box, case, packet, dozen, ...) is trusted. A weight or volume right at the end ("Tata Salt 1kg",
 *     "Sugar 5 kg") is the pack size as often as the quantity, so the quantity is left `unclear` for a person.
 *   * A line without a quantity starts a new retailer section; the next such lines before its first product are the
 *     store's phone (10+ digits) or delivery note ("deliver ...", "by ...", "kal", "tomorrow"); anything else there is
 *     kept as a document note, never dropped and never guessed into a field. Product lines before any section are
 *     unassigned rows.
 *   * Every value keeps the text exactly as read (`raw`) and its evidence (page, box, confidence, text); a value read
 *     with a confidence under the threshold is `unclear` (blocking until a person looks), with what was read kept.
 *   * Nothing here judges whether the file is a sales document (OCR must not overrule that judgement); a page with no
 *     product line at all is reported as unusable instead (`StructureOutcome.ok = false`).
 */

/** Normalised to the page: [left, top, right, bottom], each 0–1. */
export type Box = [number, number, number, number];

export interface OcrWord {
  text: string;
  box: Box;
  /** The OCR's own confidence, 0–1. */
  confidence: number;
}

export interface OcrPage {
  /** 1-based. */
  page: number;
  words: OcrWord[];
}

export interface StructureOptions {
  /** Below this, a value is `unclear`. Provisional until the P5.6 benchmark sets it per provider. */
  minConfidence: number;
}

/** Provisional (no benchmark yet, D-122): high, so the fallback leaves more to a person rather than less. */
export const DEFAULT_OCR_MIN_CONFIDENCE = 0.85;

export type StructureOutcome =
  | { ok: true; output: ExtractionOutput; evidence: FieldEvidence[]; stats: { lines: number; productLines: number; sections: number; unclearFields: number } }
  | { ok: false; reason: "no_text" | "no_product_lines" };

interface Line {
  page: number;
  words: OcrWord[];
}

type Field = ExtractionOutput["unassigned_rows"][number]["product_name"];
type Row = ExtractionOutput["unassigned_rows"][number];
type Group = ExtractionOutput["retailer_groups"][number];

const COUNT_UNITS = new Set(["case", "box", "packet", "piece", "dozen", "carton", "bag", "strip", "bundle"]);
const MEASURE_UNITS = new Set(["kg", "g", "litre", "ml"]);
const LIST_MARKER = /^\s*(?:\(\s*\d{1,3}\s*\)|\d{1,3}\s*[.):\]](?!\d)|[•·▪◦‣*\-–—](?=\s))\s*/u;
const NUMBER = String.raw`(?:\d+(?:\.\d+)?|[०-९]+)`;
const SEPARATOR = /^[-–—:=x×*]$/iu;
/** A whole tail of a line that is a rate: "@ 12", "@ ₹ 12", "Rs 12", "₹12/-". */
const RATE = new RegExp(String.raw`^(?:@\s*(?:rs\.?|₹)?\s*${NUMBER}|(?:rs\.?|₹)\s*${NUMBER})(?:\s*/-)?$`, "iu");
/** A whole tail of a line that is a scheme: "2 free", "10+1 free", "5% off", "(scheme 10+1)". */
const SCHEME = new RegExp(String.raw`^\(?\s*(?:${NUMBER}\s*(?:\+\s*${NUMBER}\s*)?(?:free|फ्री)|${NUMBER}\s*%\s*(?:off|disc\.?|discount)?|scheme\b.*)\s*\)?$`, "iu");
const DELIVERY = /^(?:deliver(?:y|ed)?\b|by\b|before\b|kal\b|aaj\b|tomorrow\b|today\b|urgent\b|delivery\s*:)/iu;
const PHONE = /(?:\+?91[\s-]*)?(?:\d[\s-]*){10,}/u;
/** A document's own title or date line, never a store: "Order list", "Invoice", "Date: 12/11". */
/**
 * A form's label in front of the store's name ("Retailer: Sharma General Store", "Shop name - …", "Dukaan: …"):
 * dropped from the name (the text as read stays in `raw`). Found in the Production fallback test, 2026-11-15.
 */
const NAME_LABEL = /^(?:retailer|shop|store|party|customer|outlet|dukaan|dukan|shop\s*name|store\s*name|retailer\s*name|party\s*name|customer\s*name|bill(?:ed)?\s*to|sold\s*to|ship(?:ped)?\s*to|buyer)\s*(?:name)?\s*[:\-–]\s*/iu;
/** D-163: a printed invoice's own summary lines are never products ("Total 1,250", "GST 18%", "Round off"). */
const SUMMARY = /^(?:sub\s*-?\s*total|grand\s*total|total|net\s*(?:amount|total)|amount\s*(?:due|payable)?|balance|tax|gst|cgst|sgst|igst|vat|round(?:ing)?\s*off|discount\s*total)\b/iu;
/** "Date:", "Dated", "Invoice Date", "Bill Dt." just before a written date (D-163). */
const DATE_LABEL = /(?:^|\s)(?:date[d]?|dt\.?)\s*[:\-]?$/iu;
const DATE_VALUE = /^\d{1,2}[/.-]\d{1,2}[/.-](?:\d{2}|\d{4})[,.;]?$/u;
const TITLE = /^(?:order(?:s|\s+list|\s+form)?|list|invoice|bill|estimate|challan|date|dated|page\s*\d*)\b/iu;

export function structureOcr(pages: readonly OcrPage[], opts: StructureOptions = { minConfidence: DEFAULT_OCR_MIN_CONFIDENCE }): StructureOutcome {
  const lines = pages.flatMap((p) => linesOf(p));
  if (lines.length === 0) return { ok: false, reason: "no_text" };

  const evidence: FieldEvidence[] = [];
  const groups: Group[] = [];
  const unassigned: Row[] = [];
  const notes: string[] = [];
  let productLines = 0;
  let unclearFields = 0;

  const field = (words: OcrWord[], page: number, path: string, value: string | null = null): Field => {
    const text = words.map((w) => w.text).join(" ").trim();
    if (!text) return { status: "missing", value: null, raw: null };
    const confidence = Math.min(...words.map((w) => w.confidence));
    evidence.push({ path, page, box: union(words.map((w) => w.box)), confidence: round(confidence), text: text.slice(0, 500) });
    if (confidence < opts.minConfidence) {
      unclearFields++;
      return { status: "unclear", value: null, raw: text };
    }
    return { status: "present", value: value ?? text, raw: text };
  };
  const missing: Field = { status: "missing", value: null, raw: null };

  // D-163: a printed invoice's table (a header "Item … Qty … Unit … Rate") is read by its columns, so a rate printed
  // after the quantity is never taken for the quantity. The table ends at the first line that is not a row.
  let table: TableColumns | null = null;
  let documentDate: Field | null = null;
  for (const line of lines) {
    // D-163: the document's own date, only where a label says so ("Invoice Date: 30/11/2026"), as written.
    if (!documentDate) {
      const at = line.words.findIndex((w, i) => i > 0 && DATE_VALUE.test(w.text) && DATE_LABEL.test(join(line.words.slice(Math.max(0, i - 3), i))));
      if (at > 0) documentDate = field([line.words[at]], line.page, "/document_date", line.words[at].text.replace(/[^\d/.-]+$/, ""));
    }
    const header = tableHeader(line.words);
    if (header) {
      table = header;
      continue;
    }
    const lineText = join(line.words);
    if (SUMMARY.test(stripMarker(lineText))) {
      table = null;
      notes.push(`Text not placed: ${lineText}`.slice(0, 300));
      continue;
    }
    let product = table ? tableRow(line.words, table) : null;
    if (table && !product) table = null;
    product ??= table ? null : parseProductLine(line.words);
    const current = groups.at(-1);
    if (product) {
      productLines++;
      const rowIndex = current ? current.rows.length : unassigned.length;
      const base = current ? `/retailer_groups/${groups.length - 1}/rows/${rowIndex}` : `/unassigned_rows/${rowIndex}`;
      const name = field(product.name, line.page, `${base}/product_name`, stripMarker(join(product.name)));
      const quantity = product.quantity.length ? field(product.quantity, line.page, `${base}/quantity`, product.quantityValue) : missing;
      const row: Row = {
        product_name: name.status === "present" && !name.value ? missing : name,
        quantity: product.quantityUnclear && quantity.status === "present" ? (unclearFields++, { status: "unclear", value: null, raw: quantity.raw }) : quantity,
        unit: product.unit.length ? field(product.unit, line.page, `${base}/unit`, product.unitValue) : missing,
        selling_rate: product.rate.length ? field(product.rate, line.page, `${base}/selling_rate`, product.rateValue) : missing,
        discount_or_scheme: product.scheme.length ? field(product.scheme, line.page, `${base}/discount_or_scheme`) : missing,
      };
      (current ? current.rows : unassigned).push(row);
      continue;
    }
    const text = join(line.words);
    // Before a section's first product: its phone or delivery note, else something to keep as a note.
    if (current && current.rows.length === 0 && PHONE.test(text) && current.retailer_phone === undefined) {
      current.retailer_phone = field(line.words, line.page, `/retailer_groups/${groups.length - 1}/retailer_phone`);
      continue;
    }
    // "Bill to: Sharma General Store" names the store, though "Bill" alone is a document title (D-163).
    if (!/\p{L}/u.test(text) || (TITLE.test(stripMarker(text)) && !NAME_LABEL.test(stripMarker(text)))) {
      notes.push(`Text not placed: ${text}`.slice(0, 300));
      continue;
    }
    const named = NAME_LABEL.test(stripMarker(text));
    if (current && current.rows.length === 0 && !named) {
      const g = groups.length - 1;
      if (DELIVERY.test(text) && current.delivery_date_or_instructions.status === "missing") {
        current.delivery_date_or_instructions = field(line.words, line.page, `/retailer_groups/${g}/delivery_date_or_instructions`);
        continue;
      }
      if (!looksLikeHeading(text)) {
        notes.push(`Text not placed: ${text}`.slice(0, 300));
        continue;
      }
    }
    const g = groups.length;
    const labelled = text.replace(NAME_LABEL, "").trim();
    groups.push({ retailer_name: field(line.words, line.page, `/retailer_groups/${g}/retailer_name`, labelled && labelled !== text ? labelled : null), delivery_date_or_instructions: missing, rows: [] });
  }

  if (productLines === 0) return { ok: false, reason: "no_product_lines" };
  // A heading with nothing under it was a title or a stray line, not a store: kept as a note, its evidence dropped.
  const kept: Group[] = [];
  const remap = new Map<number, number>();
  groups.forEach((group, i) => {
    if (group.rows.length > 0) {
      remap.set(i, kept.length);
      kept.push(group);
    } else notes.push(`Heading without products: ${group.retailer_name.raw ?? ""}`.slice(0, 300));
  });
  const fixed = evidence.flatMap((e) => {
    const m = /^\/retailer_groups\/(\d+)(\/.*)$/.exec(e.path);
    if (!m) return [e];
    const to = remap.get(Number(m[1]));
    return to === undefined ? [] : [{ ...e, path: `/retailer_groups/${to}${m[2]}` }];
  });
  return {
    ok: true,
    output: { is_sales_document: true, document_type: "order", ...(documentDate ? { document_date: documentDate } : {}), retailer_groups: kept, unassigned_rows: unassigned, document_notes: ["Read by the fallback reader (OCR and fixed rules): check every value.", ...notes].slice(0, 50) },
    evidence: fixed,
    stats: { lines: lines.length, productLines, sections: kept.length, unclearFields },
  };
}

interface ProductParts {
  name: OcrWord[];
  quantity: OcrWord[];
  quantityValue: string | null;
  quantityUnclear: boolean;
  unit: OcrWord[];
  /** The unit as written, canonical (pcs → piece); null when no unit was written. */
  unitValue: string | null;
  rate: OcrWord[];
  rateValue: string | null;
  scheme: OcrWord[];
}

/**
 * A product line, read from its end: rate and scheme first, then "<number> <unit>?" (or "<number><unit>"), with an
 * optional separator before it. Null when the line has no quantity, or nothing before it to be a product name.
 */
export function parseProductLine(words: OcrWord[]): ProductParts | null {
  let rest = [...words];
  /** The longest tail (up to 4 words, never the whole line) that matches `re` in full. */
  const takeTail = (re: RegExp): OcrWord[] => {
    for (let k = Math.min(4, rest.length - 1); k >= 1; k--) {
      const tail = rest.slice(-k);
      if (re.test(join(tail))) {
        rest = rest.slice(0, -k);
        return tail;
      }
    }
    return [];
  };
  const rate = takeTail(RATE);
  const scheme = takeTail(SCHEME);
  if (rest.length < 2) return null;

  // "<number><unit>" in one word, or "<number>" then "<unit>", or "<number>" alone, at the end.
  const last = rest[rest.length - 1];
  const glued = new RegExp(`^(${NUMBER})([\\p{L}/.]+)$`, "u").exec(last.text);
  let quantity: OcrWord[] = [];
  let unit: OcrWord[] = [];
  let unitValue: string | null = null;
  let qtyText: string | null = null;
  let glued_ = false;
  if (glued && normaliseUnit(glued[2])) {
    quantity = [last];
    unit = [last];
    qtyText = glued[1];
    unitValue = normaliseUnit(glued[2]);
    glued_ = true;
    rest = rest.slice(0, -1);
  } else if (rest.length >= 3 && normaliseUnit(last.text) && isNumber(rest[rest.length - 2].text)) {
    quantity = [rest[rest.length - 2]];
    unit = [last];
    qtyText = rest[rest.length - 2].text;
    unitValue = normaliseUnit(last.text);
    rest = rest.slice(0, -2);
  } else if (isNumber(last.text.replace(/^[x×*]/iu, ""))) {
    quantity = [last];
    qtyText = last.text.replace(/^[x×*]/iu, "");
    rest = rest.slice(0, -1);
  } else return null;

  // A separator word ("-", "x", ":") between the name and the quantity is not part of the name.
  while (rest.length && SEPARATOR.test(rest[rest.length - 1].text.trim())) rest = rest.slice(0, -1);
  const name = rest;
  if (!name.length || !/\p{L}/u.test(join(name))) return null;

  // A measure right at the end is a pack size as often as a quantity: a person decides.
  const measure = unitValue !== null && MEASURE_UNITS.has(unitValue);
  const gluedMeasure = glued_ && measure;
  const quantityUnclear = measure && !COUNT_UNITS.has(unitValue!);
  const qty = qtyText === null ? null : parsePlainNumber(qtyText);
  return {
    name,
    quantity,
    quantityValue: qty === null ? null : String(qty),
    quantityUnclear: quantityUnclear || qty === null || qty <= 0,
    // "Tata Salt 1kg": the "kg" is most likely the pack size, so no unit is taken from it.
    unit: gluedMeasure ? [] : unit,
    unitValue: gluedMeasure ? null : unitValue,
    rate,
    rateValue: rate.length ? (() => {
      const m = new RegExp(NUMBER, "u").exec(join(rate));
      const v = m ? parsePlainNumber(m[0]) : null;
      return v === null ? null : String(v);
    })() : null,
    scheme,
  };
}

/** D-163: where a printed invoice's columns start (left edges of the header words), left to right. */
interface TableColumns {
  name: number;
  qty: number;
  unit: number | null;
  rate: number | null;
  /** Every column's start, sorted, to tell which column a word sits in. */
  starts: { key: "name" | "qty" | "unit" | "rate" | "other"; x: number }[];
}
const HEADER_WORDS: Record<string, "name" | "qty" | "unit" | "rate" | "other"> = {
  item: "name", items: "name", product: "name", products: "name", description: "name", particulars: "name", goods: "name",
  qty: "qty", quantity: "qty", qnty: "qty", "qty.": "qty", nos: "qty",
  unit: "unit", units: "unit", uom: "unit", pack: "unit",
  rate: "rate", price: "rate", "unit price": "rate",
  amount: "other", amt: "other", total: "other", value: "other", mrp: "other", hsn: "other", gst: "other", "s.no": "other", sno: "other", no: "other", sr: "other",
};

/** A table's header line: an item column and a quantity column, every word a column label. Null otherwise. */
export function tableHeader(words: OcrWord[]): TableColumns | null {
  if (words.length < 2 || words.length > 12) return null;
  const starts: TableColumns["starts"] = [];
  for (const w of words) {
    const key = HEADER_WORDS[w.text.toLowerCase().replace(/[:.]$/u, "")] ?? HEADER_WORDS[w.text.toLowerCase()];
    if (!key) {
      // A second word of a label ("Item Name", "Unit Price") belongs to the column before it.
      if (starts.length && /^(?:name|names|price|no\.?|details)$/iu.test(w.text)) continue;
      return null;
    }
    if (!starts.some((s) => s.key === key && key !== "other")) starts.push({ key, x: w.box[0] });
  }
  const at = (k: "name" | "qty" | "unit" | "rate") => starts.find((s) => s.key === k)?.x ?? null;
  const name = at("name");
  const qty = at("qty");
  if (name === null || qty === null || qty <= name) return null;
  return { name, qty, unit: at("unit"), rate: at("rate"), starts: [...starts].sort((a, b) => a.x - b.x) };
}

/** A row of the table, read by column. Null when the line has no item text or no number in the quantity column. */
export function tableRow(words: OcrWord[], cols: TableColumns): ProductParts | null {
  // A word belongs to the last column that starts at or before its middle (a hair of slack for right-aligned numbers).
  const slack = 0.02;
  const cell = (key: TableColumns["starts"][number]["key"]) =>
    words.filter((w) => {
      const m = (w.box[0] + w.box[2]) / 2;
      const col = [...cols.starts].reverse().find((s) => s.x - slack <= m) ?? cols.starts[0];
      return col.key === key;
    });
  const name = cell("name");
  const qtyWords = cell("qty");
  const qtyText = join(qtyWords);
  if (!name.length || !/\p{L}/u.test(join(name)) || !isNumber(qtyText)) return null;
  const unitWords = cols.unit === null ? [] : cell("unit");
  const unitText = join(unitWords);
  const unitValue = unitText ? (normaliseUnit(unitText) ?? unitText) : null;
  const rateWords = cols.rate === null ? [] : cell("rate");
  const rateNumber = rateWords.length ? new RegExp(NUMBER, "u").exec(join(rateWords)) : null;
  const qty = parsePlainNumber(qtyText);
  return {
    name,
    quantity: qtyWords,
    quantityValue: qty === null ? null : String(qty),
    quantityUnclear: qty === null || qty <= 0,
    unit: unitWords,
    unitValue,
    rate: rateWords,
    rateValue: rateNumber ? String(parsePlainNumber(rateNumber[0]) ?? "") || null : null,
    scheme: [],
  };
}

/** Words into lines: same page, vertical middles within half a word's height of each other, read left to right. */
export function linesOf(page: OcrPage): Line[] {
  const words = page.words.filter((w) => w.text.trim()).sort((a, b) => mid(a) - mid(b) || a.box[0] - b.box[0]);
  const lines: { words: OcrWord[]; mid: number; height: number }[] = [];
  for (const w of words) {
    const h = w.box[3] - w.box[1];
    const line = lines.find((l) => Math.abs(l.mid - mid(w)) <= Math.min(l.height, h) * 0.5);
    if (line) {
      line.words.push(w);
      line.mid = (line.mid * (line.words.length - 1) + mid(w)) / line.words.length;
    } else lines.push({ words: [w], mid: mid(w), height: h });
  }
  return lines.sort((a, b) => a.mid - b.mid).map((l) => ({ page: page.page, words: l.words.sort((a, b) => a.box[0] - b.box[0]) }));
}

function looksLikeHeading(text: string): boolean {
  return LIST_MARKER.test(text) || /\b(?:store|stores|kirana|general|mart|traders|provision|provisions|enterprises|agency|agencies|bhandar|dukan|shop|supermarket|emporium)\b/iu.test(text) || /:\s*$/.test(text);
}

/**
 * Words back into text. Cloud Vision splits "Parle-G" into "Parle", "-", "G" with touching boxes; a hyphen, slash or
 * apostrophe that touches both neighbours is joined without spaces (Production fallback test 2026-11-15 read
 * "Parle - G Biscuits"). A dash printed with real gaps around it ("Shop - name") keeps its spaces.
 */
const JOINER = /^[-‐‑–/'’]$/u;
const touching = (a: OcrWord, b: OcrWord) => b.box[0] - a.box[2] <= 0.2 * Math.max(a.box[3] - a.box[1], b.box[3] - b.box[1]);
const join = (words: OcrWord[]) =>
  words
    .reduce((text, w, i) => {
      if (i === 0) return w.text;
      const prev = words[i - 1];
      const next = words[i + 1];
      const glueToPrev = (JOINER.test(w.text) && touching(prev, w) && next !== undefined && touching(w, next)) || (JOINER.test(prev.text) && i >= 2 && touching(words[i - 2], prev) && touching(prev, w));
      return glueToPrev ? text + w.text : `${text} ${w.text}`;
    }, "")
    .replace(/\s+/g, " ")
    .trim();
const stripMarker = (s: string) => s.replace(LIST_MARKER, "").trim();
const isNumber = (s: string) => new RegExp(`^${NUMBER}$`, "u").test(s.trim());
const mid = (w: OcrWord) => (w.box[1] + w.box[3]) / 2;
const round = (n: number) => Math.round(n * 1000) / 1000;
function union(boxes: Box[]): Box {
  const b: Box = [Math.min(...boxes.map((x) => x[0])), Math.min(...boxes.map((x) => x[1])), Math.max(...boxes.map((x) => x[2])), Math.max(...boxes.map((x) => x[3]))];
  // A box of zero width or height is not valid evidence: widen it by a hair.
  if (b[2] <= b[0]) b[2] = Math.min(1, b[0] + 0.001);
  if (b[3] <= b[1]) b[3] = Math.min(1, b[1] + 0.001);
  return b;
}
