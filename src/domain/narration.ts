import type { FailureReason, ProgressEvent, ReadFound } from "./progress-events";

/**
 * Narration (D-125, voice agent V2): what the assistant says while a document is processed, planned ONLY from the
 * progress events the server built from stored state (D-124). Pure: no audio, no timers.
 *
 *   * Each event is said at most once: the planner takes the events not yet said, and every line it returns names the
 *     events it covers, which the caller then marks as said.
 *   * Small steps are combined into one update: the start and the reading, each section's shop and product checks
 *     ("checking 3 shops and their products together"), consolidation and the save. A single section's check is never
 *     a line of its own.
 *   * What is out of date is not said: once the document is saved, failed or cancelled, only the ending is said (with
 *     the backup reader mentioned if it read the document).
 *   * On Gemini's path, reading, checking, placing and saving are ONE combined update, because they are one save.
 *   * Phrased without a gendered "I" ("kar rahe hain"), like the assistant's other replies.
 *   * Nothing here says a document or an order is approved: saving drafts and approving orders are different things,
 *     and the saved line says so.
 */

export type NarrationLang = "hinglish" | "hi" | "en";

export type NarrationLine =
  | { kind: "start"; ids: string[] }
  | { kind: "waiting"; ids: string[]; retryAt: string; reason: FailureReason }
  | { kind: "retry_reading"; ids: string[] }
  | { kind: "fallback"; ids: string[]; reason: FailureReason }
  | { kind: "read_saving"; ids: string[]; sections: number | null; lines: number | null; found?: ReadFound }
  | { kind: "read"; ids: string[]; sections: number | null; lines: number | null; found?: ReadFound }
  | { kind: "checks"; ids: string[]; sections: number }
  | { kind: "combining"; ids: string[] }
  | { kind: "combined_saving"; ids: string[]; adopted: number; notes: number; lookAlikes: number }
  | { kind: "step_again"; ids: string[] }
  | { kind: "saved"; ids: string[]; retailers: number; lines: number; needsAttention: number; drafts: number | null; fallback: boolean; lookAlikes: number; found?: ReadFound }
  | { kind: "failed"; ids: string[]; reason: FailureReason; canRetry: boolean }
  | { kind: "cancelled"; ids: string[] };

/** At most this many lines per plan: a burst of events becomes a short update, never a list. */
export const MAX_LINES = 2;

