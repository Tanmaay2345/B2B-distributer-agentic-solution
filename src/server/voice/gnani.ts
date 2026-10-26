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
/** Documented values (docs.gnani.ai, read 2026-10-24): `format` and the word-boosting strength. */
export type GnaniFormat = "transcribe" | "verbatim";
export const GNANI_BIAS_SCORES = [0.5, 1.0, 1.5, 2.0] as const;
export type GnaniBiasScore = (typeof GNANI_BIAS_SCORES)[number];
const TIMEOUT_MS = 30_000;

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
}

export class GnaniSpeechToText implements SpeechToText {
  readonly provider = "gnani";
  private apiKey: string;
  private fetchFn: typeof fetch;
  private timeoutMs: number;
  private format: GnaniFormat;
  private biasScore: GnaniBiasScore;

  constructor(options: GnaniOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.format = options.format ?? "transcribe";
    this.biasScore = options.biasScore ?? 1.0;
    if (this.format !== "transcribe" && this.format !== "verbatim") throw new Error(`Unsupported Gnani format "${String(this.format)}".`);
    if (!GNANI_BIAS_SCORES.includes(this.biasScore)) throw new Error(`Unsupported Gnani bias score ${String(this.biasScore)} (documented: ${GNANI_BIAS_SCORES.join(", ")}).`);
  }

  async transcribe({ audio, mimeType, language, vocabulary }: SpeechInput): Promise<SpeechResult> {
    if (!this.apiKey) throw new SpeechError("NOT_CONFIGURED", "Voice input is not configured: GNANI_API_KEY is not set on the server.");
    const form = new FormData();
    form.append("audio_file", new Blob([Buffer.from(audio)], { type: mimeType }), `command.${EXTENSION[mimeType]}`);
    form.append("language_code", language);
    form.append("format", this.format);
    if (vocabulary && vocabulary.length > 0) {
      // Documented word boosting: JSON array of single letter-only words + a positive bias_score.
      form.append("bias_list", JSON.stringify(vocabulary.slice(0, 100)));
      form.append("bias_score", this.biasScore.toFixed(1));
    }

    let response: Response;
    try {
      response = await this.fetchFn(GNANI_STT_URL, {
        method: "POST",
        headers: { "X-API-Key-ID": this.apiKey },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs), // given directly to fetch (not via a cloned Request), so it is honoured
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new SpeechError("TIMEOUT", `The speech service did not answer within ${Math.round(this.timeoutMs / 1000)} seconds. Try again or edit manually.`);
      }
      console.error("gnani transcription network error:", this.redact(error instanceof Error ? error.message : String(error)));
      throw new SpeechError("UNAVAILABLE", "Could not reach the speech service. Check the connection and try again.");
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
