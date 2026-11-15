import { assertBodySize, errorResponse } from "@/server/http";
import { authenticated } from "@/server/route";
import { ServiceError } from "@/server/service";
import { REPLY_LANGUAGES, type ReplyLanguage } from "@/server/voice/language";

/**
 * Reads one of the assistant's replies aloud (D-076): JSON { text, language? } → audio, in the reply's language (D-082). Signed-in callers only; the text is the
 * app's own reply (at most a few hundred characters) and nothing is stored. FEATURE_DISABLED when no speech service is
 * configured — the page then uses the browser's own voice. `GET /api/voice/transcriptions` says which one is used.
 */
export async function POST(request: Request) {
  try {
    const service = await authenticated(request);
    assertBodySize(request, 4_096);
    const body = (await request.json().catch(() => null)) as { text?: unknown; language?: unknown } | null;
    if (typeof body?.text !== "string") throw new ServiceError("VALIDATION_FAILED", "Send the reply as 'text'.");
    // The reply's language (D-082) picks the voice; anything else is ignored rather than passed on.
    const language = typeof body.language === "string" && (REPLY_LANGUAGES as readonly string[]).includes(body.language) ? (body.language as ReplyLanguage) : undefined;
    const { audio, mimeType, spokenAs, fallback, timings } = await service.speak(body.text, language);
    return new Response(Buffer.from(audio), {
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        // Which language code and voice actually spoke it, and whether that was a fallback (never pretended).
        ...(spokenAs ? { "X-Speech-Language": spokenAs.language, "X-Speech-Voice": spokenAs.voice } : {}),
        ...(fallback ? { "X-Speech-Fallback": "1" } : {}),
        // Durations only (ms): quota reservation, provider, settling (measuring the 2026-11-15 slow replies).
        ...(timings ? { "Server-Timing": `quota;dur=${timings.quotaMs}, provider;dur=${timings.providerMs}, settle;dur=${timings.settleMs}` } : {}),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
