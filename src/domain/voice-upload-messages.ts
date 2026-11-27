import type { DateRange } from "./document-date";
import { TYPE_LABEL, type SourceFolder, type UploadDocumentType, type UploadMode } from "./upload-intent";

/**
 * D-152: what the voice agent says at each step of a voice upload, in the conversation's language. Each line is said
 * only when its event really happened — the server issued the action, the person's click opened the picker, the
 * browser reported a cancel or a chosen file, the upload route answered. Reading, retailer and product checks and the
 * ready draft are NOT here: the Retailer page's narration says those from the job's own recorded steps (D-124, D-151).
 */
export type VoiceUploadLang = "en" | "hi" | "hinglish";

export type VoiceUploadEvent =
  | { kind: "select_prompt"; documentType: UploadDocumentType }
  // D-153: local file discovery (all from real browser events: access asked or granted, the search's own result).
  | { kind: "search_started"; documentType: UploadDocumentType; date: DateRange | null; mode: UploadMode; retailer?: string | null; folder?: SourceFolder | null; heardAs?: string | null }
  | { kind: "search_invoices_only" }
  | { kind: "slip_picker" }
  | { kind: "found_unsupported"; kinds: ("payment_receipt" | "supplier_invoice")[] }
  | { kind: "confirmed" }
  | { kind: "date_unclear"; phrase: string }
  | { kind: "need_access" }
  | { kind: "access_denied" }
  | { kind: "no_folder_support" }
  | { kind: "found_one"; documentType: UploadDocumentType; file: string; evidence: string; retailer?: string | null; date?: DateRange | null }
  /** D-156: the person chose one of several: the explicit question before anything is uploaded. */
  | { kind: "confirm_choice"; file: string; retailer?: string | null; date?: DateRange | null }
  | { kind: "found_several"; documentType: UploadDocumentType; count: number }
  | { kind: "found_none"; documentType: UploadDocumentType; date: DateRange | null; files: number; folders: number; truncated: boolean }
  | { kind: "found_not_processed"; documentType: UploadDocumentType; count: number }
  | { kind: "picker_opened"; documentType: UploadDocumentType }
  | { kind: "clarify"; options: UploadDocumentType[] }
  | { kind: "type_not_supported"; documentType: UploadDocumentType }
  | { kind: "source_not_supported"; source: string }
  | { kind: "cancelled" }
  | { kind: "timed_out" }
  | { kind: "invalid_file"; message: string }
  | { kind: "uploaded"; documentType: UploadDocumentType; reading: boolean }
  | { kind: "duplicate" }
  | { kind: "upload_failed"; message: string }
  | { kind: "read_not_started"; message: string };

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (d: string) => `${Number(d.slice(8, 10))} ${MONTH[Number(d.slice(5, 7)) - 1]}`;
/** "today's", "aaj ka", "27 Nov ka" … for the day asked; empty without one. */
function when(r: DateRange | null, lang: VoiceUploadLang): string {
  if (!r) return "";
  const span = r.from === r.to ? day(r.from) : `${day(r.from)}–${day(r.to)}`;
  if (lang === "en") return ` from ${span}${r.certainty === "assumed_past" ? " (I took “kal” as yesterday)" : ""}`;
  if (lang === "hi") return ` (${span}${r.certainty === "assumed_past" ? ", “कल” को बीता हुआ कल माना" : ""})`;
  return ` (${span}${r.certainty === "assumed_past" ? ", “kal” ko beeta hua kal maana" : ""})`;
}

/** " for today", " aaj ka", " (27 Nov)" … for the day asked; empty without one. */
function forDay(r: DateRange | null | undefined, lang: VoiceUploadLang): string {
  if (!r) return "";
  const today = r.phrase === "aaj";
  const yday = r.phrase === "kal" || r.phrase === "yesterday";
  if (lang === "en") return today ? " for today" : yday ? " for yesterday" : ` for ${r.from === r.to ? day(r.from) : `${day(r.from)}–${day(r.to)}`}`;
  if (lang === "hi") return today ? " आज का" : yday ? " कल का" : ` ${day(r.from)} का`;
  return today ? " aaj ka" : yday ? " kal ka" : ` ${day(r.from)} ka`;
}

