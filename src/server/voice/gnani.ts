import "server-only";
import { z } from "zod";
import { SpeechError, type SpeechInput, type SpeechResult, type SpeechToText } from "./ports";

/**
 * Gnani Prisma v2.5 speech-to-text over REST (D-022). PREPARED, NOT ACTIVE:
 * used only when SPEECH_PROVIDER=gnani, which is not approved yet.
 *
 * Contract from docs.gnani.ai/api/STT/speech-to-text (verified 2026-10-19):
 *   POST https://api.vachana.ai/stt/v3, multipart/form-data, header X-API-Key-ID
 *   fields: audio_file, language_code, format ("transcribe" = numbers as digits)
 *   200 → { success, request_id, timestamp?, transcript }; errors 400 / 429 / 500 / 503.
 * No JavaScript SDK exists, so the documented REST call is made with fetch.
 * Server-side only; the key is never logged or returned.
 */

export const GNANI_STT_URL = "https://api.vachana.ai/stt/v3";
/**
 * Documented values (docs.gnani.ai, read 2026-10-24; Prisma v3.0 re-read 2026-11-04): `format` and the word-boosting
 * strength. "codemix" (English words stay in Latin script) and "transliterate" (everything in Latin letters, numbers as
 * words) exist only on prisma-v3.0.
 */
export type GnaniFormat = "transcribe" | "verbatim" | "codemix" | "transliterate";
/**
 * Prisma v2.5 (the default when `model` is not sent) takes ONE language. Prisma v3.0 takes `indic-auto` or a
 * comma-separated list of 1–4 language hints (e.g. "hi-IN,en-IN") and follows the language actually spoken — Gnani's
 * documented support for code-switched speech (D-076). Opt-in only: GNANI_STT_MODEL=prisma-v3.0.
 */
export type GnaniModel = "prisma-v2.5" | "prisma-v3.0";
const V3_ONLY_FORMATS = new Set<GnaniFormat>(["codemix", "transliterate"]);
const LANGUAGE_HINTS = /^(?:indic-auto|(?:bn|en|gu|hi|kn|ml|mr|pa|ta|te)-IN(?:,(?:bn|en|gu|hi|kn|ml|mr|pa|ta|te)-IN){0,3})$/;
export const GNANI_BIAS_SCORES = [0.5, 1.0, 1.5, 2.0] as const;
export type GnaniBiasScore = (typeof GNANI_BIAS_SCORES)[number];
const TIMEOUT_MS = 30_000;
/** Prisma v2.5's one locale when Prisma v3.0 fails on Gnani's side: Latin-letter output for Hindi and English speech. */
export const GNANI_FALLBACK_LANGUAGE = "en-IN";

const ResponseSchema = z.object({
  success: z.boolean(),
  request_id: z.string().optional(),
  transcript: z.string().optional(),
});

const EXTENSION: Record<SpeechInput["mimeType"], string> = {
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
};

export interface GnaniOptions {
  apiKey?: string;
  /** Injected in tests only (no network). */
  fetchFn?: typeof fetch;
  /** Answer time limit; the request is cancelled when it passes (default 30 s). No retries. */
  timeoutMs?: number;
  /** "transcribe" (default) turns spoken numbers into digits; "verbatim" returns the words as spoken. */
  format?: GnaniFormat;
  /** Word-boosting strength when a vocabulary is sent (default 1.0). */
  biasScore?: GnaniBiasScore;
  /** "prisma-v2.5" (default; no `model` field is sent) or "prisma-v3.0" (code-switched speech). */
  model?: GnaniModel;
  /** prisma-v3.0 only: `language_code` hints instead of the installation's one language, e.g. "hi-IN,en-IN". */
  languageHints?: string;
}

export class GnaniSpeechToText implements SpeechToText {
  readonly provider = "gnani";
  private apiKey: string;
  private fetchFn: typeof fetch;
  private timeoutMs: number;
  private format: GnaniFormat;
  private biasScore: GnaniBiasScore;
  private model: GnaniModel;
  private languageHints: string | null;

  constructor(options: GnaniOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.format = options.format ?? "transcribe";
    this.biasScore = options.biasScore ?? 1.0;
    this.model = options.model ?? "prisma-v2.5";
    this.languageHints = options.languageHints?.trim() || null;
    if (this.model !== "prisma-v2.5" && this.model !== "prisma-v3.0") throw new Error(`Unsupported Gnani model "${String(this.model)}" (documented: prisma-v2.5, prisma-v3.0).`);
    if (!["transcribe", "verbatim", "codemix", "transliterate"].includes(this.format)) throw new Error(`Unsupported Gnani format "${String(this.format)}".`);
    if (V3_ONLY_FORMATS.has(this.format) && this.model !== "prisma-v3.0") throw new Error(`Gnani format "${this.format}" needs model prisma-v3.0.`);
    if (this.languageHints && (this.model !== "prisma-v3.0" || !LANGUAGE_HINTS.test(this.languageHints))) {
      throw new Error(`Gnani language hints "${this.languageHints}" need model prisma-v3.0 and 1–4 documented codes (e.g. "hi-IN,en-IN") or "indic-auto".`);
    }
    if (!GNANI_BIAS_SCORES.includes(this.biasScore)) throw new Error(`Unsupported Gnani bias score ${String(this.biasScore)} (documented: ${GNANI_BIAS_SCORES.join(", ")}).`);
  }

