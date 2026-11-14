import { assertBodySize, errorResponse } from "@/server/http";
import { authenticated } from "@/server/route";
import { ServiceError } from "@/server/service";
import { REPLY_LANGUAGES, type ReplyLanguage } from "@/server/voice/language";

/**
 * D-126: one of the assistant's replies read aloud as a stream of MP3 bytes, so playing can start before the whole
 * reply is made. The same limits, reservation and rules as `POST /api/voice/speech`; FEATURE_DISABLED unless
 * TTS_STREAMING=on with a speech service that can stream. Nothing is stored.
 */
export async function POST(request: Request) {
  try {
    const service = await authenticated(request);
    assertBodySize(request, 4_096);
    const body = (await request.json().catch(() => null)) as { text?: unknown; language?: unknown } | null;
    if (typeof body?.text !== "string") throw new ServiceError("VALIDATION_FAILED", "Send the reply as 'text'.");
    const language = typeof body.language === "string" && (REPLY_LANGUAGES as readonly string[]).includes(body.language) ? (body.language as ReplyLanguage) : undefined;
    const { stream, mimeType, spokenAs } = await service.speakStream(body.text, language);
    return new Response(stream, {
      headers: { "Content-Type": mimeType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Speech-Language": spokenAs.language, "X-Speech-Voice": spokenAs.voice },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
