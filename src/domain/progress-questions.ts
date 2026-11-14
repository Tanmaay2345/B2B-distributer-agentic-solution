import { narrationText, planNarration, type NarrationLang } from "./narration";
import type { ProgressEvent } from "./progress-events";

/**
 * Questions asked while a document is processed (D-127, voice agent V4), answered ONLY from the progress events the
 * server built from stored state (D-124) or from the app's fixed rules. Pure, deterministic, no model.
 *
 *   * Facts come from the events: how many shops and lines were read, whether the save is confirmed, why the backup
 *     reader is used, when Gemini is tried again. What is not known yet is said to be not known yet.
 *   * Rules are the app's real ones: a doubtful shop name is flagged for the person, never assigned; nothing is ever
 *     approved automatically; changes wait until the reading is saved.
 *   * Nothing is changed by a question: a request to change something is answered with when it can be done.
 */

export type ProgressQuestion = "status" | "shops" | "lines" | "saved" | "approved" | "fallback" | "time" | "wrong_name" | "wrong_value" | "change" | "unknown";

const has = (text: string, ...patterns: RegExp[]) => patterns.some((p) => p.test(text));

/** What is being asked, from the words (English, Hinglish in Roman letters, Hindi in Devanagari). */
export function classifyQuestion(raw: string): ProgressQuestion {
  const t = ` ${raw.normalize("NFKC").toLowerCase().replace(/[?!.,।]/g, " ").replace(/\s+/g, " ")} `;
  if (has(t, /\bapprov|\bmanzoor|मंज़ूर|मंजूर|अप्रूव|final kar|finali[sz]e/)) return "approved";
  if (has(t, /\b(wrong|incorrect|galat|ghalat)\b.*\b(shop|store|dukaan|dukan|retailer|naam|name)\b|\b(shop|store|dukaan|dukan|retailer|naam|name)\b.*\b(wrong|incorrect|galat|ghalat)\b|गलत.*(दुकान|नाम)|(दुकान|नाम).*गलत/)) return "wrong_name";
  if (has(t, /\b(wrong|incorrect|galat|ghalat|mistake)\b|गलत|ग़लत/)) return "wrong_value";
  if (has(t, /\b(kar do|kardo|badal|change|remove|hata|add kar|jod|delete)\b|बदल|हटा|जोड़|कर दो/)) return "change";
  if (has(t, /\b(save|saved|sav)\b|सेव|बच गया/)) return "saved";
  if (has(t, /\b(why|kyun|kyon|kyu)\b|\b(backup|another way|doosre|dusre|ocr|fallback|gemini)\b|क्यों|दूसरे तरीके/)) return "fallback";
  if (has(t, /\b(how long|kitna time|kitni der|kitna samay|kab tak|when will|kab hoga|time lagega|minutes?)\b|कितना समय|कितनी देर|कब तक/)) return "time";
  if (has(t, /\b(how many|kitn[ei]|kitna)\b.*\b(shops?|stores?|dukaan|dukan|dukaanein|retailers?|party|parties)\b|\b(shops?|stores?|dukaan|dukan|retailers?)\b.*\b(how many|kitn[ei])\b|कितनी.*दुकान|दुकान.*कितनी/)) return "shops";
  if (has(t, /\b(how many|kitn[ei]|kitna)\b.*\b(items?|products?|lines?|maal|cheez)\b|कितने.*(आइटम|प्रोडक्ट|लाइन)|कितना माल/)) return "lines";
  if (has(t, /\b(what|kya|kahan|status|progress|update|ho raha|chal raha|doing)\b|क्या हो|कहाँ तक|क्या चल/)) return "status";
  return "unknown";
}

const last = <K extends ProgressEvent["kind"]>(events: readonly ProgressEvent[], kind: K) => [...events].reverse().find((e) => e.kind === kind) as Extract<ProgressEvent, { kind: K }> | undefined;

