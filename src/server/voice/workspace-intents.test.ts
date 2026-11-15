import { describe, expect, it } from "vitest";
import { RuleBasedInterpreter } from "./offline";
import type { InterpretContext } from "./ports";

/** Navigation and "read this document" intents (D-046), and that existing commands are unchanged. */

const r = new RuleBasedInterpreter();
const none: InterpretContext = { retailers: [], products: [] };
const doc: InterpretContext = { retailers: ["Sharma General Store"], products: [{ name: "Maggi 70g", retailer: "Sharma General Store" }] };

describe("navigation intents", () => {
  it.each([
    ["Show documents that need review", "needs_review"],
    ["show me the documents needing review", "needs_review"],
    ["Open the slips to review", "needs_review"],
    ["list pending documents", "needs_review"],
    ["show documents", "documents"],
    ["show me all documents", "documents"],
    ["open the documents page", "documents"],
    ["go to documents", "documents"],
    ["upload a document", "upload"],
    ["Upload another slip.", "upload"],
    ["go to the upload page", "upload"],
  ])("%s → navigate to %s", async (text, to) => {
    expect(await r.interpret(text, none)).toEqual({ kind: "navigate", to });
  });
});

describe("'read this document' is recognised (offered, never executed by the parser)", () => {
  it.each(["Read this document", "read the slip", "please read it", "read this document now", "extract this document"])("%s", async (text) => {
    expect(await r.interpret(text, none)).toEqual({ kind: "read_document" });
  });
  it.each(["read", "read the quantity for Maggi", "reading glasses"])("not a read request: %s", async (text) => {
    expect((await r.interpret(text, doc)).kind).not.toBe("read_document");
  });
});

describe("existing commands keep their meaning", () => {
  it("questions about the current document stay questions", async () => {
    expect(await r.interpret("what needs review", doc)).toEqual({ kind: "query", query: "needs_review" });
    expect(await r.interpret("show me what information is missing", doc)).toEqual({ kind: "query", query: "missing_info" });
  });
  it("changes, undo, approve and the agent task are unchanged", async () => {
    expect((await r.interpret("change the Maggi quantity for Sharma General Store to 10", doc)).kind).toBe("action");
    expect((await r.interpret("remove Maggi for Sharma General Store", doc)).kind).toBe("action");
    expect(await r.interpret("undo the last change", doc)).toEqual({ kind: "undo" });
    expect(await r.interpret("approve this order", doc)).toEqual({ kind: "approve" });
    expect((await r.interpret("Process today's distributor slips and prepare draft orders for each retailer.", none)).kind).toBe("task");
    expect((await r.interpret("prepare the draft orders", none)).kind).toBe("task");
  });
  it("the agent task in Hinglish / Hindi word order (Production voice test 2026-11-15)", async () => {
    for (const said of ["Aaj ke documents process karo.", "aaj ke documents process kar do", "Documents process kijiye", "aaj ki parchiyan process karo", "draft orders taiyar karo", "आज के डॉक्यूमेंट प्रोसेस करो"]) {
      expect((await r.interpret(said, none)).kind, said).toBe("task");
    }
    for (const notIt of ["kal ke documents process karo", "pichle hafte ke documents process karo", "documents dikhao", "documents ka invoice bhejo"]) {
      expect((await r.interpret(notIt, none)).kind, notIt).not.toBe("task");
    }
  });
  it("financial requests stay out of scope, even with navigation words", async () => {
    expect((await r.interpret("show documents that need review and send the invoices", none)).kind).toBe("unsupported");
  });
  it("adding a product is not mistaken for an upload", async () => {
    expect((await r.interpret("add 5 boxes of Maggi for Sharma General Store", doc)).kind).toBe("action");
  });
});
