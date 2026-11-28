import { UPLOADABLE_TYPES, parseUploadIntent } from "./upload-intent";

/**
 * D-160 (2026-11-28): which workflow a spoken or typed command belongs to, so that one command starts one workflow and
 * its own animation. Pure, and built on the SAME upload parser the server routes with (`parseUploadIntent`, D-152 …
 * D-158), so the page and the server agree on what is an upload. The server still decides what happens; this only says
 * which animation may play while it does:
 *
 *   * DOCUMENT_UPLOAD / DOCUMENT_SEARCH: the Voice Assistant → Upload Doc hand-off (D-159). The retailer table is never
 *     animated: nothing in it is being edited.
 *   * PRODUCT_UPDATE: the existing table animation (D-088 / D-090) on the line the server names.
 *   * OTHER_SUPPORTED_COMMAND: everything else the interpreter handles (filters, navigation, undo, questions); the table
 *     shows only what the server's answer names, as before.
 *
 * `strict` is the document assistant's rule (D-156): inside a document only a real upload verb is an upload, so "is
 * invoice mein Maggi add karo" stays an edit, while "ek document upload kar do" is an upload.
 */
export type CommandIntent = "DOCUMENT_UPLOAD" | "DOCUMENT_SEARCH" | "PRODUCT_UPDATE" | "OTHER_SUPPORTED_COMMAND";

const norm = (t: string) => t.toLowerCase().normalize("NFC").replace(/[.,!?;:"'“”‘’()]/g, " ").replace(/\s+/g, " ").trim();

// Changing a line: a quantity, unit, rate or scheme word, a number with a unit, or an edit verb.
const FIELD = /\b(?:quantity|qty|quantities|unit|units|rate|price|scheme|discount|daam|dam|matra|maatra)\b|मात्रा|क्वांटिटी|रेट|दाम/u;
const AMOUNT = /\b\d+(?:[.,]\d+)?\s*(?:box|boxes|packet|packets|pkt|pkts|pack|packs|pc|pcs|piece|pieces|case|cases|cs|kg|g|gm|litre|liter|l|ml|dozen|carton|cartons|bottle|bottles|strip|strips)\b|बॉक्स|पैकेट|पीस/u;
const EDIT_VERB = /\b(?:change|set|update|make|increase|decrease|reduce|badha|badhao|ghata|ghatao|kam|zyada|jyada|kar do|kardo|karo|kar dijiye|remove|hata|hatao|delete|add|jodo|move|shift)\b|बदलो|कर दो|करो|हटाओ|जोड़ो/u;

export function classifyCommandIntent(text: string, opts: { strict?: boolean } = {}): CommandIntent {
  const upload = parseUploadIntent(text, opts);
  if (upload) {
    if (upload.kind === "unsupported_source") return "DOCUMENT_UPLOAD"; // answered as an upload ("only from this computer")
    return upload.mode === "find" ? "DOCUMENT_SEARCH" : "DOCUMENT_UPLOAD";
  }
  const t = norm(text);
  if (!t) return "OTHER_SUPPORTED_COMMAND";
  if ((FIELD.test(t) || AMOUNT.test(t) || /\b\d+\b/.test(t)) && EDIT_VERB.test(t)) return "PRODUCT_UPDATE";
  if (/\b(?:remove|hata|hatao|delete|move|shift)\b|हटाओ/u.test(t)) return "PRODUCT_UPDATE";
  return "OTHER_SUPPORTED_COMMAND";
}

/** Whether the retailer table may show the agent working while this command is understood. */
export const animatesTable = (intent: CommandIntent | null): boolean => intent === "PRODUCT_UPDATE" || intent === "OTHER_SUPPORTED_COMMAND";

/**
 * D-161: confident enough to start the Upload Doc hand-off before the server answers: an upload (not a search) of a
 * document type this workflow takes, as the server's own parser reads it. A missing or conflicting type, another source,
 * or a search waits for the server's answer (which asks).
 */
export function isClearUpload(text: string, opts: { strict?: boolean } = {}): boolean {
  const u = parseUploadIntent(text, opts);
  return u?.kind === "upload" && u.mode === "upload" && UPLOADABLE_TYPES.has(u.documentType);
}