/** "aaj ke ", "kal ke ", "27 Nov ke ", or nothing (Hinglish, before "retailer invoices"). */
function dayWord(r: DateRange | null): string {
  if (!r) return "";
  if (r.phrase === "aaj") return "aaj ke ";
  if (r.phrase === "kal" || r.phrase === "yesterday") return "kal ke ";
  return `${r.from === r.to ? day(r.from) : `${day(r.from)}–${day(r.to)}`} ke `;
}
const COUNT = ["", "Ek", "Do", "Teen", "Chaar", "Paanch"];
const countWord = (n: number) => COUNT[n] ?? String(n);

const or = (xs: string[], word: string) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${word} ${xs[xs.length - 1]}`);

export function voiceUploadText(e: VoiceUploadEvent, lang: VoiceUploadLang): string {
  const label = (t: UploadDocumentType) => TYPE_LABEL[t][lang];
  switch (e.kind) {
    case "search_started": {
      const place = e.folder ? (lang === "en" ? ` in your ${e.folder === "downloads" ? "Downloads" : "Documents"} folder` : ` ${e.folder === "downloads" ? "Downloads" : "Documents"} folder mein`) : "";
      if (e.retailer) {
        // D-157: a name matched by similar spelling is said as matched AND as heard: never a silent substitution.
        const heard = e.heardAs ? (lang === "en" ? ` (I heard “${e.heardAs}”)` : lang === "hi" ? ` (मैंने “${e.heardAs}” सुना)` : ` (maine “${e.heardAs}” suna)`) : "";
        if (lang === "en") return `I'm searching${place} for ${e.retailer}'s invoice${when(e.date, lang)}${heard}.`;
        if (lang === "hi") return `मैं${place} ${e.retailer} का इनवॉइस${when(e.date, lang)} खोज रहा हूँ${heard}।`;
        return `Main${place} ${e.retailer} ka invoice${when(e.date, lang)} search kar raha hoon${heard}.`;
      }
      if (lang === "en") return `I'm searching${place} for ${e.date ? "the" : ""} retailer invoices${when(e.date, lang)}.`.replace("for  ", "for ");
      if (lang === "hi") return `मैं${place} रिटेलर इनवॉइस${when(e.date, lang)} खोज रहा हूँ।`;
      return `Main${place} ${dayWord(e.date)}retailer invoices search kar raha hoon.`;
    }
    case "date_unclear":
      if (lang === "en") return `Did you mean yesterday or tomorrow by “${e.phrase}”? I can only look for documents you already have. Please say the date.`;
      if (lang === "hi") return `“${e.phrase}” से आपका मतलब बीता हुआ कल है या आने वाला? कृपया तारीख बताइए।`;
      return `“${e.phrase}” se aapka matlab beeta hua kal hai ya aane wala? Date bata dijiye.`;
    case "need_access":
      if (lang === "en") return "To look for it I need access to a folder. Choose Downloads, Documents or another folder; I can only read it, and you can stop sharing at any time.";
      if (lang === "hi") return "ढूँढने के लिए मुझे एक फ़ोल्डर की अनुमति चाहिए। Downloads, Documents या कोई और फ़ोल्डर चुनें; मैं केवल पढ़ सकता हूँ और आप कभी भी शेयर करना बंद कर सकते हैं।";
      return "Dhoondhne ke liye mujhe ek folder ki permission chahiye. Downloads, Documents ya koi aur folder chuniye; main sirf padh sakta hoon, aur aap kabhi bhi sharing band kar sakte hain.";
    case "access_denied":
      if (lang === "en") return "I didn't get access to a folder, so I didn't search. You can choose the file yourself instead.";
      if (lang === "hi") return "फ़ोल्डर की अनुमति नहीं मिली, इसलिए मैंने नहीं ढूँढा। आप फ़ाइल खुद चुन सकते हैं।";
      return "Folder ki permission nahi mili, isliye maine nahi dhoondha. Aap file khud chun sakte hain.";
    case "no_folder_support":
      if (lang === "en") return "This browser can't share folders with the app, so I can't search for it. Please choose the file yourself.";
      if (lang === "hi") return "यह ब्राउज़र फ़ोल्डर शेयर नहीं कर सकता, इसलिए मैं नहीं ढूँढ सकता। कृपया फ़ाइल खुद चुनें।";
      return "Yeh browser folder share nahi kar sakta, isliye main dhoondh nahi sakta. File khud chun lijiye.";
    case "found_one":
      if (lang === "en") return `I found ${e.retailer ? `${e.retailer}'s invoice` : "a retailer invoice"}${forDay(e.date, "en")}: “${e.file}” (${e.evidence}). Do you want me to upload this file?`;
      if (lang === "hi") return `मुझे ${e.retailer ? `${e.retailer} का${forDay(e.date, "hi")} इनवॉइस` : `${forDay(e.date, "hi")} एक रिटेलर इनवॉइस`} मिला है: “${e.file}” (${e.evidence})। क्या मैं इसे अपलोड कर दूँ?`;
      return `Mujhe ${e.retailer ? `${e.retailer} ka${forDay(e.date, "hinglish")} ek invoice` : `${forDay(e.date, "hinglish")} ek retailer invoice`.trim()} mila hai: “${e.file}” (${e.evidence}). Kya main ise upload kar doon?`;
    case "confirm_choice":
      if (lang === "en") return `You chose “${e.file}”${e.retailer ? `, ${e.retailer}'s invoice` : ""}${forDay(e.date, "en")}. Do you want me to upload this file?`;
      if (lang === "hi") return `आपने “${e.file}” चुनी${e.retailer ? ` (${e.retailer} का इनवॉइस)` : ""}। क्या मैं इसे अपलोड कर दूँ?`;
      return `Aapne “${e.file}” chuni${e.retailer ? ` (${e.retailer} ka invoice)` : ""}. Kya main ise upload kar doon?`;
    case "found_several":
      if (e.count === 1) {
        if (lang === "en") return "I found one invoice. Would you like to upload it?";
        if (lang === "hi") return "एक इनवॉइस मिला है। क्या आप इसे अपलोड करना चाहेंगे?";
        return "Ek invoice mila hai. Kya aap ise upload karna chahenge?";
      }
      if (lang === "en") return `I found ${e.count} invoices. Which one would you like to upload?`;
      if (lang === "hi") return `${e.count} इनवॉइस मिले हैं। आप कौन सा अपलोड करना चाहेंगे?`;
      return `${countWord(e.count)} invoices mile hain. Aap kaunsa upload karna chahenge?`;
    case "found_none": {
      const scope = lang === "en" ? `I searched ${e.folders} folder${e.folders === 1 ? "" : "s"}, ${e.files} file${e.files === 1 ? "" : "s"}${e.truncated ? " (only the first ones)" : ""}` : `${e.folders} folder, ${e.files} files dekhe${e.truncated ? " (sirf pehle wale)" : ""}`;
      if (lang === "en") return `I couldn't find a suitable retailer invoice${when(e.date, lang)}. ${scope}. You can choose the file yourself.`;
      if (lang === "hi") return `कोई उपयुक्त रिटेलर इनवॉइस${when(e.date, lang)} नहीं मिला (${scope})। आप फ़ाइल खुद चुन सकते हैं।`;
      return `Koi suitable retailer invoice${when(e.date, lang)} nahi mila (${scope}). Aap file khud chun sakte hain.`;
    }
    case "found_not_processed":
      if (lang === "en") return `I found ${e.count} possible ${label(e.documentType)} file${e.count === 1 ? "" : "s"}. This document type isn't supported for processing yet, so I won't upload it.`;
      if (lang === "hi") return `मुझे ${e.count} संभावित ${label(e.documentType)} फ़ाइल मिली। यह दस्तावेज़ प्रकार अभी प्रोसेस नहीं होता, इसलिए मैं इसे अपलोड नहीं करूँगा।`;
      return `Mujhe ${e.count} possible ${label(e.documentType)} file mili. Yeh document type abhi process nahi hota, isliye main ise upload nahi karunga.`;
    case "select_prompt":
      if (lang === "en") return `Please choose your ${label(e.documentType)}. Press “Choose file” to open your computer's file selector.`;
      if (lang === "hi") return `कृपया अपना ${label(e.documentType)} चुनें। कंप्यूटर की फ़ाइल चुनने के लिए “Choose file” दबाएँ।`;
      return `Apna ${label(e.documentType)} chuniye. Computer ki file chunne ke liye “Choose file” dabaiye.`;
    case "picker_opened":
      if (lang === "en") return `I'm opening the document selector. Please select your ${label(e.documentType)}.`;
      if (lang === "hi") return `मैं दस्तावेज़ चुनने की विंडो खोल रहा हूँ। कृपया अपना ${label(e.documentType)} चुनें।`;
      return `Main document selector khol raha hoon. Apna ${label(e.documentType)} select kijiye.`;
    case "clarify": {
      const opts = e.options.map(label);
      if (lang === "en") return `Which document do you want to upload: ${or(opts, "or")}?`;
      if (lang === "hi") return `आप कौन सा दस्तावेज़ अपलोड करना चाहते हैं: ${or(opts, "या")}?`;
      return `Aap kaunsa document upload karna chahte hain: ${or(opts, "ya")}?`;
    }
    case "type_not_supported":
      if (lang === "en") return `Only retailer sales invoices are supported in this workflow, not a ${label(e.documentType)}. Nothing was uploaded.`;
      if (lang === "hi") return `इस वर्कफ़्लो में केवल रिटेलर सेल्स इनवॉइस सपोर्ट होते हैं, ${label(e.documentType)} नहीं। कुछ भी अपलोड नहीं हुआ।`;
      return `Is workflow mein sirf retailer sales invoices support hote hain, ${label(e.documentType)} nahi. Kuch upload nahi hua.`;
    case "search_invoices_only":
      if (lang === "en") return "I can only search your folders for retailer invoices. For an order slip, choose the file yourself on Upload.";
      if (lang === "hi") return "मैं फ़ोल्डरों में केवल रिटेलर इनवॉइस खोज सकता हूँ। ऑर्डर स्लिप के लिए अपलोड पर फ़ाइल खुद चुनें।";
      return "Main folders mein sirf retailer invoices search kar sakta hoon. Order slip ke liye Upload par file khud chuniye.";
    case "slip_picker":
      if (lang === "en") return "Please choose the retailer order slip yourself: folder search is for retailer invoices only.";
      if (lang === "hi") return "कृपया रिटेलर ऑर्डर स्लिप खुद चुनें: फ़ोल्डर खोज केवल रिटेलर इनवॉइस के लिए है।";
      return "Retailer order slip aap khud chun lijiye: folder search sirf retailer invoices ke liye hai.";
    case "found_unsupported": {
      const what = e.kinds.includes("payment_receipt") ? (lang === "en" ? "a payment receipt" : "payment receipt") : lang === "en" ? "a supplier invoice" : "supplier invoice";
      if (lang === "en") return `I found what looks like ${what}, not a retailer sales invoice. Only retailer sales invoices are supported in this workflow, so I won't upload it.`;
      if (lang === "hi") return `मुझे जो मिला वह ${what} जैसा लगता है, रिटेलर सेल्स इनवॉइस नहीं। इस वर्कफ़्लो में केवल रिटेलर सेल्स इनवॉइस सपोर्ट होते हैं।`;
      return `Mujhe jo mila woh ${what} jaisa lagta hai, retailer sales invoice nahi. Is workflow mein sirf retailer sales invoices support hote hain, isliye main ise upload nahi karunga.`;
    }
    case "confirmed":
      if (lang === "en") return "Invoice confirmed. I'm starting the upload and processing now.";
      if (lang === "hi") return "इनवॉइस कन्फ़र्म हो गया। अब मैं प्रोसेसिंग शुरू कर रहा हूँ।";
      return "Invoice confirm ho gaya. Ab main processing shuru kar raha hoon.";
    case "source_not_supported":
      if (lang === "en") return `I can only take a document from this computer, not from ${e.source}. Nothing was uploaded.`;
      if (lang === "hi") return `मैं केवल इसी कंप्यूटर से दस्तावेज़ ले सकता हूँ, ${e.source} से नहीं। कुछ भी अपलोड नहीं हुआ।`;
      return `Main sirf isi computer se document le sakta hoon, ${e.source} se nahi. Kuch upload nahi hua.`;
    case "cancelled":
      if (lang === "en") return "The upload was cancelled. Nothing was uploaded.";
      if (lang === "hi") return "अपलोड रद्द कर दिया गया। कुछ भी अपलोड नहीं हुआ।";
      return "Upload cancel kar diya. Kuch upload nahi hua.";
    case "timed_out":
      if (lang === "en") return "No document was chosen in time, so I stopped waiting. Nothing was uploaded. Say the command again when you're ready.";
      if (lang === "hi") return "समय पर कोई दस्तावेज़ नहीं चुना गया, इसलिए मैंने इंतज़ार बंद कर दिया। कुछ भी अपलोड नहीं हुआ।";
      return "Time par koi document select nahi hua, isliye maine intezaar band kar diya. Kuch upload nahi hua.";
    case "invalid_file":
      return e.message;
    case "uploaded":
      // Said when the upload route answered with a started reading (a real job): the checks follow as their own events.
      if (lang === "en") return e.reading ? "The invoice is uploaded and I'm reading it now; the retailer and product details are checked right after." : `Your ${label(e.documentType)} has been uploaded.`;
      if (lang === "hi") return e.reading ? "इनवॉइस अपलोड हो गया। मैं इसे पढ़ रहा हूँ; उसके बाद रिटेलर और प्रोडक्ट डिटेल्स verify होंगी।" : `आपका ${label(e.documentType)} अपलोड हो गया है।`;
      return e.reading ? "Invoice upload ho gaya. Main ise padh raha hoon; uske baad retailer aur product details verify hongi." : `Aapka ${label(e.documentType)} upload ho gaya hai.`;
    case "duplicate":
      if (lang === "en") return "This file was uploaded before, so I'm opening the existing document instead of processing it again.";
      if (lang === "hi") return "यह फ़ाइल पहले ही अपलोड हो चुकी है, इसलिए मैं इसे दोबारा पढ़ने के बजाय वही दस्तावेज़ खोल रहा हूँ।";
      return "Yeh file pehle hi upload ho chuki hai, isliye main ise dobara process karne ki jagah wahi document khol raha hoon.";
    case "upload_failed":
      if (lang === "en") return `The upload failed: ${e.message}`;
      if (lang === "hi") return `अपलोड नहीं हो पाया: ${e.message}`;
      return `Upload nahi ho paya: ${e.message}`;
    case "read_not_started":
      if (lang === "en") return `The document was uploaded, but reading could not start: ${e.message}`;
      if (lang === "hi") return `दस्तावेज़ अपलोड हो गया, लेकिन पढ़ना शुरू नहीं हो सका: ${e.message}`;
      return `Document upload ho gaya, lekin padhna shuru nahi ho saka: ${e.message}`;
  }
}

