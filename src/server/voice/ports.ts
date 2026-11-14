import type { DataAction } from "@/domain/actions";
import type { ReplyLanguage } from "./language";
import type { Carry, Missing } from "./understand";

/**
 * Voice pipeline ports (D-022). Speech recognition only produces text; command
 * interpretation only produces a structured action. Neither can change data —
 * the action service validates, resolves, previews and (after confirmation) applies.
 */

/** Audio formats accepted by Gnani REST STT (docs.gnani.ai, verified 2026-10-19). */
export const ALLOWED_AUDIO_TYPES = ["audio/wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/aac", "audio/mp4"] as const;
export type AudioMimeType = (typeof ALLOWED_AUDIO_TYPES)[number];

/** Coarse byte cap for uploads (the duration limit below is the real constraint). */
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

/**
 * Gnani's docs state 60 s in the overview but 30 s in the API reference
 * (docs.gnani.ai, read 2026-10-19); we use the stricter 30 s. The browser
 * recorder stops at 25 s.
 */
export const MAX_AUDIO_SECONDS = 30;

/** Duration of a PCM WAV file from its header, or null if it is not a plain RIFF/WAVE with fmt+data chunks. */
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length < 12 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;
  let byteRate = 0;
  for (let o = 12; o + 8 <= bytes.length; ) {
    const id = ascii(o, 4);
    const size = dv.getUint32(o + 4, true);
    if (id === "fmt " && o + 20 <= bytes.length) byteRate = dv.getUint32(o + 16, true);
    if (id === "data") return byteRate > 0 ? Math.min(size, bytes.length - o - 8) / byteRate : null;
    o += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Gnani `bias_list` rules: up to 100 entries, each a single word of letters only.
 * Builds that list from retailer/product names so they are recognised more reliably.
 */
export function biasVocabulary(names: string[]): string[] {
  const words = new Set<string>();
  for (const name of names) {
    for (const w of name.split(/[^\p{L}]+/u)) {
      if (w.length >= 3 && /^\p{L}+$/u.test(w)) words.add(w);
      if (words.size >= 100) return [...words];
    }
  }
  return [...words];
}

/** Languages documented for Gnani Prisma v2.5. `en-IN` accepts English–Hindi mixed speech. */
export const SPEECH_LANGUAGES = ["en-IN", "hi-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "pa-IN", "ta-IN", "te-IN"] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];

/**
 * Detects the audio container from its first bytes (the declared type is not trusted).
 * Returns "webm" separately so callers can explain that browser WebM recordings are unsupported.
 */
export function sniffAudio(bytes: Uint8Array): AudioMimeType | "webm" | null {
  const at = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  const ascii = (offset: number, text: string) => at([...text].map((c) => c.charCodeAt(0)), offset);
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if (ascii(0, "OggS")) return "audio/ogg";
  if (ascii(0, "fLaC")) return "audio/flac";
  if (ascii(4, "ftyp")) return "audio/mp4";
  if (ascii(0, "ID3")) return "audio/mpeg";
  if (at([0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return "audio/aac"; // ADTS
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg"; // MPEG frame sync
  return null;
}

export interface SpeechInput {
  /** Must be awaited immediately before the request to a paid provider; it throws when the request may not be sent (D-086). */
  beforeRequest?: () => Promise<void>;
  audio: Uint8Array;
  mimeType: AudioMimeType;
  language: SpeechLanguage;
  /** Our idempotency/correlation id; never contains user data. */
  requestId: string;
  /** Words to boost (from `biasVocabulary`), e.g. product and retailer names on the open document. */
  vocabulary?: string[];
}

export interface SpeechResult {
  transcript: string;
  providerRequestId: string | null;
}

export interface SpeechToText {
  readonly provider: string;
  /** The adapter awaits `beforeRequest` itself before its request. Otherwise the service does (D-086). */
  readonly gatesRequests?: boolean;
  transcribe(input: SpeechInput): Promise<SpeechResult>;
}

/**
 * Spoken replies (D-076): turns the assistant's own reply text into audio. Only text the app wrote is sent (never
 * document images or recordings). "disabled" means the browser's built-in voice is used instead.
 */
export interface TextToSpeech {
  readonly provider: string;
  readonly gatesRequests?: boolean;
  /**
   * `language`: the reply's language (D-082), spoken with that language's voice. The answer says which language code
   * and voice were used, and `fallback` when the language's own voice could not be used (never pretended).
   */
  synthesize(input: { text: string; language?: ReplyLanguage; beforeRequest?: () => Promise<void> }): Promise<{
    audio: Uint8Array;
    mimeType: "audio/mpeg" | "audio/wav";
    spokenAs?: { language: string; voice: string };
    fallback?: boolean;
  }>;
  /**
   * D-126: the same reply as audio that arrives while it is being made (Gnani's documented Server-Sent Events), so
   * playing can start sooner. Optional; the stream errors if the provider stops before saying it has finished.
   */
  synthesizeStream?(input: { text: string; language?: ReplyLanguage; beforeRequest?: () => Promise<void> }): Promise<{
    stream: ReadableStream<Uint8Array>;
    mimeType: "audio/mpeg";
    spokenAs: { language: string; voice: string };
  }>;
}
/** Longest reply sent for speech; the assistant's replies are a sentence or two. */
export const MAX_SPEECH_TEXT = 400;

export type SpeechErrorCode = "NOT_CONFIGURED" | "AUTH" | "RATE_LIMITED" | "INVALID_AUDIO" | "UNAVAILABLE" | "TIMEOUT" | "EMPTY_TRANSCRIPT" | "FAILED";

/** Expected speech failures; `message` is safe to show to the employee. */
export class SpeechError extends Error {
  constructor(
    public code: SpeechErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Names the interpreter may use to recognise references (no ids are shared with it). */
export interface InterpretContext {
  retailers: string[];
  /** Each line's stored quantity and unit let a spoken number be checked against the line (D-079). */
  products: { name: string; retailer: string | null; quantity?: string | null; unit?: string | null }[];
  /** "Is retailer": the retailer the conversation is on (validated by the server), if any. */
  focusedRetailer?: string | null;
  /** True when a line is selected ("isko", "this product"). */
  focusedProduct?: boolean;
  /** What the previous command was about, so a follow-up can leave parts out (D-079). */
  carry?: Carry;
}

/** Placeholder product ref for "this product": the service swaps in the employee's selected line (validated) or asks. */
export const FOCUSED_LINE = { id: "__focused_line__" } as const;

/** Read-only questions the assistant can answer from the review issues. */
/**
 * Read-only questions. "summary": every retailer's lines as a table ("Is document ka saara data table mein dikha do");
 * "quantities_by_retailer": how much each retailer ordered ("Kitna maal kis retailer ne order kiya hai?") (D-067).
 */
/** "populate": "put every product in its retailer's table" — answered with the tables as they are (D-076). */
export type CommandQuery = "needs_review" | "missing_info" | "summary" | "quantities_by_retailer" | "populate";

/**
 * What a command means. Only `action` can lead to a change, and only as a proposal;
 * `undo` is planned by the service from this user's audit history; `approve` only asks
 * the employee to approve through the normal approval step (never auto-approves).
 */
export type Interpretation =
  /** `notes`: things the employee should double-check, shown with the confirmation (e.g. a possibly misheard number).
   *  `alternatives`: other numbers the spoken value may have been ("34" heard for "thirty for"), D-068. */
  | {
      kind: "action";
      action: DataAction;
      notes?: string[];
      alternatives?: string[];
      /** Every part was heard clearly and fits the document: may be applied without asking again (D-079). */
      certain?: boolean;
      carry?: Carry;
    }
  /** A change command with one part missing or unclear: ask exactly that (D-079). `options`: numbers to choose from. */
  | { kind: "ask"; missing: Missing; reason: string; carry: Carry; options?: string[] }
  | { kind: "query"; query: CommandQuery }
  | { kind: "undo" }
  | { kind: "approve" }
  /** A multi-document task for the agent (D-034), e.g. "Process today's distributor slips…". */
  | { kind: "task"; task: "process_documents"; day: "today" }
  /** Go to a screen (no data is read or changed): documents (all or needing review), upload, orders or retailers.
   *  `retailer` narrows the order list to one retailer's orders, as said ("show the orders for Raju General Store"). */
  | { kind: "navigate"; to: NavigationTarget; retailer?: string }
  /** "Read this document": only OFFERS reading of the current document; the employee then starts it (D-045). */
  | { kind: "read_document" }
  | { kind: "unsupported"; reason: string };

export type NavigationTarget = "needs_review" | "documents" | "upload" | "orders" | "retailers";

export interface CommandInterpreter {
  readonly provider: string;
  interpret(text: string, context: InterpretContext): Promise<Interpretation>;
}

/** Expected interpreter failures; `message` is safe to show. */
export class InterpreterError extends Error {}
