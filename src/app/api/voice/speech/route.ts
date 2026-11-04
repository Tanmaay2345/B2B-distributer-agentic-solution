import { assertBodySize, errorResponse } from "@/server/http";
import { authenticated } from "@/server/route";
import { ServiceError } from "@/server/service";

/**
 * Reads one of the assistant's replies aloud (D-076): JSON { text } → audio. Signed-in callers only; the text is the
 * app's own reply (at most a few hundred characters) and nothing is stored. FEATURE_DISABLED when no speech service is
 * configured — the page then uses the browser's own voice. `GET /api/voice/transcriptions` says which one is used.
 */
export async function POST(request: Request) {
  try {
    const service = await authenticated(request);
    assertBodySize(request, 4_096);
    const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
    if (typeof body?.text !== "string") throw new ServiceError("VALIDATION_FAILED", "Send the reply as 'text'.");
    const { audio, mimeType } = await service.speak(body.text);
    return new Response(Buffer.from(audio), { headers: { "Content-Type": mimeType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return errorResponse(error);
  }
}