const W = {
  hinglish: {
    notYet: "Abhi pata nahi — slip abhi padhi ja rahi hai. Padhte hi bata denge.",
    shops: (n: number, done: boolean) => `${n} ${n === 1 ? "dukaan ka section" : "dukaanon ke section"} mile hain.${done ? "" : " Unki product details abhi check ho rahi hain."}`,
    lines: (n: number) => `${n} ${n === 1 ? "line" : "lines"} padhi gayi hain.`,
    savedYes: (d: number | null) => `Haan, ${d !== null ? `${d} draft orders` : "sab"} save ho gaye hain. Approve karna aapka faisla hai, review ke baad.`,
    savingNow: "Checks ho gaye hain, abhi draft orders save ho rahe hain. Save confirm hote hi bata denge.",
    savedNo: "Abhi save nahi hua — slip padhi ja rahi hai. Save confirm hote hi bata denge.",
    failed: "Ye reading poori nahi hui, isliye kuch save nahi hua. Aap phir try kar sakte hain ya order khud bhar sakte hain.",
    approved: "Kuch bhi apne aap approve nahi hota. Hum sirf draft orders save karte hain; approve aap review karke karte hain.",
    fallbackYes: (why: string) => `Mukhya reader ${why}, isliye slip doosre tareeke se padhi gayi. Isi liye har value aapko check karni hogi.`,
    fallbackNo: "Mukhya reader se hi padh rahe hain, doosre tareeke ki zaroorat nahi padi.",
    time: (min: number, retry: string | null) => `${min < 1 ? "Abhi shuru hua hai" : `${min} minute ho gaye hain`}.${retry ? ` Reader busy tha, ${retry} par phir try karenge.` : " Har step hote hi bata rahe hain."}`,
    wrongName: "Agar dukaan ka naam galat ya milta-julta laga, to hum use aapke review ke liye mark karte hain — kabhi apne aap kisi galat dukaan mein nahi daalte. Aap hi chunenge.",
    wrongValue: "Approve karne se pehle har value badli ja sakti hai. Jo saaf nahi padha gaya, wo pehle se mark hota hai.",
    change: "Ye badlav slip save hone ke baad kar sakte hain. Abhi slip padhi ja rahi hai — save hote hi bataiye kya badalna hai.",
    unknown: "Maaf kijiye, samajh nahi aaya. Aap pooch sakte hain: kitni dukaan mili, kya save hua, ya abhi kya ho raha hai.",
  },
  hi: {
    notYet: "अभी पता नहीं — स्लिप अभी पढ़ी जा रही है। पढ़ते ही बता देंगे।",
    shops: (n: number, done: boolean) => `${n} ${n === 1 ? "दुकान का हिस्सा" : "दुकानों के हिस्से"} मिले हैं।${done ? "" : " उनकी प्रोडक्ट जानकारी अभी जाँची जा रही है।"}`,
    lines: (n: number) => `${n} लाइनें पढ़ी गई हैं।`,
    savedYes: (d: number | null) => `हाँ, ${d !== null ? `${d} ड्राफ़्ट ऑर्डर` : "सब"} सेव हो गए हैं। मंज़ूरी आपका फ़ैसला है, देखने के बाद।`,
    savingNow: "जाँच पूरी हो गई है, अभी ड्राफ़्ट ऑर्डर सेव हो रहे हैं। सेव पक्का होते ही बता देंगे।",
    savedNo: "अभी सेव नहीं हुआ — स्लिप पढ़ी जा रही है। सेव पक्का होते ही बता देंगे।",
    failed: "यह रीडिंग पूरी नहीं हुई, इसलिए कुछ सेव नहीं हुआ। आप फिर कोशिश कर सकते हैं या ऑर्डर खुद भर सकते हैं।",
    approved: "कुछ भी अपने आप मंज़ूर नहीं होता। हम सिर्फ़ ड्राफ़्ट ऑर्डर सेव करते हैं; मंज़ूरी आप देखकर देते हैं।",
    fallbackYes: (why: string) => `मुख्य रीडर ${why}, इसलिए स्लिप दूसरे तरीके से पढ़ी गई। इसीलिए हर वैल्यू आपको जाँचनी होगी।`,
    fallbackNo: "मुख्य रीडर से ही पढ़ रहे हैं, दूसरे तरीके की ज़रूरत नहीं पड़ी।",
    time: (min: number, retry: string | null) => `${min < 1 ? "अभी शुरू हुआ है" : `${min} मिनट हो गए हैं`}।${retry ? ` रीडर व्यस्त था, ${retry} पर फिर कोशिश करेंगे।` : " हर कदम होते ही बता रहे हैं।"}`,
    wrongName: "अगर दुकान का नाम गलत या मिलता-जुलता लगा, तो हम उसे आपकी जाँच के लिए चिह्नित करते हैं — कभी अपने आप किसी गलत दुकान में नहीं डालते। आप ही चुनेंगे।",
    wrongValue: "मंज़ूरी से पहले हर वैल्यू बदली जा सकती है। जो साफ़ नहीं पढ़ा गया, वह पहले से चिह्नित होता है।",
    change: "यह बदलाव स्लिप सेव होने के बाद कर सकते हैं। अभी स्लिप पढ़ी जा रही है — सेव होते ही बताइए क्या बदलना है।",
    unknown: "माफ़ कीजिए, समझ नहीं आया। आप पूछ सकते हैं: कितनी दुकानें मिलीं, क्या सेव हुआ, या अभी क्या हो रहा है।",
  },
  en: {
    notYet: "I don't know yet — the slip is still being read. I'll tell you as soon as it is.",
    shops: (n: number, done: boolean) => `I've found ${n} retailer section${n === 1 ? "" : "s"}.${done ? "" : " I'm still checking their product details."}`,
    lines: (n: number) => `${n} line${n === 1 ? " has" : "s have"} been read.`,
    savedYes: (d: number | null) => `Yes, ${d !== null ? `your ${d} draft order${d === 1 ? " is" : "s are"}` : "everything is"} saved. Approving them is your decision, after you review.`,
    savingNow: "The checks are complete, but I'm still saving the draft orders. I'll let you know once the save is confirmed.",
    savedNo: "Not yet — the slip is still being read. I'll let you know once the save is confirmed.",
    failed: "This reading didn't finish, so nothing was saved. You can retry, or enter the order yourself.",
    approved: "Nothing is ever approved automatically. I only save draft orders; you approve them after reviewing.",
    fallbackYes: (why: string) => `The main reader ${why}, so the slip was read another way. That's why you'll check every value.`,
    fallbackNo: "The main reader is reading it; no other way was needed.",
    time: (min: number, retry: string | null) => `${min < 1 ? "It has just started" : `It's been ${min} minute${min === 1 ? "" : "s"}`}.${retry ? ` The reader was busy; I'll try again at ${retry}.` : " I'm telling you each step as it happens."}`,
    wrongName: "I'll flag it for you to review rather than automatically assigning it to the wrong shop. You choose.",
    wrongValue: "Every value can be corrected before you approve. Anything that wasn't read clearly is already marked.",
    change: "You can make that change once the slip is saved. It's still being read — tell me what to change as soon as it's saved.",
    unknown: "Sorry, I didn't catch that. You can ask how many shops were found, whether it's saved, or what's happening now.",
  },
} as const;

