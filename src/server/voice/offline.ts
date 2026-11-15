import { ActionSchema } from "@/domain/actions";
import { normaliseUnit } from "@/domain/fields";
import { WAV_SAMPLE_RATE, describeWav, wavData, wavFromPcm16 } from "@/lib/wav";
import { FOCUSED_LINE, SpeechError, type CommandInterpreter, type InterpretContext, type Interpretation, type SpeechInput, type SpeechResult, type SpeechToText, type TextToSpeech } from "./ports";
import { fromCodeMixed } from "./codemix";
import { understandCommand, type Understood } from "./understand";
import { GNANI_REPLY_VOICE, readPunjabiSpelling, type ReplyLanguage } from "./language";

/**
 * Offline voice components for development and tests (no network, no cost).
 * Neither is a real speech or language model; both are clearly labelled.
 */

/** Disabled speech provider (default): voice input fails clearly, nothing is sent anywhere. */
export class DisabledSpeechToText implements SpeechToText {
  readonly provider = "disabled";
  async transcribe(): Promise<SpeechResult> {
    throw new SpeechError("NOT_CONFIGURED", "Voice input is turned off on this installation.");
  }
}

/**
 * Mock speech provider: returns a scripted transcript. TEST/DEV ONLY.
 * `script` maps a key (the audio bytes' UTF-8 text when the "audio" is a text
 * stand-in, otherwise "*") to a transcript or an error.
 */
/** Offline stand-in for spoken replies (D-076): a short silent WAV, so the reply-audio path runs without a service. */
export class MockTextToSpeech implements TextToSpeech {
  readonly provider = "mock";
  async synthesize({ language }: { text: string; language?: ReplyLanguage } = { text: "" }) {
    const spokenAs = GNANI_REPLY_VOICE[language ?? "hinglish"];
    return { audio: wavFromPcm16(new Uint8Array(WAV_SAMPLE_RATE / 5 * 2)), mimeType: "audio/wav" as const, spokenAs, fallback: false };
  }
}

export class MockSpeechToText implements SpeechToText {
  readonly provider = "mock";
  calls = 0;
  /**
   * @param echo when true and no script entry matches, returns the text in the WAV data chunk
   *             (dev convenience: send `textAsWav("the sentence you want heard")`).
   */
  constructor(private script: Record<string, string | SpeechError> = {}, private options: { echo?: boolean } = {}) {}

  async transcribe({ audio }: SpeechInput): Promise<SpeechResult> {
    this.calls++;
    const key = Buffer.from(wavData(audio) ?? audio).toString("utf8").trim();
    // Real microphone audio is binary samples, not a text stand-in: the mock cannot "hear" it.
    if (!this.script["*"] && /[\u0000-\u0008\u000e-\u001f\ufffd]/.test(key)) {
      // Real microphone audio: report what arrived (a recording check), never a made-up transcript.
      const w = describeWav(audio);
      const facts = w
        ? ` Received ${w.seconds.toFixed(1)} s of ${w.sampleRate / 1000} kHz ${w.channels === 1 ? "mono" : `${w.channels}-channel`} ${w.bitsPerSample}-bit audio, peak ${w.peakDbfs} dBFS, average ${w.rmsDbfs} dBFS.${w.peakDbfs < -40 ? " That is almost silent: check the microphone and its input level." : w.peakDbfs > -0.5 ? " The level reaches full scale: the recording may be clipped (too loud)." : ""}`
        : "";
      throw new SpeechError("EMPTY_TRANSCRIPT", `Recording check (offline test provider, no speech recognition):${facts} Type the command instead, or enable real speech recognition after approval.`);
    }
    const entry = this.script[key] ?? this.script["*"] ?? (this.options.echo && key ? key : undefined);
    if (entry === undefined) throw new SpeechError("EMPTY_TRANSCRIPT", "No speech was recognised (mock).");
    if (entry instanceof SpeechError) throw entry;
    return { transcript: entry, providerRequestId: `mock-${this.calls}` };
  }
}

const FIELD_WORDS: Record<string, "quantity" | "unit" | "selling_rate" | "discount_or_scheme"> = {
  quantity: "quantity",
  quantities: "quantity",
  qty: "quantity",
  unit: "unit",
  units: "unit",
  rate: "selling_rate",
  price: "selling_rate",
  discount: "discount_or_scheme",
  scheme: "discount_or_scheme",
};
const NUMERIC_FIELDS = new Set(["quantity", "selling_rate"]);

