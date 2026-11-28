import { describe, expect, it } from "vitest";
import { animatesTable, classifyCommandIntent, isClearUpload } from "./command-intent";

/** D-160: one command, one workflow. The user's own examples (2026-11-28), Hinglish and English, in the document assistant (strict). */
describe("command intent (D-160)", () => {
  it.each([
    "Ek document upload kar do.",
    "Aaj Sharma General Store ka invoice upload karo.",
    "Retailer ka document upload kar do.",
    "Invoice upload karna hai.",
    "Document upload kar do.",
    "Kal Verma Kirana Store ka invoice upload karo.",
    "Upload today's invoice for Sharma General Store",
    "Upload the retailer invoice from my computer",
  ])("%s → DOCUMENT_UPLOAD (no table animation)", (said) => {
    expect(classifyCommandIntent(said, { strict: true })).toBe("DOCUMENT_UPLOAD");
    expect(animatesTable(classifyCommandIntent(said, { strict: true }))).toBe(false);
  });

  it.each(["Sharma General Store ka invoice dhoondo", "Find yesterday's invoice for Gupta Traders"])("%s → DOCUMENT_SEARCH", (said) => {
    expect(classifyCommandIntent(said, { strict: true })).toBe("DOCUMENT_SEARCH");
  });

  it.each([
    "Maggi ki quantity 6 box kar do.",
    "Change the quantity of Maggi to 10.",
    "Surf Excel ka order 5 packet kar do.",
    "Tata Salt ka rate 25 kar do",
    "Parle-G hata do",
    "is invoice mein Maggi add karo 5 packet",
  ])("%s → PRODUCT_UPDATE (the table animation stays)", (said) => {
    expect(classifyCommandIntent(said, { strict: true })).toBe("PRODUCT_UPDATE");
    expect(animatesTable(classifyCommandIntent(said, { strict: true }))).toBe(true);
  });

  it("the word 'document' alone is never a product, and other commands keep the table as before", () => {
    expect(classifyCommandIntent("document", { strict: true })).toBe("OTHER_SUPPORTED_COMMAND");
    expect(classifyCommandIntent("Show the lines that need review", { strict: true })).toBe("OTHER_SUPPORTED_COMMAND");
    expect(classifyCommandIntent("undo", { strict: true })).toBe("OTHER_SUPPORTED_COMMAND");
    expect(animatesTable(null)).toBe(false);
  });
});

/** D-161: clear enough to start the hand-off as soon as the words are known; anything unclear waits for the server. */
describe("clear uploads (D-161)", () => {
  const HINGLISH = ["Ek document upload kar do.", "Aaj Sharma General Store ka invoice upload karo.", "Retailer ka document upload karna hai.", "Kal Verma Kirana Store ka invoice upload karo.", "Gupta Traders ka bill upload kar do."];
  const ENGLISH = ["Upload a document", "Upload today's invoice for Sharma General Store", "Upload the retailer invoice from my computer", "Upload yesterday's invoice for Verma Kirana Store", "Please upload the order slip"];
  it.each([...HINGLISH, ...ENGLISH])("%s → clear DOCUMENT_UPLOAD", (said) => {
    expect(classifyCommandIntent(said, { strict: true })).toBe("DOCUMENT_UPLOAD");
    expect(isClearUpload(said, { strict: true })).toBe(true);
  });
  it("'Invoice upload karna hai' is a retailer invoice upload for the server too, so it starts early", () => expect(isClearUpload("Invoice upload karna hai.", { strict: true })).toBe(true));
  it.each(["Sharma General Store ka invoice dhoondo", "Supplier invoice upload karo", "Payment receipt upload karo", "Maggi ki quantity 6 box kar do.", "WhatsApp se invoice upload karo"])("%s → not started early (the server answers or asks)", (said) => {
    expect(isClearUpload(said, { strict: true })).toBe(false);
  });
});
