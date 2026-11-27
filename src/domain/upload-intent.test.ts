import { describe, expect, it } from "vitest";
import { UPLOADABLE_TYPES, parseUploadIntent } from "./upload-intent";

/** D-152: deterministic recognition of voice upload commands. */
const type = (text: string) => {
  const r = parseUploadIntent(text);
  return r?.kind === "upload" ? r.documentType : r?.kind ?? null;
};

describe("upload commands (D-152)", () => {
  it.each([
    "Mere computer se retailer invoice upload karo.",
    "Mere computer se retailer ka invoice upload karo.",
    "mere computer se retailer ka invoice upload kar do",
    "Retailer ka bill computer se upload karna hai",
    "laptop se dukaan ka invoice upload karo",
    "Upload a retailer invoice from my computer.",
    "Please upload the retailer's invoice from my laptop",
    "मेरे कंप्यूटर से रिटेलर इनवॉइस अपलोड करो",
    "कंप्यूटर से दुकानदार का बिल अपलोड करें",
  ])("retailer invoice: %s", (text) => {
    expect(parseUploadIntent(text)).toEqual({ kind: "upload", documentType: "retailer_invoice", source: "local_computer", mode: "upload", retailer: null, folder: null, showOptions: false });
  });

  it.each(["Retailer order slip upload karni hai.", "computer se order slip upload karo", "Retailer ki parchi upload karo", "Upload an order slip from my computer", "रिटेलर की ऑर्डर स्लिप अपलोड करनी है", "पर्ची अपलोड करो"])(
    "retailer order slip: %s",
    (text) => expect(type(text)).toBe("retailer_order_slip"),
  );

  it("never confuses the four types", () => {
    expect(type("Computer se payment invoice select karo.")).toBe("payment_invoice");
    expect(type("bhugtan ka bill upload karo")).toBe("payment_invoice");
    expect(type("product invoice computer se upload karo")).toBe("product_invoice");
    expect(type("company ka maal ka invoice upload karo")).toBe("product_invoice");
    expect(type("upload the retailer invoice")).toBe("retailer_invoice");
    expect(type("upload the order slip")).toBe("retailer_order_slip");
    // Only the retailer's sales documents go into the reading workflow.
    expect([...UPLOADABLE_TYPES].sort()).toEqual(["retailer_invoice", "retailer_order_slip"]);
  });

  it("an invoice of no other kind is a retailer invoice (the only invoices this workflow reads); only 'a document' is asked about", () => {
    expect(parseUploadIntent("Invoice upload karo")).toMatchObject({ kind: "upload", documentType: "retailer_invoice" });
    expect(parseUploadIntent("upload a bill from my computer")).toMatchObject({ kind: "upload", documentType: "retailer_invoice" });
    expect(parseUploadIntent("computer se document upload karo")).toMatchObject({ kind: "clarify", reason: "type_missing", options: ["retailer_invoice", "retailer_order_slip"] });
  });

  it("contradictory types are asked about, never guessed", () => {
    expect(parseUploadIntent("retailer ka payment invoice upload karo")).toMatchObject({ kind: "clarify", reason: "type_conflict", options: expect.arrayContaining(["payment_invoice", "retailer_invoice"]) });
  });

  it("a source other than this computer is refused", () => {
    expect(parseUploadIntent("WhatsApp se retailer invoice upload karo")).toEqual({ kind: "unsupported_source", source: "whatsapp" });
    expect(parseUploadIntent("upload the retailer invoice from my email")).toMatchObject({ kind: "unsupported_source", source: "email" });
  });

  it("everything else is left to the existing interpreter", () => {
    for (const text of ["upload a document", "Go to the upload page", "Maggi 10 add karo", "Raju store mein Colgate 32 kar do", "show me the documents that need review", "Aaj ke documents process karo", "invoice kitne hain", ""]) {
      expect(parseUploadIntent(text), text).toBeNull();
    }
  });

  // D-153: finding as well as uploading, and the commands of the discovery decision.
  it.each([
    ["Aaj ka retailer invoice upload kar do.", "retailer_invoice", "upload"],
    ["Kal ka payment invoice dhoondo.", "payment_invoice", "find"],
    ["Mere computer se payment invoice dhoondo.", "payment_invoice", "find"],
    ["Mere computer mein retailer invoice search karo.", "retailer_invoice", "find"],
    ["Today's retailer invoice upload karo.", "retailer_invoice", "upload"],
    ["Find the payment invoice from yesterday.", "payment_invoice", "find"],
    ["Kal ke retailer orders upload karo.", "retailer_order_slip", "upload"],
    ["रिटेलर इनवॉइस ढूंढो", "retailer_invoice", "find"],
    ["retailer invoice dhoondh ke upload karo", "retailer_invoice", "upload"],
  ])("%s → %s (%s)", (text, documentType, mode) => {
    expect(parseUploadIntent(text)).toMatchObject({ kind: "upload", documentType, mode });
  });

  it("finding needs a document word too: other find commands are left alone", () => {
    for (const text of ["find Raju General Store", "search Maggi", "orders dikhao", "show the orders for Raju"]) expect(parseUploadIntent(text), text).toBeNull();
  });

  // D-153, retailer invoices: the retailer and the folder said, in Hinglish, Hindi and English.
  it.each([
    ["Aaj ka retailer invoice upload karo.", null, null, "upload"],
    ["Aaj ka Sharma General Store ka invoice upload karo.", "sharma general store", null, "upload"],
    ["Kal ka Gupta Traders ka retailer invoice dhoondo.", "gupta traders", null, "find"],
    ["Mere computer mein aaj ke retailer invoices search karo.", null, null, "find"],
    ["Download folder mein jo retailer invoice hai, use upload karo.", null, "downloads", "upload"],
    ["Documents folder se Raju Kirana ka invoice upload karo", "raju kirana", "documents", "upload"],
    ["Upload Sharma General Store's invoice from today", "sharma general store", null, "upload"],
    ["Find the retailer invoice of Gupta Traders from yesterday", "gupta traders", null, "find"],
    ["आज का शर्मा जनरल स्टोर का इनवॉइस अपलोड करो", "शर्मा जनरल स्टोर", null, "upload"],
  ])("%s → retailer %s, folder %s", (text, retailer, folder, mode) => {
    expect(parseUploadIntent(text)).toMatchObject({ kind: "upload", documentType: "retailer_invoice", retailer, folder, mode });
  });

  // Real Chrome + Gnani transcripts (2026-11-27) and the five commands of the browser test.
  it.each([
    ["koi bhi ek invoice upload kar do.", { documentType: "retailer_invoice", retailer: null, mode: "upload" }],
    ["Retail invoice, koi bhi ek retail invoice ka upload kar do.", { documentType: "retailer_invoice", retailer: null, mode: "upload" }],
    ["Aaj ka Sharma General Store ka invoice upload karo.", { retailer: "sharma general store", mode: "upload", showOptions: false }],
    ["Kal ka Gupta Traders ka invoice upload karo.", { retailer: "gupta traders", mode: "upload" }],
    ["Aaj ke retailer invoices dhoondo.", { retailer: null, mode: "find" }],
    ["Mujhe Verma Kirana Store ka invoice chahiye.", { retailer: "verma kirana store", mode: "find" }],
    ["Aaj ka invoice dhoondo aur mujhe options dikhao.", { retailer: null, mode: "find", showOptions: true }],
  ])("%s", (text, expected) => {
    expect(parseUploadIntent(text)).toMatchObject({ kind: "upload", documentType: "retailer_invoice", ...expected });
  });

  it("'show' asks to find only with an invoice word: navigation commands stay navigation (full-suite regression, 2026-11-27)", () => {
    for (const text of ["Show the pending orders for Raju General Store.", "show orders", "show documents", "show me the retailers", "Show documents that need review", "orders dikhao"]) expect(parseUploadIntent(text), text).toBeNull();
    expect(parseUploadIntent("aaj ke invoices dikhao")).toMatchObject({ kind: "upload", documentType: "retailer_invoice", mode: "find" });
    expect(parseUploadIntent("show today's retailer invoices")).toMatchObject({ kind: "upload", mode: "find" });
  });

  // D-156: the Voice Assistant commands of the integration brief, and the strict words inside a document.
  it.each([
    ["Aaj ka Sharma General Store ka invoice upload karo.", { retailer: "sharma general store", mode: "upload" }],
    ["Find Sharma General Store's invoice for today.", { retailer: "sharma general store", mode: "find" }],
    ["Raju ka kal wala invoice upload karna hai.", { retailer: "raju", mode: "upload" }],
    ["Mujhe Gupta Traders ka invoice dhoondh kar do.", { retailer: "gupta traders", mode: "find" }],
    ["Aaj ka retail ka invoice upload karto.", { retailer: null, mode: "upload" }],
  ])("%s", (text, expected) => {
    expect(parseUploadIntent(text, { strict: true })).toMatchObject({ kind: "upload", documentType: "retailer_invoice", ...expected });
  });

  it("inside a document (strict), an edit with 'add' or 'daalo' is never taken for an upload", () => {
    for (const text of ["is invoice mein Maggi 10 add karo", "invoice mein Parle-G daal do", "is bill mein Tata Salt 5 add kar do", "select the invoice line for Maggi"]) {
      expect(parseUploadIntent(text, { strict: true }), text).toBeNull();
    }
    expect(parseUploadIntent("is invoice mein Maggi 10 add karo")).not.toBeNull(); // the Documents assistant keeps the broader words
  });

  // D-158: the live Production transcripts ("nothing named Upload" before) and the commands of the brief.
  it.each([
    ["retailer ka ek document upload kar do.", null],
    ["ek document upload kar do retailer ka.", null],
    ["Upload today's retailer invoice.", null],
    ["Aaj ka Sharma General Store ka invoice upload karo.", "sharma general store"],
    ["Upload the invoice for Sharma General Store.", "sharma general store"],
    ["Find and upload today's retailer document.", null],
    ["Upload Sharma General Store's invoice from yesterday.", "sharma general store"],
    ["Upload today's invoice", null],
  ])("%s", (text, retailer) => {
    for (const strict of [false, true]) expect(parseUploadIntent(text, { strict })).toMatchObject({ kind: "upload", documentType: "retailer_invoice", retailer });
  });

  it("not an upload: navigation, and an edit that says 'document mein'", () => {
    for (const strict of [false, true]) {
      expect(parseUploadIntent("Show pending orders for Raju General Store.", { strict })).toBeNull();
      expect(parseUploadIntent("is document mein Maggi 10 add karo", { strict })).toBeNull();
      expect(parseUploadIntent("show documents that need review", { strict })).toBeNull();
      expect(parseUploadIntent("documents dikhao jinko review chahiye", { strict })).toBeNull();
    }
    expect(parseUploadIntent("upload a document")).toBeNull(); // the Documents assistant: still "go to Upload"
    expect(parseUploadIntent("upload a document", { strict: true })).toMatchObject({ kind: "upload", documentType: "retailer_invoice" });
  });
});