const SMALL: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const DIGITS = /^-?\d+(?:[.,]\d+)*$/;

/**
 * Devanagari (०-९) and Gurmukhi (੦-੯) digits become 0-9, and "thirty-four" becomes "thirty four", so a number reads
 * the same in any script or spelling the speech service returns (D-068). Nothing else in the sentence changes.
 */
export function normaliseSpokenNumbers(text: string): string {
  return text
    .replace(/[\u0966-\u096F]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[\u0A66-\u0A6F]/g, (d) => String(d.charCodeAt(0) - 0x0a66))
    .replace(new RegExp(`\\b(${Object.keys(TENS).join("|")})-(${Object.keys(SMALL).filter((w) => SMALL[w] >= 1 && SMALL[w] <= 9).join("|")})\\b`, "gi"), "$1 $2");
}

/**
 * Reads one number from the start of `words` — digits ("30", "1,000", "-3") or English
 * number words ("thirty four", "three hundred", "one hundred and twenty") — and says how
 * many words it used. Stops at the first word that is not part of a number, so in
 * "thirty for Raju" the number is 30 and "for" is left for the retailer.
 */
export function readNumber(words: string[]): { value: string; used: number } | null {
  if (words.length === 0) return null;
  let i = 0;
  let sign = "";
  if (words[0] === "minus" || words[0] === "negative") {
    sign = "-";
    i = 1;
  }
  if (i < words.length && DIGITS.test(words[i])) return { value: (sign && !words[i].startsWith("-") ? "-" : "") + words[i], used: i + 1 };
  let total = 0;
  let current = 0;
  let any = false;
  for (; i < words.length; i++) {
    const w = words[i];
    const rem = current % 100;
    // Only well-formed English numbers: "thirty four" yes; "thirty forty" or "four five" are two numbers.
    if (w in SMALL && (rem === 0 || (rem >= 20 && rem % 10 === 0 && SMALL[w] < 10)) && !(any && rem === 0 && current === 0 && total === 0)) current += SMALL[w];
    else if (w in TENS && rem === 0 && !(any && current === 0 && total === 0)) current += TENS[w];
    else if (w === "hundred" && any && current > 0 && current < 100) current *= 100;
    else if (w === "thousand" && any && current > 0) {
      total += current * 1000;
      current = 0;
    } else if ((w === "a" || w === "an") && !any && words[i + 1] === "hundred") {
      current = 1;
      any = true;
      continue;
    } else if (w === "and" && any && (words[i + 1] ?? "") in { ...SMALL, ...TENS }) continue;
    else break;
    any = true;
  }
  return any ? { value: sign + String(total + current), used: i } : null;
}

/**
 * Gnani sometimes joins a Hindi/Punjabi case word to a name ("attadi" for "atta di", "colgateki"). Split it off only
 * when what is left is exactly a word of a retailer or product name on this document (D-079); nothing else changes.
 */
export function splitJoinedCaseWords(text: string, context: Pick<InterpretContext, "retailers" | "products">): string {
  const known = new Set([...(context.retailers ?? []), ...(context.products ?? []).map((p) => p.name)].flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3));
  return text.replace(/\p{L}+/gu, (w) => {
    const m = w.toLowerCase().match(/^(\p{L}{3,}?)(di|da|de|ki|ka|ke|ko|nu|ne)$/u);
    return m && !known.has(w.toLowerCase()) && known.has(m[1]) ? `${w.slice(0, m[1].length)} ${w.slice(m[1].length)}` : w;
  });
}