  readonly gatesRequests = true;

  /** One request to Gnani (asked for first through `beforeRequest`); network and time-limit failures become SpeechErrors. */
  private async post(body: FormData, beforeRequest?: () => Promise<void>): Promise<Response> {
    try {
      await beforeRequest?.();
      return await this.fetchFn(GNANI_STT_URL, {
        method: "POST",
        headers: { "X-API-Key-ID": this.apiKey },
        body,
        signal: AbortSignal.timeout(this.timeoutMs), // given directly to fetch (not via a cloned Request), so it is honoured
      });
    } catch (error) {
      if (error instanceof SpeechError) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new SpeechError("TIMEOUT", `The speech service did not answer within ${Math.round(this.timeoutMs / 1000)} seconds. Try again or edit manually.`);
      }
      if (error instanceof Error && error.constructor !== Error && error.constructor !== TypeError) throw error; // e.g. a refused reservation
      console.error("gnani transcription network error:", this.redact(error instanceof Error ? error.message : String(error)));
      throw new SpeechError("UNAVAILABLE", "Could not reach the speech service. Check the connection and try again.");
    }
  }

  async transcribe({ audio, mimeType, language, vocabulary, beforeRequest }: SpeechInput): Promise<SpeechResult> {
    if (!this.apiKey) throw new SpeechError("NOT_CONFIGURED", "Voice input is not configured: GNANI_API_KEY is not set on the server.");
    const form = (fields: { languageCode: string; format: GnaniFormat; model: GnaniModel }) => {
      const f = new FormData();
      f.append("audio_file", new Blob([Buffer.from(audio)], { type: mimeType }), `command.${EXTENSION[mimeType]}`);
      f.append("language_code", fields.languageCode);
      f.append("format", fields.format);
      if (fields.model === "prisma-v3.0") f.append("model", "prisma-v3.0");
      if (vocabulary && vocabulary.length > 0) {
        // Documented word boosting: JSON array of single letter-only words + a positive bias_score.
        f.append("bias_list", JSON.stringify(vocabulary.slice(0, 100)));
        f.append("bias_score", this.biasScore.toFixed(1));
      }
      return f;
    };

    let response = await this.post(form({ languageCode: this.languageHints ?? language, format: this.format, model: this.model }), beforeRequest);
    // 2026-11-19, Production: Gnani's prisma-v3.0 answered 500 TRANSCRIPTION_FAILED to every request (its own documented
    // examples included) while Prisma v2.5 kept working, so every voice command said "temporarily unavailable". A
    // server-side failure of v3.0 is now tried ONCE more on Prisma v2.5 with one locale: en-IN writes Hindi and English
    // speech in Latin letters ("aaj ke documents process karo"), the same style as v3.0's transliterate. A second
    // provider request (and a second voice reservation, through beforeRequest) only when v3.0 has already failed.
    if (this.model === "prisma-v3.0" && response.status >= 500) {
      const why = await response.clone().json().then((b: { error?: { type?: unknown } }) => String(b?.error?.type ?? "")).catch(() => "");
      console.error(`gnani transcription: prisma-v3.0 answered ${response.status}${why ? ` ${why.slice(0, 40)}` : ""}; retrying once with prisma-v2.5 (${GNANI_FALLBACK_LANGUAGE})`);
      response = await this.post(form({ languageCode: GNANI_FALLBACK_LANGUAGE, format: "transcribe", model: "prisma-v2.5" }), beforeRequest);
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new SpeechError("AUTH", "The speech service rejected the server's credentials. Check GNANI_API_KEY.");
      if (response.status === 429) throw new SpeechError("RATE_LIMITED", "The speech service is busy (rate limit). Wait a moment and try again.");
      if (response.status === 400) throw new SpeechError("INVALID_AUDIO", "The speech service could not use this recording (format, longer than 30 seconds, or language).");
      if (response.status >= 500) throw new SpeechError("UNAVAILABLE", `The speech service is temporarily unavailable (${response.status}). Try again.`);
      throw new SpeechError("FAILED", `The speech service returned an error (${response.status}).`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SpeechError("FAILED", "The speech service returned an unreadable response.");
    }
    const parsed = ResponseSchema.safeParse(body);
    if (!parsed.success || !parsed.data.success) throw new SpeechError("FAILED", "The speech service did not return a transcript.");
    const transcript = parsed.data.transcript?.trim() ?? "";
    if (!transcript) throw new SpeechError("EMPTY_TRANSCRIPT", "No speech was recognised. Please speak clearly and try again.");
    return { transcript, providerRequestId: parsed.data.request_id ?? null };
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[REDACTED]") : text;
  }
}
