import { describe, expect, it } from "vitest";
import { parseDocumentDate, type DateRange } from "./document-date";
import { datesIn, documentDateInText, matchCandidates, tokens, type FileFacts, type MatchCriteria } from "./file-match";

/** D-153: deterministic filtering and ranking of shared files, and the day a request is about. */
const TZ = "Asia/Kolkata";
// 27 Nov 2026, 15:00 IST.
const NOW = new Date("2026-11-27T09:30:00.000Z");
const at = (iso: string) => Date.parse(iso);
const TODAY: DateRange = { phrase: "aaj", from: "2026-11-27", to: "2026-11-27", timeZone: TZ, certainty: "exact" };
let n = 0;
const f = (path: string, over: Partial<FileFacts> = {}): FileFacts => ({ id: `F/${path}#${++n}`, name: path.split("/").pop()!, folder: "Downloads", path, size: 200_000, type: "application/pdf", lastModified: at("2026-11-20T10:00:00+05:30"), ...over });
const crit = (over: Partial<MatchCriteria> = {}): MatchCriteria => ({ documentType: "retailer_invoice", date: TODAY, timeZone: TZ, retailerNames: ["Verma Kirana Store", "Raju General Store"], ...over });
const names = (r: ReturnType<typeof matchCandidates>) => r.candidates.map((c) => c.file.name);

describe("the day asked for (D-153)", () => {
  const p = (t: string, now = NOW, tz = TZ) => parseDocumentDate(t, now, tz);
  it("aaj / today / आज, kal / yesterday, parson, explicit dates — in the person's timezone", () => {
    expect(p("Aaj ka retailer invoice upload kar do")).toMatchObject({ kind: "range", range: { from: "2026-11-27", to: "2026-11-27", certainty: "exact" } });
    expect(p("Today's retailer invoice upload karo")).toMatchObject({ range: { from: "2026-11-27" } });
    expect(p("आज का इनवॉइस")).toMatchObject({ range: { from: "2026-11-27" } });
    expect(p("Kal ka payment invoice dhoondo")).toMatchObject({ range: { from: "2026-11-26", certainty: "assumed_past" } });
    expect(p("Find the payment invoice from yesterday")).toMatchObject({ range: { from: "2026-11-26", certainty: "exact" } });
    expect(p("parson ka bill")).toMatchObject({ range: { from: "2026-11-25" } });
    expect(p("27 November ka invoice")).toMatchObject({ range: { from: "2026-11-27" } });
    expect(p("3 dec ka invoice")).toMatchObject({ range: { from: "2025-12-03" } }); // not in the future: last year's
    expect(p("invoice 25/11/2026")).toMatchObject({ range: { from: "2026-11-25" } });
    expect(p("is hafte ke invoices")).toMatchObject({ range: { from: "2026-11-23", to: "2026-11-27" } });
    expect(p("pichhle hafte ka bill")).toMatchObject({ range: { from: "2026-11-16", to: "2026-11-22" } });
    expect(p("retailer invoice upload karo")).toEqual({ kind: "none" });
  });
  it("'kal' with a future word, or 'tomorrow', is asked about, not assumed", () => {
    expect(p("kal ka invoice aayega")).toEqual({ kind: "unclear", phrase: "kal", reason: "future" });
    expect(p("tomorrow's invoice")).toMatchObject({ kind: "unclear" });
  });
  it("the day changes at the person's own midnight", () => {
    // 00:30 IST on 28 Nov is still 27 Nov in UTC.
    expect(p("aaj ka invoice", new Date("2026-11-27T19:00:00Z"))).toMatchObject({ range: { from: "2026-11-28" } });
    expect(p("aaj ka invoice", new Date("2026-11-27T19:00:00Z"), "America/New_York")).toMatchObject({ range: { from: "2026-11-27" } });
    expect(p("aaj ka invoice", NOW, "Not/AZone")).toMatchObject({ range: { timeZone: "Asia/Kolkata" } });
  });
});

describe("dates written in names and text", () => {
  it("day-first, ISO, compact and month names", () => {
    expect(datesIn("Invoice_27-11-2026.pdf")).toEqual(["2026-11-27"]);
    expect(datesIn("inv 2026-11-27 verma")).toEqual(["2026-11-27"]);
    expect(datesIn("bill27112026.pdf")).toEqual(["2026-11-27"]);
    expect(datesIn("Verma 27Nov2026.pdf")).toEqual(["2026-11-27"]);
    expect(datesIn("27.11.26 slip")).toEqual(["2026-11-27"]);
    expect(datesIn("31-02-2026")).toEqual([]);
    expect(tokens("VermaKiranaInvoice27Nov")).toEqual(["verma", "kirana", "invoice", "27", "nov"]);
  });
  it("the document's own date: the one next to 'Invoice Date' first", () => {
    expect(documentDateInText("Order 22/11/2026 … Invoice Date: 27/11/2026 Total ₹2,828")).toBe("2026-11-27");
    expect(documentDateInText("TAX INVOICE Verma Kirana 25-11-2026")).toBe("2026-11-25");
    expect(documentDateInText("no dates here")).toBeNull();
  });
});