const strip = (s: string) => s.trim().replace(/^(?:the|a|an)\s+/i, "").replace(/[.?!,]+$/, "").trim();
/** "this product", "that line", "it" … → the line the employee has selected. */
const DEICTIC = /^(?:(?:this|that|the selected|the current|selected|current)(?:\s+(?:product|line|item|row))?|it)$/i;
const product = (s: string) => (DEICTIC.test(strip(s)) || DEICTIC.test(s.trim().replace(/[.?!]+$/, "")) ? FOCUSED_LINE : strip(s));
const GENERIC = new Set(["store", "stores", "general", "kirana", "shop", "mart", "the", "and", "of", "traders", "provision", "brothers"]);
const nameWords = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** True when at least half of the spoken (non-generic) words appear in one retailer name on this document. */
function looksLikeRetailer(spoken: string, context: InterpretContext): boolean {
  const said = nameWords(spoken).filter((w) => !GENERIC.has(w));
  if (said.length === 0) return false;
  return context.retailers.some((r) => {
    const known = new Set(nameWords(r));
    return said.filter((w) => known.has(w)).length / said.length >= 0.5;
  });
}

type Slots = { action: Record<string, unknown>; notes: string[]; alternatives?: string[] } | { reason: string };

/**
 * "change/set/update/make … <field> … to <value> …" as explicit slots: product, field,
 * value and an optional retailer, each in one place. Accepted shapes (any casing):
 *   <P> <F> [for|at|in <R>] to <V> [for|at|in <R>]      "Change Colgate quantity to 30 for Raju General Store"
 *   [the] <F> of <P> [for|at|in <R>] to <V> [for|… <R>]  "Set the quantity of Colgate to 30 for Raju General Store"
 *   <P>'s <F> to <V> …  ·  the/its <F> to <V> (selected line)
 *   <P> <F> to <V> <R>   (no "for" — only when <R> resembles a retailer on this document; flagged for checking)
 * The value must be exactly one number for quantity/rate. Anything else is "unsupported"
 * with a reason; names are resolved (or questioned) later by the server, never here.
 */
function parseUpdate(body: string, context: InterpretContext): Slots | null {
  const fieldAlt = Object.keys(FIELD_WORDS).join("|");
  const split = body.match(/^(.+?)\s+to\s+(.+)$/i);
  if (!split) return null;
  const [, left, right] = split;
  const fieldHits = left.match(new RegExp(`\\b(${fieldAlt})\\b`, "gi")) ?? [];
  if (fieldHits.length !== 1) return fieldHits.length === 0 ? null : { reason: "I heard more than one field to change. Change one field at a time." };
  const field = FIELD_WORDS[fieldHits[0].toLowerCase()];
  const notes: string[] = [];
  const alternatives: string[] = [];

  // Left side: which line, and possibly which retailer.
  let productText: string | null = null;
  let retailerLeft: string | null = null;
  const l = left.trim().replace(/^(?:the|its)\s+/i, "");
  let m: RegExpMatchArray | null;
  if ((m = l.match(new RegExp(`^(?:${fieldAlt})$`, "i")))) productText = null;
  else if ((m = l.match(new RegExp(`^(?:${fieldAlt})\\s+of\\s+(.+)$`, "i")))) productText = m[1];
  else if ((m = l.match(new RegExp(`^(.+?)(?:'s)?\\s+(?:${fieldAlt})(?:\\s+(?:for|of|at|in)\\s+(.+))?$`, "i")))) {
    productText = m[1];
    retailerLeft = m[2] ?? null;
  } else return { reason: "I could not tell which product to change. Say e.g. \"Change Colgate quantity to 30 for Raju General Store\"." };
  if (productText && !retailerLeft) {
    const r = productText.match(/^(.+?)\s+(?:for|at|in)\s+(.+)$/i);
    if (r) [productText, retailerLeft] = [r[1], r[2]];
  }

  // Right side: the value, then possibly the retailer.
  let value: string;
  let tail: string[];
  if (NUMERIC_FIELDS.has(field)) {
    const words = right.trim().replace(/[.?!]+$/, "").split(/\s+/);
    const lower = words.map((w) => w.toLowerCase());
    const n = readNumber(lower);
    if (!n) return { reason: `I did not hear a number for the new ${field === "quantity" ? "quantity" : "rate"}. Say the number clearly, e.g. "to 30".` };
    value = n.value;
    tail = words.slice(n.used);
    if (tail.length && readNumber(tail.map((w) => w.toLowerCase()))) {
      return { reason: `I heard more than one number ("${words.slice(0, n.used + 1).join(" ")}"). Say the new ${field === "quantity" ? "quantity" : "rate"} once.` };
    }
    // A unit after the number ("30 boxes") is not changed by this command; say so.
    if (tail.length && normaliseUnit(tail[0]) !== null) {
      notes.push(`"${tail[0]}" was heard after the number; only the ${field === "quantity" ? "quantity" : "rate"} changes, not the unit.`);
      tail = tail.slice(1);
    }
  } else {
    const r = right.match(/^(.+?)\s+(?:for|at|in)\s+(.+)$/i);
    value = strip(r ? r[1] : right);
    tail = r ? ["for", ...r[2].split(/\s+/)] : [];
  }

  let retailerRight: string | null = null;
  if (tail.length) {
    if (/^(?:for|at|in|of)$/i.test(tail[0])) retailerRight = tail.slice(1).join(" ");
    else if (looksLikeRetailer(tail.join(" "), context)) {
      retailerRight = tail.join(" ");
      notes.push(`No "for" was heard between ${value} and the retailer name. Check that the ${field === "quantity" ? "quantity" : "value"} is right.`);
      if (/4$/.test(value)) {
        notes.push(`Speech recognition can hear "thirty for …" as "34". Check that you meant ${value}.`);
        // "<n>4 <retailer>" may be "<n>0 for <retailer>" (Stage B): offered as the other number, never chosen (D-068).
        if (NUMERIC_FIELDS.has(field) && /^[2-9]4$/.test(value)) alternatives.push(String(Number(value) - 4));
      }
    } else return { reason: `I understood the new value as ${value}, but not "${tail.join(" ")}". Say it again, e.g. "… to ${value} for <retailer>".` };
  }
  if (retailerLeft && retailerRight && strip(retailerLeft).toLowerCase() !== strip(retailerRight).toLowerCase()) {
    return { reason: `I heard two retailers ("${strip(retailerLeft)}" and "${strip(retailerRight)}"). Name one retailer.` };
  }
  const retailer = retailerLeft ?? retailerRight;
  return {
    action: {
      action: "update_order_line",
      product: productText === null ? FOCUSED_LINE : product(productText),
      field,
      new_value: value,
      ...(retailer ? { retailer: strip(retailer) } : {}),
    },
    notes,
    alternatives,
  };
}

