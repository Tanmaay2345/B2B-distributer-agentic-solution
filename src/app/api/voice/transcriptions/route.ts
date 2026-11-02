import { assertBodySize, handle, readForm } from "@/server/http";
import { authenticated, scoped } from "@/server/route";
import { ServiceError } from "@/server/service";
import { MAX_AUDIO_BYTES } from "@/server/voice/ports";

/** Whether voice input is on for this installation and which provider transcribes it (signed-in callers only). */
export async function GET(request: Request) {
  return handle(async () => scoped(request).voiceInfo());
}

/**
 * Transcribe a short voice command (multipart: audio, language?, requestId?, batchId?).
 * With batchId (must belong to the caller's organisation), names on that document are sent as recognition hints.
 * Returns { transcription }; the audio itself is not stored.
 */
export async function POST(request: Request) {
  return handle(async () => {
    const service = await authenticated(request); // before the body is read
    assertBodySize(request, MAX_AUDIO_BYTES);
    const form = await readForm(request);
    const audio = form.get("audio");
    if (!(audio instanceof File)) throw new ServiceError("EMPTY_FILE", "Attach the recording as 'audio'.");
    if (audio.size > MAX_AUDIO_BYTES) throw new ServiceError("FILE_TOO_LARGE", "The recording is too large.");
    const language = form.get("language");
    const requestId = form.get("requestId");
    const batchId = form.get("batchId");
    const transcription = await service.transcribe({
      audio: new Uint8Array(await audio.arrayBuffer()),
      language: typeof language === "string" && language ? language : undefined,
      requestId: typeof requestId === "string" && requestId ? requestId.slice(0, 80) : undefined,
      batchId: typeof batchId === "string" && batchId ? batchId.slice(0, 80) : undefined,
    });
    return { transcription };
  });
}