export function planNarration(events: readonly ProgressEvent[], said: ReadonlySet<string>): NarrationLine[] {
  const fresh = events.filter((e) => !said.has(e.id));
  if (fresh.length === 0) return [];
  const all = fresh.map((e) => e.id);
  const of = <K extends ProgressEvent["kind"]>(kind: K) => fresh.filter((e) => e.kind === kind) as Extract<ProgressEvent, { kind: K }>[];
  const lookAlikes = events.filter((e) => e.kind === "retailer_checked" && e.outcome === "look_alike").length;

  // An ending replaces everything before it that was not said yet.
  const end = fresh.find((e) => e.kind === "saved" || e.kind === "failed" || e.kind === "cancelled");
  if (end) {
    const lines: NarrationLine[] = [];
    if (end.kind === "saved") {
      // What was found is said with the ending when it was not said on its own yet (a reading done within seconds).
      const unsaidRead = of("document_read").find((e) => e.found?.retailers.length);
      lines.push({ kind: "saved", ids: all, retailers: end.retailers, lines: end.lines, needsAttention: end.needsAttention, drafts: end.draftsSaved, fallback: end.reader === "fallback", lookAlikes, ...(unsaidRead?.found ? { found: unsaidRead.found } : {}) });
    } else if (end.kind === "failed") lines.push({ kind: "failed", ids: all, reason: end.reason, canRetry: end.canRetry });
    else lines.push({ kind: "cancelled", ids: all });
    return lines;
  }

  const lines: NarrationLine[] = [];
  const used = new Set<string>();
  const take = (ids: string[]) => ids.forEach((id) => used.add(id));
  const ids = (list: ProgressEvent[]) => list.map((e) => e.id);

  const fallback = of("fallback_started")[0];
  const fallbackRead = of("reading_started").find((e) => e.reader === "fallback");
  if (fallback) {
    const covered = ids([fallback, ...(fallbackRead ? [fallbackRead] : []), ...of("step_retrying").filter((e) => e.what === "reading")]);
    lines.push({ kind: "fallback", ids: covered, reason: fallback.reason });
    take(covered);
  }
  const waiting = of("reading_waiting")[0];
  if (waiting) {
    lines.push({ kind: "waiting", ids: [waiting.id], retryAt: waiting.retryAt, reason: waiting.reason });
    take([waiting.id]);
  }
  const retry = of("reading_started").find((e) => e.retry && !used.has(e.id));
  if (retry) {
    lines.push({ kind: "retry_reading", ids: [retry.id] });
    take([retry.id]);
  }

  const read = of("document_read")[0];
  const saving = of("saving")[0];
  if (read && (!saving || !saving.combined)) {
    lines.push({ kind: "read", ids: [read.id], sections: read.sections, lines: read.lines, found: read.found });
    take([read.id]);
  } else if (saving?.combined) {
    // Gemini's path: the read and the one save that places, checks and saves, as one update.
    const covered = ids([...(read ? [read] : []), saving]);
    lines.push({ kind: "read_saving", ids: covered, sections: read?.sections ?? null, lines: read?.lines ?? null, found: read?.found });
    take(covered);
  }

  const checksStarted = of("checks_started")[0];
  const checks = [...of("retailer_checked"), ...of("products_checked")];
  if (checksStarted) {
    const covered = ids([checksStarted, ...checks]);
    lines.push({ kind: "checks", ids: covered, sections: checksStarted.sections });
    take(covered);
  } // else: one section's check is never a line of its own (covered below)

  const combined = of("consolidated")[0];
  const combining = of("consolidation_started")[0];
  // Saving after the checks is said with "combined" (D-131 review: a save event arriving on its own, after the combined
  // update was said, is not said again).
  if (combined) {
    const covered = ids([...(combining ? [combining] : []), ...(combined ? [combined] : []), ...(saving && !saving.combined ? [saving] : [])]);
    lines.push({ kind: "combined_saving", ids: covered, adopted: combined?.adopted ?? 0, notes: combined?.notes ?? 0, lookAlikes });
    take(covered);
  } else if (combining) {
    lines.push({ kind: "combining", ids: [combining.id] });
    take([combining.id]);
  }

  const again = of("step_retrying").filter((e) => !used.has(e.id));
  if (again.length && lines.length === 0) {
    lines.push({ kind: "step_again", ids: ids(again) });
    take(ids(again));
  }

  // The start: said only when nothing more recent is (a page opened mid-way starts with where it is now).
  const startIds = ids([...of("received"), ...of("reading_started").filter((e) => !e.retry && e.reader === "primary")]);
  if (lines.length === 0 && startIds.length) lines.push({ kind: "start", ids: startIds });

  // Everything not worth a line of its own is covered by the plan's last line, so it is never said later out of date.
  const inLines = new Set(lines.flatMap((l) => l.ids));
  const rest = all.filter((id) => !inLines.has(id));
  const out = lines.slice(-MAX_LINES);
  if (out.length) out[out.length - 1] = { ...out[out.length - 1], ids: [...out[out.length - 1].ids, ...rest, ...lines.slice(0, -MAX_LINES).flatMap((l) => l.ids)] } as NarrationLine;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Wording. Several phrasings per line, chosen by the line's own ids (so the same update reads the same on every render),
// built from the line's facts only.

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "A, B and C" (or "A, B aur C"). */
const joined = (names: string[], and: string) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} ${and} ${names[names.length - 1]}`);

/**
 * The retailer and products the reading found, by name, from the document_read event (never invented): "I found
 * Sharma General Store, with 3 products: Parle-G Biscuits, Tata Salt and Maggi Noodles."
 */
function foundText(line: { sections: number | null; lines: number | null; found?: ReadFound }, lang: NarrationLang): string {
  const f = line.found!;
  const shops = line.sections ?? f.retailers.length;
  const total = line.lines ?? f.products.length;
  const more = (shown: number, all: number, en: string, hi: string, hinglish: string) => (all > shown ? (lang === "en" ? en : lang === "hi" ? hi : hinglish).replace("{n}", String(all - shown)) : "");
  const shopNames = joined(f.retailers, lang === "en" ? "and" : lang === "hi" ? "और" : "aur") + more(f.retailers.length, shops, " and {n} more", " और {n} और", " aur {n} aur");
  const products = f.products.length ? joined(f.products, lang === "en" ? "and" : lang === "hi" ? "और" : "aur") + more(f.products.length, total, " and {n} more", " और {n} और", " aur {n} aur") : "";
  if (lang === "en") return `I found ${shopNames}${products ? `, with ${plural(total, "product", "products")}: ${products}` : ""}. `;
  if (lang === "hi") return `मुझे ${shopNames} मिला${products ? `, ${total} प्रोडक्ट के साथ: ${products}` : ""}। `;
  return `Mujhe ${shopNames} mila${products ? `, ${total} products ke saath: ${products}` : ""}. `;
}
const pick = (key: string, options: string[]) => {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return options[h % options.length];
};
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

const REASON: Record<NarrationLang, Record<FailureReason, string>> = {
  hinglish: { busy: "abhi bahut busy hai", quota: "aaj ki limit poori kar chuka hai", not_readable: "is file ko theek se nahi padh paaya", not_a_sales_document: "ise sales slip nahi maan raha", limits: "aaj ki reading limit tak pahunch gaye hain", interrupted: "beech mein ruk gaya", other: "kisi wajah se ruk gaya" },
  hi: { busy: "अभी बहुत व्यस्त है", quota: "आज की सीमा पूरी कर चुका है", not_readable: "इस फ़ाइल को ठीक से नहीं पढ़ पाया", not_a_sales_document: "इसे सेल्स स्लिप नहीं मान रहा", limits: "आज की रीडिंग सीमा तक पहुँच गए हैं", interrupted: "बीच में रुक गया", other: "किसी वजह से रुक गया" },
  en: { busy: "is very busy right now", quota: "has used up today's limit", not_readable: "couldn't read this file properly", not_a_sales_document: "doesn't see this as a sales slip", limits: "has reached today's reading limit", interrupted: "was interrupted", other: "stopped for a reason I couldn't confirm" },
};

/** The saved line without what was found (shared by the ending with and without names). */
function savedText(line: Extract<NarrationLine, { kind: "saved" }>, lang: NarrationLang): string {
  const h = lang === "hi";
  const en = lang === "en";
  const drafts = line.drafts ?? line.retailers;
  const attention = line.needsAttention;
  const by = line.fallback ? (en ? " I read this one another way, so please check every value." : h ? " इसे दूसरे तरीके से पढ़ा है, इसलिए हर वैल्यू जाँच लीजिए।" : " Ise doosre tareeke se padha hai, isliye har value check kar lijiye.") : "";
  if (en) return `${line.drafts !== null ? `Your ${plural(drafts, "draft order is", "draft orders are")} saved` : `Saved: ${plural(line.retailers, "shop", "shops")} and ${plural(line.lines, "line", "lines")}`}. ${attention ? `${plural(attention, "detail needs", "details need")} your attention.` : "Everything needed was found."} You can review before approving.${by}`;
  if (h) return `${line.drafts !== null ? `आपके ${drafts} ड्राफ़्ट ऑर्डर सेव हो गए हैं` : `सेव हो गया: ${line.retailers} दुकानें और ${line.lines} लाइनें`}। ${attention ? `${attention === 1 ? "1 बात" : `${attention} बातों`} पर आपका ध्यान चाहिए।` : "ज़रूरी सब कुछ मिल गया।"} मंज़ूरी से पहले आप इन्हें देख सकते हैं।${by}`;
  return `${line.drafts !== null ? `Aapke ${drafts} draft orders save ho gaye hain` : `Save ho gaya: ${line.retailers} dukaan aur ${line.lines} lines`}. ${attention ? `${attention === 1 ? "1 cheez" : `${attention} cheezon`} par aapka dhyaan chahiye.` : "Zaroori sab kuch mil gaya."} Approve karne se pehle aap inhe review kar sakte hain.${by}`;
}

export function narrationText(line: NarrationLine, lang: NarrationLang): string {
  const key = line.ids.join("|");
  const h = lang === "hi";
  const en = lang === "en";
  switch (line.kind) {
    case "start":
      return en
        ? pick(key, ["Got your document. I'm starting to read the sales details now.", "Your document is in. I'm reading the items and quantities now."])
        : h
          ? pick(key, ["आपका डॉक्यूमेंट मिल गया। अब बिक्री की जानकारी पढ़ रहे हैं।", "डॉक्यूमेंट आ गया है। आइटम और मात्रा पढ़ रहे हैं, एक पल दीजिए।"])
          : pick(key, ["Aapka document mil gaya. Sales ki details padhna shuru kar rahe hain.", "Document aa gaya hai. Items aur quantity padh rahe hain, ek moment dijiye."]);
    case "waiting":
      return en
        ? `The reader ${REASON.en[line.reason]}. I'll try again at ${time(line.retryAt)}, and if it's still busy I'll read it another way.`
        : h
          ? `रीडर ${REASON.hi[line.reason]}। ${time(line.retryAt)} पर फिर कोशिश करेंगे, और तब भी व्यस्त हुआ तो दूसरे तरीके से पढ़ेंगे।`
          : `Reader ${REASON.hinglish[line.reason]}. ${time(line.retryAt)} par phir try karenge, aur tab bhi busy hua to doosre tareeke se padhenge.`;
    case "retry_reading":
      return en ? "Trying the reader again now." : h ? "अब रीडर से फिर कोशिश कर रहे हैं।" : "Ab reader se phir try kar rahe hain.";
    case "fallback":
      return en
        ? `The main reader ${REASON.en[line.reason]}, so I'm reading your slip another way. You'll check every value before you approve anything.`
        : h
          ? `मुख्य रीडर ${REASON.hi[line.reason]}, इसलिए आपकी स्लिप दूसरे तरीके से पढ़ रहे हैं। मंज़ूरी से पहले आप हर वैल्यू जाँचेंगे।`
          : `Mukhya reader ${REASON.hinglish[line.reason]}, isliye aapki slip doosre tareeke se padh rahe hain. Approve karne se pehle aap har value check karenge.`;
    case "read_saving": {
      const found = line.found && line.found.retailers.length ? foundText(line, lang) : line.sections !== null ? (en ? `I found ${plural(line.sections, "shop", "shops")} and ${plural(line.lines ?? 0, "line", "lines")}. ` : h ? `${line.sections} दुकानें और ${line.lines ?? 0} लाइनें मिलीं। ` : `${line.sections} dukaan aur ${line.lines ?? 0} lines mili hain. `) : "";
      return en
        ? `${found}Now I'm matching the shops and products with your records and saving them as drafts.`
        : h
          ? `${found}अब दुकानें और प्रोडक्ट आपके रिकॉर्ड से मिलाकर ड्राफ़्ट के रूप में सेव कर रहे हैं।`
          : `${found}Ab dukaan aur products aapke records se mila ke draft ke roop mein save kar rahe hain.`;
    }
    case "read":
      if (line.found && line.found.retailers.length) return foundText(line, lang).trim();
      return line.sections === null
        ? en ? "I've read the slip." : h ? "स्लिप पढ़ ली है।" : "Slip padh li hai."
        : en ? `I've read ${plural(line.sections, "shop section", "shop sections")} with ${plural(line.lines ?? 0, "line", "lines")}.` : h ? `${line.sections} दुकानों के हिस्से और ${line.lines ?? 0} लाइनें पढ़ ली हैं।` : `${line.sections} dukaanon ke section aur ${line.lines ?? 0} lines padh li hain.`;
    case "checks":
      return en
        ? pick(key, [`I'm checking ${line.sections === 1 ? "the shop" : `${line.sections} shops`} against your retailer records, and their products against your product list, at the same time.`, `Now matching ${line.sections === 1 ? "the shop name" : `${line.sections} shop names`} with your retailers, and the products with your list, together.`])
        : h
          ? `${line.sections === 1 ? "दुकान" : `${line.sections} दुकानें`} आपके रिटेलर रिकॉर्ड से और प्रोडक्ट आपकी लिस्ट से, साथ-साथ मिला रहे हैं।`
          : pick(key, [`${line.sections === 1 ? "Dukaan" : `${line.sections} dukaanein`} aapke retailer records se aur products aapki list se, saath-saath mila rahe hain.`, `Ab ${line.sections === 1 ? "dukaan ka naam" : `${line.sections} dukaanon ke naam`} aapke retailers se aur products aapki list se check kar rahe hain.`]);
    case "combining":
      return en ? "Both checks are done. I'm bringing the results together." : h ? "दोनों जाँचें पूरी हो गईं। अब नतीजे एक साथ कर रहे हैं।" : "Dono checks ho gaye. Ab results ek saath kar rahe hain.";
    case "combined_saving": {
      const flag = line.notes > 0; // the notes include every look-alike consolidation pointed out
      return en
        ? `Checks combined${flag ? `, and I've marked ${plural(line.notes, "thing", "things")} for you to look at` : ""}. Saving the drafts now.`
        : h
          ? `जाँचें एक साथ हो गईं${flag ? `, और ${line.notes} बातें आपके देखने के लिए चिह्नित की हैं` : ""}। अब ड्राफ़्ट सेव कर रहे हैं।`
          : `Checks ek saath ho gaye${flag ? `, aur ${line.notes === 1 ? "1 cheez" : `${line.notes} cheezein`} aapke dekhne ke liye mark ki ${line.notes === 1 ? "hai" : "hain"}` : ""}. Ab drafts save kar rahe hain.`;
    }
    case "step_again":
      return en ? "One step was interrupted, so I'm doing it again. Nothing is lost." : h ? "एक कदम बीच में रुक गया था, उसे फिर कर रहे हैं। कुछ खोया नहीं है।" : "Ek step beech mein ruk gaya tha, use phir kar rahe hain. Kuch khoya nahi hai.";
    case "saved": {
      const said = line.found ? foundText({ sections: line.retailers, lines: line.lines, found: line.found }, lang) : "";
      return said + savedText(line, lang);
    }
    case "failed":
      return en
        ? `I couldn't finish this one: the reader ${REASON.en[line.reason]}. Nothing was saved.${line.canRetry ? " You can retry, or enter the order yourself." : ""}`
        : h
          ? `यह पूरा नहीं हो पाया: रीडर ${REASON.hi[line.reason]}। कुछ सेव नहीं हुआ।${line.canRetry ? " आप फिर कोशिश कर सकते हैं, या ऑर्डर खुद भर सकते हैं।" : ""}`
          : `Ye poora nahi ho paaya: reader ${REASON.hinglish[line.reason]}. Kuch save nahi hua.${line.canRetry ? " Aap phir try kar sakte hain, ya order khud bhar sakte hain." : ""}`;
    case "cancelled":
      return en ? "This upload was cancelled. Nothing was saved from it." : h ? "यह अपलोड रद्द कर दिया गया। इससे कुछ सेव नहीं हुआ।" : "Ye upload cancel ho gaya. Isse kuch save nahi hua.";
  }
}