const REASON: Record<NarrationLang, Record<string, string>> = {
  hinglish: { busy: "busy tha", quota: "aaj ki limit poori kar chuka tha", other: "uplabdh nahi tha" },
  hi: { busy: "व्यस्त था", quota: "आज की सीमा पूरी कर चुका था", other: "उपलब्ध नहीं था" },
  en: { busy: "was busy", quota: "had used up today's limit", other: "wasn't available" },
};

export interface ProgressAnswer {
  question: ProgressQuestion;
  text: string;
  lang: NarrationLang;
}

export function answerProgressQuestion(question: ProgressQuestion, events: readonly ProgressEvent[], lang: NarrationLang, now: Date): ProgressAnswer {
  const w = W[lang];
  const saved = last(events, "saved");
  const failed = last(events, "failed");
  const read = last(events, "document_read");
  const checks = last(events, "checks_started");
  const say = (text: string): ProgressAnswer => ({ question, text, lang });
  const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  switch (question) {
    case "shops": {
      const n = saved?.retailers ?? read?.sections ?? checks?.sections ?? null;
      return say(n === null ? w.notYet : w.shops(n, !!saved || !!last(events, "consolidated") || (!!last(events, "saving") && !checks)));
    }
    case "lines": {
      const n = saved?.lines ?? read?.lines ?? null;
      return say(n === null ? w.notYet : w.lines(n));
    }
    case "saved":
      return say(saved ? w.savedYes(saved.draftsSaved) : failed ? w.failed : last(events, "saving") ? w.savingNow : w.savedNo);
    case "approved":
      return say(w.approved);
    case "fallback": {
      const f = last(events, "fallback_started");
      return say(f ? w.fallbackYes(REASON[lang][f.reason] ?? REASON[lang].other) : w.fallbackNo);
    }
    case "time": {
      const start = events[0]?.at;
      const minutes = start ? Math.max(0, Math.floor((now.getTime() - Date.parse(start)) / 60000)) : 0;
      const waiting = last(events, "reading_waiting");
      const retried = waiting && events.some((e) => e.kind === "reading_started" && e.retry);
      if (saved || failed) return say(saved ? w.savedYes(saved.draftsSaved) : w.failed);
      return say(w.time(minutes, waiting && !retried ? time(waiting.retryAt) : null));
    }
    case "wrong_name":
      return say(w.wrongName);
    case "wrong_value":
      return say(w.wrongValue);
    case "change":
      return say(saved ? (lang === "en" ? "It's saved now: tell me the change and I'll show it before applying it." : lang === "hi" ? "अब सेव हो गया है: बदलाव बताइए, लागू करने से पहले दिखा देंगे।" : "Ab save ho gaya hai: badlav bataiye, lagane se pehle dikha denge.") : w.change);
    case "status": {
      if (events.length === 0) return say(w.notYet);
      // Where it is now: the same words the narration would use for the current state.
      const lines = planNarration(events, new Set());
      return say(lines.length ? narrationText(lines[lines.length - 1], lang) : w.notYet);
    }
    default:
      return say(w.unknown);
  }
}