/** The conversation's language as this module speaks it (Punjabi conversations get Hinglish, the closest it has). */
export function voiceUploadLang(lang: string | null | undefined): VoiceUploadLang {
  return lang === "en" || lang === "hi" ? lang : "hinglish";
}

/**
 * D-153: why a found file is offered, with each date for what it is: the name's date, the date written in the PDF
 * (unverified), the PDF's creation date and the file's modification date (file dates, not the invoice date). The real
 * invoice date is read when the confirmed document is processed.
 */
export function evidenceLines(e: import("./file-match").Candidate, lang: VoiceUploadLang, requested: DateRange | null = null): string[] {
  const d = (x: { day: string } | null) => (x ? day(x.day) : null);
  const ev = e.evidence;
  const en = lang === "en";
  const lines: string[] = [];
  // D-156: what was asked, how sure the match is and why (fixed labels), before the dates themselves.
  const sure = e.confidence === "high" ? (en ? "high" : "zyada") : e.confidence === "medium" ? (en ? "medium" : "medium") : en ? "low" : "kam";
  lines.push(en ? `Match: ${sure} confidence (${reasons(e, true)})` : `Match: ${sure} bharosa (${reasons(e, false)})`);
  if (requested) lines.push(en ? `Requested date: ${requested.from === requested.to ? day(requested.from) : `${day(requested.from)}–${day(requested.to)}`}` : `Maangi gayi date: ${requested.from === requested.to ? day(requested.from) : `${day(requested.from)}–${day(requested.to)}`}`);
  if (ev.filenameDate) lines.push(en ? `Date in the file name: ${d(ev.filenameDate)}` : `File ke naam mein date: ${d(ev.filenameDate)}`);
  if (ev.contentDate) lines.push(en ? `Date written in the PDF: ${d(ev.contentDate)} (checked again when it is read)` : `PDF mein likhi date: ${d(ev.contentDate)} (padhte waqt dobara check hogi)`);
  if (ev.pdfCreatedDate) lines.push(en ? `PDF created: ${d(ev.pdfCreatedDate)} (a file date, not the invoice date)` : `PDF bani: ${d(ev.pdfCreatedDate)} (file ki date, invoice ki nahi)`);
  lines.push(en ? `File last modified: ${d(ev.modifiedDate)} (a file date, not the invoice date)` : `File last modify hui: ${d(ev.modifiedDate)} (file ki date, invoice ki nahi)`);
  lines.push(en ? `Retailer identified: ${ev.retailer ?? "none in the name or text"}` : `Pehchana gaya retailer: ${ev.retailer ?? "naam ya text mein nahi"}`);
  if (ev.otherTypes.length || e.labels.includes("other_type_words")) lines.push(en ? "Its name also has words of another document type" : "Iske naam mein dusre document type ke shabd bhi hain");
  lines.push(en ? "Invoice date: verified when the document is processed" : "Invoice date: document process hote waqt verify hogi");
  return lines;
}