/** The narration's language from the assistant's last reply language (D-082); Hinglish by default (D-076). */
export function narrationLang(reply: string | null | undefined): NarrationLang {
  return reply === "en" ? "en" : reply === "hi" ? "hi" : "hinglish";
}

/**
 * Said once when the Retailer page is opened for a file that was already stored (D-149, 2026-11-16): the same words
 * as the page's notice, in the narration's language. Nothing was read again; no job was created.
 */
export function existingDocumentNotice(reason: "duplicate" | "lost_answer", lang: NarrationLang): string {
  if (reason === "duplicate") {
    if (lang === "en") return "This file was uploaded before, so I did not read it or add it again. This is that document.";
    if (lang === "hi") return "यह फ़ाइल पहले ही अपलोड हो चुकी है, इसलिए मैंने इसे दोबारा नहीं पढ़ा। यह वही दस्तावेज़ है।";
    return "Yeh file pehle hi upload ho chuki hai, isliye maine ise dobara nahi padha. Yeh wahi document hai.";
  }
  if (lang === "en") return "Your earlier upload had already arrived, so nothing was uploaded twice. This is that document.";
  if (lang === "hi") return "आपका पिछला अपलोड पहले ही पहुँच गया था, इसलिए कुछ भी दो बार अपलोड नहीं हुआ। यह वही दस्तावेज़ है।";
  return "Aapka pichhla upload pehle hi pahunch gaya tha, isliye kuch bhi do baar upload nahi hua. Yeh wahi document hai.";
}