describe("matching shared files (D-153)", () => {
  it("one clear match: type words and the asked day in the name; its evidence says which date is which", () => {
    const r = matchCandidates([f("Invoice_Verma_27-11-2026.pdf"), f("holiday.jpg", { type: "image/jpeg" }), f("Invoice_Raju_20-11-2026.pdf")], crit());
    expect(r.decision).toBe("one");
    expect(names(r)).toEqual(["Invoice_Verma_27-11-2026.pdf"]);
    expect(r.candidates[0].labels).toEqual(expect.arrayContaining(["type_words", "retailer_name", "filename_date"]));
    expect(r.candidates[0].labels).not.toContain("modified_date"); // modified 20 Nov: the file's date, shown apart
    expect(r.candidates[0].evidence.modifiedDate).toEqual({ day: "2026-11-20", distance: 7 });
  });

  it("modified today is never proof: such a file is only listed, never 'the' match", () => {
    const r = matchCandidates([f("retailer invoice verma.pdf", { lastModified: at("2026-11-27T11:00:00+05:30") })], crit());
    expect(r.decision).toBe("several");
    expect(r.candidates[0]).toMatchObject({ confidence: expect.not.stringMatching("high"), labels: expect.arrayContaining(["modified_date"]) });
  });

  it("the invoice date inside a PDF's text (read locally) counts as the document's date", () => {
    const r = matchCandidates([f("scan_0042.pdf", { pdf: { title: null, subject: null, keywords: null, created: null, modified: null, text: "TAX INVOICE  Verma Kirana Store  Invoice Date: 27/11/2026" } })], crit());
    expect(r.decision).toBe("one");
    expect(r.candidates[0].labels).toEqual(expect.arrayContaining(["content_type_words", "content_date", "retailer_name"]));
  });

  it("a date in the name or text that is clearly another day counts against the file", () => {
    const r = matchCandidates([f("Invoice_Verma_20-11-2026.pdf", { lastModified: at("2026-11-27T10:00:00+05:30") })], crit());
    expect(r.decision).not.toBe("one");
  });

  it("several that fit equally: all asked about, in a fixed order (score, newest, name)", () => {
    const files = [f("Invoice_Raju_27-11-2026.pdf", { lastModified: at("2026-11-27T09:00:00+05:30") }), f("Invoice_Verma_27-11-2026.pdf", { lastModified: at("2026-11-27T12:00:00+05:30") })];
    const r = matchCandidates(files, crit());
    expect(r.decision).toBe("several");
    expect(names(r)).toEqual(["Invoice_Verma_27-11-2026.pdf", "Invoice_Raju_27-11-2026.pdf"]);
    expect(names(matchCandidates([...files].reverse(), crit()))).toEqual(names(r));
  });

  it("one day off is only a lower-confidence candidate (the one-day allowance)", () => {
    const r = matchCandidates([f("Invoice_Verma_26-11-2026.pdf")], crit());
    expect(r.decision).toBe("several");
    expect(r.candidates[0]).toMatchObject({ confidence: "low", labels: expect.arrayContaining(["near_date"]) });
    expect(matchCandidates([f("Invoice_Verma_24-11-2026.pdf")], crit()).decision).toBe("none");
  });

  it("another type's words: a payment receipt is never a retailer invoice", () => {
    const r = matchCandidates([f("payment_receipt_invoice_27-11-2026.pdf")], crit());
    expect(r.decision).not.toBe("one");
    expect(matchCandidates([f("payment_receipt_27-11-2026.pdf")], crit({ documentType: "payment_invoice" })).decision).toBe("one");
  });

  it("sensitive, hidden, temporary, wrong-type and too-large files are never candidates", () => {
    const r = matchCandidates(
      [
        f("Aadhaar_card_invoice_27-11-2026.pdf"),
        f("bank statement invoice 27-11-2026.pdf"),
        f("PAN card bill 27-11-2026.jpg", { type: "image/jpeg" }),
        f(".secret/invoice_27-11-2026.pdf"),
        f("invoice_27-11-2026.pdf.crdownload"),
        f("invoice_27-11-2026.docx"),
        f("invoice_big_27-11-2026.pdf", { size: 6 * 1024 * 1024 }),
      ],
      crit(),
    );
    expect(r.decision).toBe("none");
    expect(r.excluded).toMatchObject({ sensitive: 3, hidden: 2, type_or_size: 2 });
  });

  it("nothing for the day: none (the page then offers the ordinary file picker)", () => {
    const r = matchCandidates([f("Invoice_Verma_10-11-2026.pdf"), f("photo.png", { type: "image/png" })], crit());
    expect(r).toMatchObject({ decision: "none", candidates: [] });
  });

  it("without a day asked: type words decide, newest first; nothing without type words", () => {
    const r = matchCandidates([f("Invoice_Verma.pdf", { lastModified: 2 }), f("random.pdf", { lastModified: 3 }), f("Retailer Invoice Raju.pdf", { lastModified: 1 })], crit({ date: null }));
    // More retailer-invoice wording ranks higher (priority 3), then the newest.
    expect(names(r)).toEqual(["Retailer Invoice Raju.pdf", "Invoice_Verma.pdf"]);
  });

  it("order slips for 'kal ke retailer orders'", () => {
    const kal = parseDocumentDate("Kal ke retailer orders upload karo", NOW, TZ);
    if (kal.kind !== "range") throw new Error("no range");
    const r = matchCandidates([f("order_slip_raju_26-11-2026.jpg", { type: "image/jpeg" }), f("parchi verma 26-11-2026.png", { type: "image/png" }), f("Invoice_Verma_26-11-2026.pdf")], crit({ documentType: "retailer_order_slip", date: kal.range }));
    expect(r.decision).toBe("several");
    expect(names(r).sort()).toEqual(["order_slip_raju_26-11-2026.jpg", "parchi verma 26-11-2026.png"]);
  });
});