/**
 * Deterministic English command grammar. OFFLINE STAND-IN for the LLM interpreter:
 * explicit sentence rules plus the names of the retailers on the open document; it
 * returns "unsupported" with a reason rather than guess. It only proposes: the server
 * resolves every name against the batch, validates values and asks for confirmation.
 */
export class RuleBasedInterpreter implements CommandInterpreter {
  readonly provider = "rules";

  /** `codeMixed` is set when re-reading a code-mixed command's English form (no second rewrite). */
  async interpret(text: string, context: InterpretContext, codeMixed = false): Promise<Interpretation> {
    const t = splitJoinedCaseWords(normaliseSpokenNumbers(readPunjabiSpelling(text)), context)
      .trim()
      .replace(/\s+/g, " ")
      .replace(/^(?:please|ok(?:ay)?|hey)[, ]+/i, "")
      .replace(/[.?!]+$/, "")
      // "from the order/list" names the document, not a retailer.
      .replace(/\s+from\s+(?:the|this)\s+(?:order|list|slip|document)$/i, "");
    let m: RegExpMatchArray | null;

    // Financial or posting requests are outside the assistant's scope, even inside other commands.
    if (/\b(?:invoices?|billing|bills?|payments?|pay|credit|ledger|post(?:ing)?|send)\b/i.test(t)) {
      return { kind: "unsupported", reason: "Invoices, payments, credit and posting are not handled by the assistant. It only edits and prepares draft orders for your approval." };
    }
    // Navigation (no data read or changed). Before the question rules: "show documents that need review"
    // means the list of documents, not the issues of the document on screen.
    const DOCS = /\b(?:documents?|slips?|uploads?)\b/i;
    if (/^(?:show|open|list|see|go to|take me to)\b/i.test(t) && DOCS.test(t) && /\b(?:needs?|needing|requires?|to)\s+(?:a\s+)?review\b|\bpending\b|\bto check\b/i.test(t)) {
      return { kind: "navigate", to: "needs_review" };
    }
    // Upload before "documents": "go to the upload page" is the upload screen.
    if (/^(?:upload\s+(?:a\s+|the\s+|another\s+|new\s+)?(?:document|slip|photo|file|scan)s?|(?:open|go to|take me to)\s+(?:the\s+)?upload(?:\s+(?:page|screen))?)$/i.test(t)) {
      return { kind: "navigate", to: "upload" };
    }
    if (/^(?:show|open|list|see|go to|take me to)(?:\s+(?:me|all|the|my))*\s+(?:documents?|slips?|uploads?)(?:\s+(?:list|page))?$/i.test(t)) {
      return { kind: "navigate", to: "documents" };
    }
    // "Show the pending orders for Raju General Store": the order list, narrowed to the retailer as said
    // (the page matches it exactly; a name it does not know shows no orders rather than a guess).
    if ((m = t.match(/^(?:show|open|list|see|go to|take me to)(?:\s+(?:me|all|the|my))*(?:\s+(?:pending|draft|open))?\s+orders?(?:\s+(?:list|page))?(?:\s+(?:for|of)\s+(.+))?$/i))) {
      const retailer = m[1]?.trim();
      return retailer ? { kind: "navigate", to: "orders", retailer } : { kind: "navigate", to: "orders" };
    }
    if (/^(?:show|open|list|see|go to|take me to)(?:\s+(?:me|all|the|my))*\s+(?:retailers?|shops?|kirana stores?)(?:\s+(?:list|page))?$/i.test(t)) {
      return { kind: "navigate", to: "retailers" };
    }
    // "Read this document": offered only; reading starts on the employee's explicit action.
    if (/^(?:read|extract)(?:\s+(?:this|the|that|my))?(?:\s+(?:document|slip|page|photo|scan|it))?(?:\s+now)?$/i.test(t) && !/^read$/i.test(t)) {
      return { kind: "read_document" };
    }
    // Agent task (D-034): "Process today's distributor slips and prepare draft orders for each retailer."
    if (
      /^(?:process|handle|go through|work through|prepare)\b/i.test(t) &&
      /\b(?:slips?|documents?|uploads?|draft orders?)\b/i.test(t) &&
      !/\b(?:yesterday|tomorrow|last|next|week|month)\b/i.test(t)
    ) {
      return { kind: "task", task: "process_documents", day: "today" };
    }
    // The same task in Hinglish / Hindi word order, verb last (Production voice test 2026-11-15: "Aaj ke documents
    // process karo" was answered "unsupported" and never reached the orchestrator). Today only: any other day word
    // ("kal" is yesterday or tomorrow) is not this task. Money words never start it.
    if (
      /(?:\b(?:slips?|documents?|docs?|uploads?|parchi(?:yan|yaan|yon)?|draft orders?)\b|डॉक्यूमेंट|दस्तावेज़?|पर्ची)/iu.test(t) &&
      /(?:\b(?:process|handle|prepare|taiyar|tayyar)\b\s*(?:kar(?:o|do|dijiye|iye|ein|na|ke)?|kijiye|karna|kar\s+do|kar\s+dijiye)?\b|प्रोसेस\s*कर|तैयार\s*कर)/iu.test(t) &&
      !/\b(?:yesterday|tomorrow|last|next|week|month|kal|parso|pichhle|pichle|agle|invoice|payment|bill|paisa)\b|कल|परसों|पिछले|अगले/iu.test(t)
    ) {
      return { kind: "task", task: "process_documents", day: "today" };
    }
    // Conversational read-only questions in English, Hindi, Punjabi or mixed (D-067), romanised or in their own script:
    // "Kitna maal kis retailer ne order kiya hai?" → quantities per retailer; "Is document ka saara data table mein
    // dikha do" → every retailer's lines. Asked before the change rules; they never change data.
    const HOW_MUCH = /\b(?:kitna|kitne|kitni|kinna|kinne|kinni|how much|how many)\b|कितना|कितने|कितनी|ਕਿੰਨਾ|ਕਿੰਨੇ|ਕਿੰਨੀ/i;
    const WHO = /\b(?:retailers?|dukaan|dukan|dukaandar|dukandar|stores?|shops?|kis|kisne|kaun|who|each|har|kihne|kihde|kehde)\b|किस|कौन|रिटेलर|दुकान|ਕਿਸ|ਕਿਹੜੇ|ਕਿਹਨੇ|ਦੁਕਾਨ|ਰਿਟੇਲਰ/i;
    const GOODS = /\b(?:maal|mal|orders?|ordered|quantity|quantities|items?|mangaya|mangwaya|liya|lita|stock)\b|माल|ऑर्डर|आर्डर|मंगाया|लिया|ਮਾਲ|ਆਰਡਰ|ਮੰਗਾਇਆ|ਲਿਆ/i;
    if (HOW_MUCH.test(t) && WHO.test(t) && GOODS.test(t)) return { kind: "query", query: "quantities_by_retailer" };
    const ALL = /\b(?:saara|sara|saare|saari|sare|sari|poora|pura|poori|puri|sab|sabhi|saba|all|whole|full|entire|complete|everything)\b|सारा|सारे|सारी|पूरा|पूरी|सब|ਸਾਰਾ|ਸਾਰੇ|ਸਾਰੀ|ਪੂਰਾ|ਸਭ/i;
    const DATA = /\b(?:data|details?|table|items?|maal|mal|orders?|entries|lines|products?|document)\b|डेटा|डाटा|टेबल|माल|सामान|ਡਾਟਾ|ਡੇਟਾ|ਟੇਬਲ|ਮਾਲ|ਸਮਾਨ/i;
    const SHOW = /\b(?:dikha|dikhao|dikhado|dikhaiye|dikhaye|dikhaa|batao|bata|bataiye|show|display|list|give|vekhao|vikhao|dikhayo|dass|dasso|daso)\b|दिखा|दिखाओ|दिखाइए|बताओ|बता|ਦਿਖਾ|ਵਿਖਾ|ਦੱਸ/i;
    const ASKS_ISSUES = /\b(?:review|missing|problems?|issues?|wrong|unclear)\b/i.test(t);
    // "Is document ke saare products unke retailer tables mein add kar do" (D-076): extraction already put every line in
    // its own retailer's table, so this is answered by showing them — nothing is added, moved or merged.
    const PUT = /\b(?:add|daal|dal|daalo|populate|bhar|bharo|rakh|rakho|put|fill|place)\b|डाल|भर|ਪਾ/i;
    if (ALL.test(t) && /\b(?:products?|items?|maal|mal|saman|samaan|lines?)\b|सामान|माल|ਸਮਾਨ|ਮਾਲ/i.test(t) && /\b(?:retailers?|tables?|dukaan|dukan|stores?)\b|टेबल|रिटेलर|ਟੇਬਲ/i.test(t) && PUT.test(t)) {
      return { kind: "query", query: "populate" };
    }
    if ((!ASKS_ISSUES && ALL.test(t) && DATA.test(t) && SHOW.test(t)) || /^(?:summary|summari[sz]e|overview)\b/i.test(t) || /^what(?:'s| is) (?:in|on) (?:this|the) (?:document|slip)$/i.test(t)) {
      return { kind: "query", query: "summary" };
    }
    // Undo / approve / read-only questions (no data is changed by these).
    if (/^(?:undo|revert|reverse)\b/i.test(t)) return { kind: "undo" };
    if (/^(?:approve|finali[sz]e|confirm)\b/i.test(t)) return { kind: "approve" };
    if (/\bmissing\b/i.test(t) && /^(?:tell|show|list|what|which|is|are|any)\b/i.test(t)) return { kind: "query", query: "missing_info" };
    // Hinglish / Punjabi: "kya missing hai", "kaunsi details missing hain", "missing kya hai dikhao" (D-076)
    if (/\b(?:missing|kami|chhoota|chhuta)\b/i.test(t) && /\b(?:kya|kaun|kaunsa|kaunsi|kaunse|ki|kehda|kehdi|kithe|kahan|batao|bataiye|dikhao|dikhaiye|dasso|hai|hain|ne)\b/i.test(t) && !/\b(?:kar\s+do|karo|set|change|quantity)\b/i.test(t)) {
      return { kind: "query", query: "missing_info" };
    }
    if (/\b(?:needs?|needing|requires?)\s+(?:a\s+)?review\b|\b(?:problems|issues|to check)\b/i.test(t) && /^(?:tell|show|list|what|which|are|any)\b/i.test(t)) {
      return { kind: "query", query: "needs_review" };
    }

    // Change commands said naturally, in any order and language (D-079), are understood from their parts. The exact
    // rules below go first (they keep their notes on misheard numbers, delivery clauses and misheard names); whatever
    // they cannot read is understood from its parts instead of being refused — or asked about, one part at a time.
    const understood = codeMixed ? null : understandCommand(t, context);

    if ((m = t.match(/^(?:change|set|update|make)\s+(.+)$/i))) {
      const slots = parseUpdate(m[1], context);
      if (slots && "reason" in slots) return { kind: "unsupported", reason: slots.reason };
      if (slots) return this.ok(slots.action, slots.notes, slots.alternatives);
    }
    // "move Kurkure from Laxmi Provision to Sai Krupa Mart" / "move Kurkure to Sai Krupa Mart"
    if ((m = t.match(/^move\s+(.+?)\s+from\s+(.+?)\s+to\s+(.+)$/i))) {
      return this.ok({ action: "move_order_line", product: product(m[1]), retailer: strip(m[2]), to_retailer: strip(m[3]) });
    }
    if ((m = t.match(/^move\s+(.+?)\s+to\s+(.+)$/i))) {
      return this.ok({ action: "move_order_line", product: product(m[1]), to_retailer: strip(m[2]) });
    }
    // "remove Lux Soap from/for Sai Krupa Mart" / "remove Lux Soap"
    if ((m = t.match(/^(?:remove|delete)\s+(.+?)\s+(?:from|for|at)\s+(.+)$/i))) {
      return this.ok({ action: "remove_order_line", product: product(m[1]), retailer: strip(m[2]) });
    }
    if ((m = t.match(/^(?:remove|delete)\s+(.+)$/i))) {
      return this.ok({ action: "remove_order_line", product: product(m[1]) });
    }
    // "add 5 box Lux Soap for Sai Krupa Mart"
    if ((m = t.match(/^add\s+(.+?)\s+(?:for|to)\s+(.+)$/i))) {
      const words = m[1].split(/\s+/);
      const n = readNumber(words.map((w) => w.toLowerCase()));
      const unit = n ? words[n.used] : undefined;
      const name = n ? words.slice(n.used + 1).join(" ").replace(/^of\s+/i, "") : "";
      if (n && unit && name) return this.ok({ action: "add_order_line", quantity: n.value, unit: strip(unit), product_name: strip(name), retailer: strip(m[2]) });
    }
    // Code-mixed Hindi/Punjabi/English (D-050): only after the English rules found nothing.
    if (!codeMixed) {
      const mixed = fromCodeMixed(t, (spoken) => looksLikeRetailer(spoken, context));
      if (mixed && "reason" in mixed) return understood ? this.fromUnderstood(understood) : { kind: "unsupported", reason: mixed.reason };
      if (mixed?.action) return this.ok(mixed.action, [mixed.understood, ...mixed.notes]);
      if (mixed?.english) {
        const r = await this.interpret(mixed.english, context, true);
        if (r.kind === "action") {
          const alternatives = [...(mixed.alternatives ?? []), ...(r.alternatives ?? [])];
          return { kind: "action", action: r.action, notes: [mixed.understood, ...mixed.notes, ...(r.notes ?? [])], ...(alternatives.length ? { alternatives } : {}) };
        }
        return r.kind === "unsupported" && understood ? this.fromUnderstood(understood) : r;
      }
    }
    if (understood) return this.fromUnderstood(understood);
    return { kind: "unsupported", reason: "I could not understand that as an order change. Try e.g. \"Change Colgate quantity to 30 for Raju General Store\"." };
  }

  private fromUnderstood(u: Understood): Interpretation {
    if (u.kind === "ask") return u;
    const r = this.ok(u.action, u.notes, u.alternatives);
    return r.kind === "action" ? { ...r, certain: u.certain, carry: u.carry } : r;
  }

  private ok(candidate: Record<string, unknown>, notes: string[] = [], alternatives: string[] = []): Interpretation {
    const parsed = ActionSchema.safeParse(candidate);
    if (!parsed.success || parsed.data.action === "revert_change") {
      return { kind: "unsupported", reason: "The command was understood but is not a permitted change." };
    }
    return { kind: "action", action: parsed.data, ...(notes.length ? { notes } : {}), ...(alternatives.length ? { alternatives } : {}) };
  }
}
