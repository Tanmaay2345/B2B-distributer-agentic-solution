import "server-only";
import { GNANI_REPLY_VOICE, type ReplyLanguage } from "./language";
import { SpeechError, type TextToSpeech } from "./ports";

/**
 * Gnani Timbre text-to-speech over REST (D-076), for the assistant's spoken Hinglish replies.
 *
 * Contract from docs.gnani.ai/api/TTS/tts-inference (read 2026-11-04):
 *   POST https://api.vachana.ai/api/v1/tts/inference, JSON, header X-API-Key-ID
 *   { text, model: "timbre-v2.5" | "timbre-v3.0", voice (from that model's catalog), language ("hi-en" = Hinglish,
 *     code-mixed Hindi–English), speed 0.85–1.15, audio_config { container: "mp3" | "wav" | …, sample_rate, bitrate } }
 *   200 → binary audio; 400 invalid parameter, 401/403/429 auth and rate limit (one active request at a time), 500/503.
 * Server-side only; the key is never logged or returned. Opt-in: TTS_PROVIDER=gnani.
 *
 * Language-matched replies (D-082; docs.gnani.ai/api/TTS/available-voices, read 2026-11-05): `language` accepts auto,
 * hi-IN, en-IN, hi-en, pa-IN, … and each timbre-v2.5 voice has a recommended language — English Kaveri, Hindi Nalini,
 * Hinglish Poorvi, Punjabi Mehuli. A reply is spoken with its language's code and voice (GNANI_REPLY_VOICE). If Gnani
 * rejects that pair (400), the reply is spoken once more with the documented `auto` language and the default voice,
 * and the answer says so (`fallback`): the caller can tell the person rather than pretend.
 */
export const GNANI_TTS_URL = "https://api.vachana.ai/api/v1/tts/inference";
export type GnaniTtsModel = "timbre-v2.5" | "timbre-v3.0";
const TIMEOUT_MS = 20_000;

export interface GnaniTtsOptions {
  apiKey?: string;
  /** Default "timbre-v2.5"; voices belong to one model. */
  model?: GnaniTtsModel;
  /** Default "Nalini", a documented timbre-v2.5 voice. */
  voice?: string;
  /** Default "hi-en" (Hinglish). */
  language?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class GnaniTextToSpeech implements TextToSpeech {
  readonly provider = "gnani";
  private apiKey: string;
  private model: GnaniTtsModel;
  private voice: string;
  private language: string;
  private fetchFn: typeof fetch;
  private timeoutMs: number;

  constructor(options: GnaniTtsOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.model = options.model ?? "timbre-v2.5";
    this.voice = options.voice?.trim() || "Nalini";
    this.language = options.language?.trim() || "hi-en";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    if (this.model !== "timbre-v2.5" && this.model !== "timbre-v3.0") throw new Error(`Unsupported Gnani TTS model "${String(this.model)}" (documented: timbre-v2.5, timbre-v3.0).`);
  }

  readonly gatesRequests = true;

  async synthesize({ text, language, beforeRequest }: { text: string; language?: ReplyLanguage; beforeRequest?: () => Promise<void> }) {
    if (!this.apiKey) throw new SpeechError("NOT_CONFIGURED", "Spoken replies are not configured: GNANI_API_KEY is not set on the server.");
    // Hinglish (or no language given) keeps the configured voice; other languages use their documented voice.
    const wanted = language && language !== "hinglish" ? GNANI_REPLY_VOICE[language] : { language: this.language, voice: this.voice };
    try {
      await beforeRequest?.();
      return { ...(await this.request(text, wanted)), spokenAs: wanted, fallback: false };
    } catch (error) {
      if (!(error instanceof SpeechError) || error.code !== "FAILED" || !language || language === "hinglish") throw error;
      // The language's own voice was refused: once more with Gnani's documented auto-detect and the default voice.
      const fallback = { language: "auto", voice: this.voice };
      await beforeRequest?.(); // the second request needs its own permission
      return { ...(await this.request(text, fallback)), spokenAs: fallback, fallback: true };
    }
  }

  private async request(text: string, spoken: { language: string; voice: string }) {
    let response: Response;
    try {
      response = await this.fetchFn(GNANI_TTS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key-ID": this.apiKey },
        body: JSON.stringify({
          text,
          model: this.model,
          voice: spoken.voice,
          language: spoken.language,
          speed: 1.0,
          audio_config: { container: "mp3", sample_rate: 24000, num_channels: 1, bitrate: "64k" },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new SpeechError("TIMEOUT", `The speech service did not answer within ${Math.round(this.timeoutMs / 1000)} seconds.`);
      }
      console.error("gnani tts network error:", this.redact(error instanceof Error ? error.message : String(error)));
      throw new SpeechError("UNAVAILABLE", "Could not reach the speech service.");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new SpeechError("AUTH", "The speech service rejected the server's credentials. Check GNANI_API_KEY.");
      if (response.status === 429) throw new SpeechError("RATE_LIMITED", "The speech service is busy. The reply is shown as text.");
      if (response.status === 400) throw new SpeechError("FAILED", "The speech service could not read this reply aloud.");
      if (response.status >= 500) throw new SpeechError("UNAVAILABLE", `The speech service is temporarily unavailable (${response.status}).`);
      throw new SpeechError("FAILED", `The speech service returned an error (${response.status}).`);
    }
    const audio = new Uint8Array(await response.arrayBuffer());
    if (audio.length === 0) throw new SpeechError("FAILED", "The speech service returned no audio.");
    return { audio, mimeType: "audio/mpeg" as const };
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[REDACTED]") : text;
  }
}
