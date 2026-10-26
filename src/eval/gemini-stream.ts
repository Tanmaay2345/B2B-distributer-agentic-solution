/**
 * Streaming timing probe for the evaluation script only (never used by the app). Wraps the real
 * SDK client so the unchanged GeminiExtractor sends its usual request with `stream: true` added,
 * then records WHEN each server event arrived: interaction created, status updates (including
 * "queued"), first thinking step, first answer step / text, completion — plus the service tier
 * and the server's own created/updated times. The streamed answer is reassembled and handed back
 * to the extractor, which validates it exactly as it does a non-streamed answer.
 * Only event types, statuses, timings and token counts are recorded; never text, keys or bodies.
 */
import type { GeminiClient, GeminiRequestOptions } from "@/server/extractors/gemini";

export interface StreamTiming {
  events: number;
  /** Seconds after the request was sent. */
  firstEventSeconds: number | null;
  createdEventSeconds: number | null;
  statuses: { status: string; seconds: number }[];
  firstThoughtSeconds: number | null;
  firstOutputSeconds: number | null;
  firstTextSeconds: number | null;
  completedSeconds: number | null;
  endSeconds: number | null;
  finalStatus: string | null;
  serviceTier: string | null;
  /** The server's own timestamps (ISO, second resolution) and the gap between them. */
  serverCreated: string | null;
  serverUpdated: string | null;
  serverSeconds: number | null;
  /** Error event code only (messages are not recorded). */
  errorCode: string | null;
}

type Usage = { total_input_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number; total_tokens?: number };
type Lifecycle = { status?: string; usage?: Usage; created?: string; updated?: string; service_tier?: string };
type StreamEvent = {
  event_type?: string;
  interaction?: Lifecycle;
  status?: string;
  usage?: Usage;
  index?: number;
  step?: { type?: string; content?: { type?: string; text?: string }[] };
  delta?: { type?: string; text?: string };
  metadata?: { total_usage?: Usage };
  error?: { code?: number | string };
};

/** The part of the real SDK client the probe calls (streaming create). */
export interface StreamingSdk {
  interactions: { create(params: Record<string, unknown>, options?: GeminiRequestOptions): Promise<AsyncIterable<unknown>> };
}

export function streamingTimingClient(sdk: StreamingSdk, now: () => number = () => performance.now()) {
  const timings: StreamTiming[] = [];
  const client: GeminiClient = {
    interactions: {
      async create(params, options) {
        const t0 = now();
        const at = () => (now() - t0) / 1000;
        const t: StreamTiming = {
          events: 0, firstEventSeconds: null, createdEventSeconds: null, statuses: [], firstThoughtSeconds: null, firstOutputSeconds: null,
          firstTextSeconds: null, completedSeconds: null, endSeconds: null, finalStatus: null, serviceTier: null,
          serverCreated: null, serverUpdated: null, serverSeconds: null, errorCode: null,
        };
        timings.push(t);
        const stream = await sdk.interactions.create({ ...params, stream: true }, options); // the adapter's retry-off + cancel options pass through
        const stepTypes = new Map<number, string>();
        let text = "";
        let usage: Usage | undefined;
        const lifecycle = (i: Lifecycle | undefined) => {
          if (!i) return;
          t.serviceTier = i.service_tier ?? t.serviceTier;
          t.serverCreated = i.created ?? t.serverCreated;
          t.serverUpdated = i.updated ?? t.serverUpdated;
          usage = i.usage ?? usage;
          if (i.status) t.finalStatus = i.status;
        };
        for await (const raw of stream) {
          const e = (raw && typeof raw === "object" && "event_type" in raw ? raw : (raw as { data?: unknown })?.data) as StreamEvent | undefined;
          if (!e?.event_type) continue;
          const s = at();
          t.events += 1;
          t.firstEventSeconds ??= s;
          switch (e.event_type) {
            case "interaction.created":
              t.createdEventSeconds ??= s;
              lifecycle(e.interaction);
              break;
            case "interaction.status_update":
              if (e.status) {
                t.statuses.push({ status: e.status, seconds: s });
                t.finalStatus = e.status;
              }
              usage = e.usage ?? usage;
              break;
            case "step.start": {
              const type = e.step?.type ?? "unknown";
              if (e.index !== undefined) stepTypes.set(e.index, type);
              if (type === "thought") t.firstThoughtSeconds ??= s;
              if (type === "model_output") {
                t.firstOutputSeconds ??= s;
                for (const c of e.step?.content ?? []) {
                  if (c.type === "text" && c.text) {
                    text += c.text;
                    t.firstTextSeconds ??= s;
                  }
                }
              }
              break;
            }
            case "step.delta":
              usage = e.metadata?.total_usage ?? usage;
              if (e.delta?.type === "text" && e.delta.text && stepTypes.get(e.index ?? -1) === "model_output") {
                text += e.delta.text;
                t.firstTextSeconds ??= s;
              }
              break;
            case "interaction.completed":
              t.completedSeconds ??= s;
              lifecycle(e.interaction);
              break;
            case "error":
              t.errorCode = e.error?.code === undefined ? "unknown" : String(e.error.code);
              break;
          }
        }
        t.endSeconds = at();
        if (t.serverCreated && t.serverUpdated) {
          const gap = (Date.parse(t.serverUpdated) - Date.parse(t.serverCreated)) / 1000;
          t.serverSeconds = Number.isFinite(gap) ? gap : null;
        }
        if (t.errorCode !== null) throw new Error(`Gemini stream reported an error event (code ${t.errorCode}).`);
        return { status: t.completedSeconds !== null ? (t.finalStatus ?? "completed") : (t.finalStatus ?? "incomplete"), output_text: text || undefined, usage };
      },
    },
  };
  return { client, timings };
}

const s = (v: number | null) => (v === null ? "—" : `+${v.toFixed(1)} s`);
const gap = (a: number | null, b: number | null) => (a === null || b === null ? "—" : `${(b - a).toFixed(1)} s`);

/** Lines safe to print: when each stage began, and the measured gaps between them (no conclusions). */
export function formatStreamTiming(t: StreamTiming): string[] {
  const queued = t.statuses.find((x) => x.status === "queued");
  const firstStep = t.firstThoughtSeconds ?? t.firstOutputSeconds;
  return [
    `Stream events: ${t.events} · first event ${s(t.firstEventSeconds)} · created ${s(t.createdEventSeconds)}` + (queued ? ` · "queued" ${s(queued.seconds)}` : " · no \"queued\" status"),
    `  statuses: ${t.statuses.length ? t.statuses.map((x) => `${x.status} ${s(x.seconds)}`).join(", ") : "none"}`,
    `  thinking started ${s(t.firstThoughtSeconds)} · answer step ${s(t.firstOutputSeconds)} · first answer text ${s(t.firstTextSeconds)} · completed ${s(t.completedSeconds)} · stream closed ${s(t.endSeconds)}`,
    `  gaps: first event → first step ${gap(t.firstEventSeconds, firstStep)} · thinking → answer ${gap(t.firstThoughtSeconds, t.firstOutputSeconds)} · answer → completed ${gap(t.firstOutputSeconds, t.completedSeconds)}`,
    `  service tier: ${t.serviceTier ?? "not reported"} · final status: ${t.finalStatus ?? "—"} · server created→updated: ${t.serverSeconds === null ? "not reported" : `${t.serverSeconds.toFixed(0)} s`}` + (t.errorCode ? ` · error event code ${t.errorCode}` : ""),
  ];
}
