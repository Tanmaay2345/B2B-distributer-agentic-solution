import { assertBodySize, handle, readForm } from "@/server/http";
import { authenticated, scoped } from "@/server/route";
import { ServiceError } from "@/server/service";
import { detectLanguage } from "@/server/voice/language";
import { MAX_AUDIO_BYTES } from "@/server/voice/ports";

/** Whether voice input is on for this installation and which provider transcribes it (signed-in callers only). */
export async function GET(request: Request) {
  return handle(async () => scoped(request).voiceInfo());
}

/**
 * Transcribe a short voice command (multipart: audio, language?, requestId?, batchId?, prefix?).
 * With batchId (must belong to the caller's organisation), names on that document are sent as recognition hints, and
 * `complete` says whether `prefix` (the words of earlier parts of the same command) plus this transcript is a complete
 * command on that document (D-081; read-only, nothing is interpreted or changed).
 * Returns { transcription, complete? }; the audio itself is not stored.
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
    const prefix = form.get("prefix");
    const transcription = await service.transcribe({
      audio: new Uint8Array(await audio.arrayBuffer()),
      language: typeof language === "string" && language ? language : undefined,
      requestId: typeof requestId === "string" && requestId ? requestId.slice(0, 80) : undefined,
      batchId: typeof batchId === "string" && batchId ? batchId.slice(0, 80) : undefined,
    });
    if (typeof batchId !== "string" || !batchId) return { transcription, language: detectLanguage(transcription.transcript) };
    const said = [typeof prefix === "string" ? prefix.slice(0, 500) : "", transcription.transcript].join(" ").trim();
    // The language of what was said so far (D-082): an error before the command is interpreted is still explained in it.
    return { transcription, complete: await service.commandComplete(batchId.slice(0, 80), said), language: detectLanguage(said) };
  });
}
