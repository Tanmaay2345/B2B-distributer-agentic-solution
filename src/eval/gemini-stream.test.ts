import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiExtractor } from "@/server/extractors/gemini";
import { formatStreamTiming, streamingTimingClient, type StreamingSdk } from "./gemini-stream";

/** Evaluation-only streaming timing (offline: every SDK and network here is a fake). */

const FAKE_KEY = "fake-test-key-0000";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const ANSWER = JSON.stringify({ is_sales_document: true, retailer_groups: [], unassigned_rows: [], document_notes: [] });
const usage = { total_input_tokens: 1634, total_output_tokens: 1535, total_thought_tokens: 900, total_tokens: 4069 };

afterEach(() => vi.unstubAllGlobals());

/** A fake SDK whose stream advances a fake clock to each event's time (seconds). */
function fakeSdk(events: [number, unknown][], clock: { ms: number }) {
  const sent: Record<string, unknown>[] = [];
  const sdk: StreamingSdk = {
    interactions: {
      async create(params) {
        sent.push(params);
        return (async function* () {
          for (const [at, e] of events) {
            clock.ms = at * 1000;
            yield e;
          }
        })();
      },
    },
  };
  return { sdk, sent };
}

describe("streamingTimingClient", () => {
  it("sends the adapter's request plus stream: true, times each stage, and rebuilds only the answer text", async () => {
    const clock = { ms: 0 };
    const { sdk, sent } = fakeSdk(
      [
        [0.6, { event_type: "interaction.created", interaction: { id: "v1_x", status: "in_progress", created: "2026-10-23T12:00:00Z" } }],
        [0.7, { event_type: "interaction.status_update", interaction_id: "v1_x", status: "queued" }],
        [150.2, { event_type: "interaction.status_update", interaction_id: "v1_x", status: "in_progress" }],
        [150.4, { event_type: "step.start", index: 0, step: { type: "thought" } }],
        [150.5, { event_type: "step.delta", index: 0, delta: { type: "text", text: "thinking text must not leak" } }],
        [180.0, { event_type: "step.stop", index: 0 }],
        [180.1, { event_type: "step.start", index: 1, step: { type: "model_output", content: [{ type: "text", text: ANSWER.slice(0, 10) }] } }],
        [185.0, { event_type: "step.delta", index: 1, delta: { type: "text", text: ANSWER.slice(10) } }],
        [185.1, { event_type: "step.stop", index: 1 }],
        [185.2, { event_type: "interaction.completed", interaction: { id: "v1_x", status: "completed", usage, service_tier: "standard", created: "2026-10-23T12:00:00Z", updated: "2026-10-23T12:03:05Z" } }],
      ],
      clock,
    );
    const probe = streamingTimingClient(sdk, () => clock.ms);
    const extractor = new GeminiExtractor({ client: probe.client });
    const out = await extractor.extract({ bytes: PNG, mimeType: "image/png" });

    expect(out.is_sales_document).toBe(true); // validated by the unchanged adapter
    expect(extractor.lastUsage).toMatchObject({ inputTokens: 1634, outputTokens: 1535, thoughtTokens: 900 });
    expect(sent[0]).toMatchObject({ model: "gemini-3.8-flash", store: false, stream: true, generation_config: { thinking_level: "medium", max_output_tokens: 16000 } });
    const t = probe.timings[0];
    expect(t).toMatchObject({
      events: 10, firstEventSeconds: 0.6, createdEventSeconds: 0.6, firstThoughtSeconds: 150.4, firstOutputSeconds: 180.1, firstTextSeconds: 180.1,
      completedSeconds: 185.2, endSeconds: 185.2, finalStatus: "completed", serviceTier: "standard", serverSeconds: 185, errorCode: null,
    });
    expect(t.statuses).toEqual([{ status: "queued", seconds: 0.7 }, { status: "in_progress", seconds: 150.2 }]);
    const lines = formatStreamTiming(t).join("\n");
    expect(lines).toContain('"queued" +0.7 s');
    expect(lines).toContain("first event → first step 149.8 s");
    expect(lines).toContain("thinking → answer 29.7 s");
    expect(lines).toContain("service tier: standard");
    expect(JSON.stringify(t) + lines).not.toContain("thinking text"); // no text is recorded
  });

  it("an error event fails the read (code only recorded); a stream that never completes is rejected as unfinished", async () => {
    const clock = { ms: 0 };
    const failing = streamingTimingClient(fakeSdk([[1, { event_type: "interaction.created", interaction: { id: "a", status: "in_progress" } }], [2, { event_type: "error", error: { code: 503, message: `busy ${FAKE_KEY}` } }]], clock).sdk, () => clock.ms);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(new GeminiExtractor({ client: failing.client }).extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow();
    expect(failing.timings[0].errorCode).toBe("503");
    expect(JSON.stringify(failing.timings)).not.toContain(FAKE_KEY);

    const cut = streamingTimingClient(fakeSdk([[1, { event_type: "interaction.created", interaction: { id: "b", status: "in_progress" } }], [3, { event_type: "step.start", index: 0, step: { type: "model_output" } }], [4, { event_type: "step.delta", index: 0, delta: { type: "text", text: ANSWER } }]], clock).sdk, () => clock.ms);
    await expect(new GeminiExtractor({ client: cut.client }).extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/did not complete/);
    expect(cut.timings[0].completedSeconds).toBeNull();
    expect(formatStreamTiming(cut.timings[0]).join("\n")).toContain('no "queued" status');
  });

  it("works with the real SDK reading a server-sent-event stream (fake network)", async () => {
    const sse = [
      { event_type: "interaction.created", interaction: { id: "v1_y", status: "in_progress", model: "gemini-3.8-flash" } },
      { event_type: "step.start", index: 0, step: { type: "thought" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "model_output" } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: ANSWER.slice(0, 20) } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: ANSWER.slice(20) } },
      { event_type: "step.stop", index: 1 },
      { event_type: "interaction.completed", interaction: { id: "v1_y", status: "completed", usage, service_tier: "standard" } },
    ]
      .map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join("") + "event: done\ndata: [DONE]\n\n";
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      bodies.push(await req.json());
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const { GoogleGenAI } = await import("@google/genai");
    const probe = streamingTimingClient(new GoogleGenAI({ apiKey: FAKE_KEY }) as unknown as StreamingSdk);
    const out = await new GeminiExtractor({ client: probe.client, timeoutMs: 10_000 }).extract({ bytes: PNG, mimeType: "image/png" });
    expect(out.retailer_groups).toEqual([]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ stream: true, store: false, model: "gemini-3.8-flash" });
    expect(probe.timings[0]).toMatchObject({ events: 8, finalStatus: "completed", serviceTier: "standard" });
    expect(probe.timings[0].firstThoughtSeconds).not.toBeNull();
    expect(JSON.stringify(probe.timings)).not.toContain(FAKE_KEY);
  });
});