describe("the invoice date, checked after reading (D-153)", () => {
  it("the document's own date against the day asked; no day asked, no check", async () => {
    const { invoiceDateCheck } = await import("./file-match");
    const day = { from: "2026-11-27", to: "2026-11-27" };
    expect(invoiceDateCheck(day, "27/11/2026")).toEqual({ status: "matches", day: "2026-11-27" });
    expect(invoiceDateCheck(day, "24-11-2026")).toEqual({ status: "differs", day: "2026-11-24" });
    expect(invoiceDateCheck(day, null)).toEqual({ status: "unknown", day: null });
    expect(invoiceDateCheck(null, "27/11/2026")).toBeNull();
  });
});

describe("retailer invoices only (D-153, 2026-11-27): retailer first, then date, then wording, then format", () => {
  const sharma = (over: Partial<MatchCriteria> = {}) => crit({ retailer: "Sharma General Store", retailerNames: ["Sharma General Store", "Gupta Traders", "Verma Kirana Store"], ...over });

  it("the retailer named decides: Sharma's invoice of today is the one, Gupta's of today is not", () => {
    const r = matchCandidates([f("Invoice_Gupta_27-11-2026.pdf"), f("Invoice_Sharma_27-11-2026.pdf")], sharma());
    expect(r.decision).toBe("one");
    expect(names(r)).toEqual(["Invoice_Sharma_27-11-2026.pdf"]);
    expect(r.candidates[0].labels).toEqual(expect.arrayContaining(["asked_retailer", "filename_date"]));
  });

  it("the retailer's name in the PDF's text counts as much as in the file name", () => {
    const r = matchCandidates([f("scan_77.pdf", { pdf: { title: null, subject: null, keywords: null, created: null, modified: null, text: "TAX INVOICE  Bill to: Sharma General Store  Invoice Date: 27/11/2026" } })], sharma());
    expect(r.decision).toBe("one");
  });

  it("retailer before date: the asked retailer's invoice one day off outranks another retailer's of the day", () => {
    const r = matchCandidates([f("Invoice_Gupta_27-11-2026.pdf"), f("Invoice_Sharma_26-11-2026.pdf")], sharma());
    expect(r.decision).toBe("several");
    expect(names(r)[0]).toBe("Invoice_Sharma_26-11-2026.pdf");
    expect(r.candidates.find((c) => c.file.name.includes("Gupta"))?.labels).toContain("other_retailer");
  });

  it("no file of the named retailer: never 'the' match; the others are only listed", () => {
    const r = matchCandidates([f("Invoice_Gupta_27-11-2026.pdf")], sharma());
    expect(r.decision).toBe("several");
    expect(r.candidates[0].confidence).not.toBe("high");
  });

  it("an unknown retailer as said still matches the file name", () => {
    const r = matchCandidates([f("Invoice_Bansal_Stores_27-11-2026.pdf")], crit({ retailer: "Bansal Stores", retailerNames: [] }));
    expect(r.decision).toBe("one");
  });

  it("payment receipts, UPI and bank-transfer confirmations, supplier invoices: never offered, counted as unsupported", () => {
    const r = matchCandidates(
      [
        f("Sharma payment receipt 27-11-2026.pdf"),
        f("UPI_Sharma_27-11-2026.png", { type: "image/png" }),
        f("invoice_sharma_27-11-2026.pdf", { pdf: { title: null, subject: null, keywords: null, created: null, modified: null, text: "Payment successful UTR 4321 Sharma General Store 27/11/2026" } }),
        f("Supplier invoice HUL 27-11-2026.pdf"),
        f("Purchase Invoice 27-11-2026.pdf"),
      ],
      sharma(),
    );
    expect(r.decision).toBe("none");
    expect(r.excluded.unsupported_type).toBe(5);
    expect(r.unsupported).toEqual([
      { kind: "payment_receipt", count: 3 },
      { kind: "supplier_invoice", count: 0 + 0 },
    ].filter((u) => u.count > 0));
  });

  it("format last: a PDF is preferred to a photo of the same invoice, all else equal", () => {
    const r = matchCandidates([f("Invoice_Sharma_27-11-2026.jpg", { type: "image/jpeg" }), f("Invoice_Sharma_27-11-2026.pdf")], sharma());
    expect(names(r)[0]).toBe("Invoice_Sharma_27-11-2026.pdf");
  });
});

