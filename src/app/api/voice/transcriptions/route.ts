import { assertBodySize, handle, readForm } from "@/server/http";
import { scoped } from "@/server/route";
import { ServiceError } from "@/server/service";
import { MAX_AUDIO_BYTES } from "@/server/voice/ports";

/**
 * Transcribe a short voice command (multipart: audio, language?, requestId?).
 * Returns { transcription }; the audio itself is not stored.
 */
export async function POST(request: Request) {
  return handle(async () => {
    const service = scoped(request);
    assertBodySize(request, MAX_AUDIO_BYTES);
    const form = await readForm(request);
    const audio = form.get("audio");
    if (!(audio instanceof File)) throw new ServiceError("EMPTY_FILE", "Attach the recording as 'audio'.");
    if (audio.size > MAX_AUDIO_BYTES) throw new ServiceError("FILE_TOO_LARGE", "The recording is too large.");
    const language = form.get("language");
    const requestId = form.get("requestId");
    const transcription = await service.transcribe({
      audio: new Uint8Array(await audio.arrayBuffer()),
      language: typeof language === "string" && language ? language : undefined,
      requestId: typeof requestId === "string" && requestId ? requestId.slice(0, 80) : undefined,
    });
    return { transcription };
  });
}