/** A short "why" for the spoken line of a single match. */
export function evidenceSummary(e: import("./file-match").Candidate, lang: VoiceUploadLang): string {
  const ev = e.evidence;
  const en = lang === "en";
  if (ev.filenameDate && ev.filenameDate.distance === 0) return en ? `its name has the date ${day(ev.filenameDate.day)}` : `naam mein ${day(ev.filenameDate.day)} ki date hai`;
  if (ev.contentDate && ev.contentDate.distance === 0) return en ? `the PDF says ${day(ev.contentDate.day)}` : `PDF mein ${day(ev.contentDate.day)} likha hai`;
  return en ? `last modified ${day(ev.modifiedDate.day)}` : `${day(ev.modifiedDate.day)} ko modify hui`;
}

/** The match's reasons as short words, from the matcher's fixed labels. */
function reasons(e: import("./file-match").Candidate, en: boolean): string {
  const L: Record<string, [string, string]> = {
    asked_retailer: ["the retailer you named", "aapka bataya retailer"],
    retailer_name: ["a retailer on record", "record wala retailer"],
    filename_date: ["the date in the file name", "file naam mein date"],
    content_date: ["the date inside the PDF", "PDF ke andar date"],
    type_words: ["invoice words in the name", "naam mein invoice shabd"],
    content_type_words: ["invoice words in the PDF", "PDF mein invoice shabd"],
    near_date: ["only a day off", "sirf ek din ka farak"],
    other_retailer: ["another retailer's name", "dusre retailer ka naam"],
    other_type_words: ["words of another document type", "dusre document type ke shabd"],
  };
  const words = e.labels.filter((l) => L[l]).map((l) => L[l][en ? 0 : 1]);
  return words.length ? words.join(", ") : en ? "file dates only" : "sirf file ki dates";
}
