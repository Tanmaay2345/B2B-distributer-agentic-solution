import type { DataAction } from "@/domain/actions";

/**
 * Voice pipeline ports (D-022). Speech recognition only produces text; command
 * interpretation only produces a structured action. Neither can change data —
 * the action service validates, resolves, previews and (after confirmation) applies.
 */

/** Audio formats accepted by Gnani REST STT (docs.gnani.ai, verified 2026-10-19). */
export const ALLOWED_AUDIO_TYPES = ["audio/wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/aac", "audio/mp4"] as const;
export type AudioMimeType = (typeof ALLOWED_AUDIO_TYPES)[number];

/** Gnani REST accepts up to 60 s of audio; this byte cap is a coarse server-side guard. */
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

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
  audio: Uint8Array;
  mimeType: AudioMimeType;
  language: SpeechLanguage;
  /** Our idempotency/correlation id; never contains user data. */
  requestId: string;
}

export interface SpeechResult {
  transcript: string;
  providerRequestId: string | null;
}

export interface SpeechToText {
  readonly provider: string;
  transcribe(input: SpeechInput): Promise<SpeechResult>;
}

export type SpeechErrorCode = "NOT_CONFIGURED" | "AUTH" | "RATE_LIMITED" | "INVALID_AUDIO" | "UNAVAILABLE" | "EMPTY_TRANSCRIPT" | "FAILED";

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
  products: { name: string; retailer: string | null }[];
}

export type Interpretation =
  | { kind: "action"; action: DataAction }
  | { kind: "unsupported"; reason: string };

export interface CommandInterpreter {
  readonly provider: string;
  interpret(text: string, context: InterpretContext): Promise<Interpretation>;
}

/** Expected interpreter failures; `message` is safe to show. */
export class InterpreterError extends Error {}
