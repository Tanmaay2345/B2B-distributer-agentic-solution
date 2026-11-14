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
/**
 * D-126: streaming (docs.gnani.ai/api/TTS/tts-sse, read 2026-11-13): the same request at /api/v1/tts/sse answers with
 * Server-Sent Events — `start`, then `chunk` events whose `audio` is base64 audio to append in order, then `complete`
 * (empty audio, `is_final: true`); `error` carries `{ type, message }`. Errors before the stream are the REST codes
 * (400, 403, 429 "only 1 active request is allowed at a time", 500, 503). MP3 chunks append into one playable file.
 */
export const GNANI_TTS_SSE_URL = "https://api.vachana.ai/api/v1/tts/sse";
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

  /** D-126: the reply as a stream of MP3 bytes as Gnani makes them. One request; the language's voice, no second try. */
  async synthesizeStream({ text, language, beforeRequest }: { text: string; language?: ReplyLanguage; beforeRequest?: () => Promise<void> }) {
    if (!this.apiKey) throw new SpeechError("NOT_CONFIGURED", "Spoken replies are not configured: GNANI_API_KEY is not set on the server.");
    const spokenAs = language && language !== "hinglish" ? GNANI_REPLY_VOICE[language] : { language: this.language, voice: this.voice };
    await beforeRequest?.();
    const response = await this.send(GNANI_TTS_SSE_URL, text, spokenAs);
    if (!response.body) throw new SpeechError("FAILED", "The speech service returned no audio.");
    return { stream: sseAudio(response.body), mimeType: "audio/mpeg" as const, spokenAs };
  }

  private async request(text: string, spoken: { language: string; voice: string }) {
    const response = await this.send(GNANI_TTS_URL, text, spoken);
    const audio = new Uint8Array(await response.arrayBuffer());
    if (audio.length === 0) throw new SpeechError("FAILED", "The speech service returned no audio.");
    return { audio, mimeType: "audio/mpeg" as const };
  }

  /** One request to Gnani; a refusal becomes a SpeechError (never the key, never Gnani's text). */
  private async send(url: string, text: string, spoken: { language: string; voice: string }): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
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
    return response;
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[REDACTED]") : text;
  }
}

/**
 * Gnani's Server-Sent Events → the audio bytes, in order (D-126). Ends with `complete`; an `error` event, malformed
 * data, or the stream ending without `complete` errors the stream (part of a reply is never passed off as all of it).
 */
export function sseAudio(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  const fail = (message: string) => new SpeechError("FAILED", message);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const boundary = buffer.search(/\r?\n\r?\n/);
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
          let event = "message";
          const data: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (event === "start" || data.length === 0) continue;
          let payload: { audio?: unknown; is_final?: unknown } | null;
          try {
            payload = JSON.parse(data.join("\n")) as { audio?: unknown; is_final?: unknown };
          } catch {
            payload = null;
          }
          if (event === "error") {
            await reader.cancel().catch(() => {});
            controller.error(fail("The speech service stopped while reading the reply aloud."));
            return;
          }
          if (!payload || (payload.audio !== undefined && typeof payload.audio !== "string")) {
            await reader.cancel().catch(() => {});
            controller.error(fail("The speech service sent audio that could not be read."));
            return;
          }
          const audio = typeof payload.audio === "string" && payload.audio ? new Uint8Array(Buffer.from(payload.audio, "base64")) : null;
          if (audio?.length) controller.enqueue(audio);
          if (event === "complete" || payload.is_final === true) {
            finished = true;
            await reader.cancel().catch(() => {});
            controller.close();
            return;
          }
          if (audio?.length) return; // one chunk per pull: the reader decides the pace
          continue;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (!finished) controller.error(fail("The speech service ended the reply before it was complete."));
          else controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {});
    },
  });
}
