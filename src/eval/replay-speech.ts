/**
 * EVALUATION ONLY (never wired into the app's container): a speech provider that answers with a
 * transcript Gnani already returned for exactly this audio file, matched by the file's SHA-256. Lets a
 * real recording run through the app's routes again without another paid request. An unknown file is
 * an error, never a made-up transcript.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SpeechError, type SpeechInput, type SpeechResult, type SpeechToText } from "@/server/voice/ports";

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export class ReplaySpeechToText implements SpeechToText {
  readonly provider = "replay";
  calls = 0;
  constructor(private readonly byAudioHash: Readonly<Record<string, { transcript: string; recordedLatencyMs: number | null }>>) {}

  async transcribe({ audio }: SpeechInput): Promise<SpeechResult> {
    this.calls++;
    const hit = this.byAudioHash[sha256(audio)];
    if (!hit) throw new SpeechError("EMPTY_TRANSCRIPT", "Replay: no stored transcript for this recording.");
    return { transcript: hit.transcript, providerRequestId: "replay" };
  }
}

/**
 * Stored transcripts for eval/private/voice-codemix/<id>.wav from the latest real code-mix run, for one
 * language code. Returns null when the recordings or a real run are not on this machine.
 */
export function storedCodemixTranscripts(root: string, language = "en-IN") {
  const clips = path.join(root, "eval/private/voice-codemix");
  const runs = path.join(root, "eval/results/voice/codemix/real");
  if (!existsSync(clips) || !existsSync(runs)) return null;
  const latest = readdirSync(runs).filter((f) => f.endsWith(".json")).sort().at(-1);
  if (!latest) return null;
  const run = JSON.parse(readFileSync(path.join(runs, latest), "utf8")) as { results: { id: string; language: string; transcript?: string; latencyMs?: number }[] };
  const byId: Record<string, { file: string; audio: Uint8Array; transcript: string; recordedLatencyMs: number | null }> = {};
  for (const r of run.results) {
    const file = path.join(clips, `${r.id}.wav`);
    if (r.language !== language || !r.transcript || !existsSync(file)) continue;
    byId[r.id] = { file, audio: new Uint8Array(readFileSync(file)), transcript: r.transcript, recordedLatencyMs: r.latencyMs ?? null };
  }
  return { run: latest, byId };
}
