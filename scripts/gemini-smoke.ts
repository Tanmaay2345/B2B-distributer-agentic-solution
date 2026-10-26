/**
 * ONE minimal Gemini request to check the configuration (key, project, model id) and measure latency.
 *
 *   node --env-file-if-exists=.env.local --conditions=react-server --import tsx scripts/gemini-smoke.ts --allow-paid [--timeout 60]
 *   node --env-file-if-exists=.env.local --conditions=react-server --import tsx scripts/gemini-smoke.ts --allow-paid --lookup [--timeout 30]
 *
 *   node --env-file-if-exists=.env.local --conditions=react-server --import tsx scripts/gemini-smoke.ts --allow-paid --generate-content [--timeout 30]
 *
 * --generate-content: one tiny generation through `POST /v1beta/models/<model>:generateContent`
 * instead of the Interactions endpoint (prompt "Reply with OK", no document), to see whether the
 * delay is specific to Interactions. Plain fetch: no retries; the key goes in the header.
 *
 * --lookup: instead of generating, one `GET /v1beta/models/<model>` (models.get: model metadata only,
 * no generation, no tokens) on the same host with the same key, to separate a slow network path or
 * authentication from slow generation. The key goes in the `x-goog-api-key` header, never the URL.
 *
 * Tiny fixed text input (no document), JSON-schema answer parsed and checked, `store: false`,
 * SDK retries OFF (exactly one HTTP request), a time limit that cancels the HTTP request
 * (geminiFetch keeps the signal attached). Prints only timings, HTTP status, token usage, service
 * tier and safe error details (D-047); never the key or request headers. Exit code 0 = valid
 * answer, 1 = anything else, 2 = refused before sending.
 * `--base-url http://127.0.0.1:<port>` (loopback only) is for offline verification of this script.
 */
import { GoogleGenAI } from "@google/genai";
import { traceFetch, formatAttempts } from "@/eval/http-trace";
import { GeminiExtractor } from "@/server/extractors/gemini";
import { describeGeminiError, isHardQuota, providerErrorFromBody, type ProviderErrorDetails } from "@/server/extractors/gemini-errors";
import { geminiFetch, withRequestSignal } from "@/server/extractors/gemini-fetch";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  if (!process.argv.includes("--allow-paid")) {
    console.error("Refusing: this sends one real request to Google. Re-run with --allow-paid only after approval.");
    return 2;
  }
  const timeoutS = arg("timeout") === undefined ? 60 : Number(arg("timeout"));
  if (!Number.isInteger(timeoutS) || timeoutS < 10 || timeoutS > 600) {
    console.error("--timeout takes a whole number of seconds from 10 to 600.");
    return 2;
  }
  const baseUrl = arg("base-url");
  if (baseUrl !== undefined && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(baseUrl)) {
    console.error("--base-url is only for offline checks against a local server (http://127.0.0.1:<port>).");
    return 2;
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  if (!apiKey) {
    console.error("GEMINI_API_KEY is not set on this machine.");
    return 2;
  }
  let model: string;
  try {
    model = new GeminiExtractor({ apiKey, model: process.env.GEMINI_MODEL }).model; // same validation as the app
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const trace = traceFetch(globalThis.fetch);
  globalThis.fetch = trace.fetch;
  const redact = (s: string) => s.split(apiKey).join("[REDACTED]");
  if (process.argv.includes("--lookup")) return lookup({ apiKey, model, baseUrl, timeoutS, trace, redact });
  if (process.argv.includes("--generate-content")) return generateContent({ apiKey, model, baseUrl, timeoutS, trace, redact });
  const client = new GoogleGenAI({ apiKey, httpOptions: { fetch: geminiFetch, ...(baseUrl ? { baseUrl } : {}) } });
  const signal = AbortSignal.timeout(timeoutS * 1000);
  const startedAt = new Date();
  const started = performance.now();
  const total = () => ((performance.now() - started) / 1000).toFixed(1);
  console.log(`Model: ${model} · ${baseUrl ? "LOCAL TEST SERVER" : "Google"} · one request · SDK retries off · time limit ${timeoutS} s (cancels the request)`);
  console.log(`Started: ${startedAt.toISOString()}`);
  let ok = false;
  let outcome: string;
  let extra = "";
  try {
    const interaction = (await withRequestSignal(signal, () =>
      client.interactions.create(
        {
          model,
          input: 'This is a connectivity test. Answer with JSON {"reply": "OK"}.',
          response_format: { type: "text", mime_type: "application/json", schema: { type: "object", properties: { reply: { type: "string" } }, required: ["reply"], additionalProperties: false } },
          generation_config: { thinking_level: "low", max_output_tokens: 1024 },
          store: false,
        } as never,
        { retries: { strategy: "none" }, signal } as never,
      ),
    )) as { status?: string; output_text?: string; service_tier?: string; usage?: Record<string, number> };
    let answer = "not valid JSON";
    try {
      const v = JSON.parse(interaction.output_text ?? "") as { reply?: unknown };
      if (typeof v.reply === "string") {
        answer = `valid JSON, reply="${v.reply.slice(0, 20)}"`;
        ok = interaction.status === "completed";
      } else answer = "JSON without the required field";
    } catch {
      /* stays "not valid JSON" */
    }
    const u = interaction.usage ?? {};
    outcome = `answered · interaction status ${interaction.status ?? "?"} · ${answer}`;
    extra = `Service tier: ${interaction.service_tier ?? "not reported"} · tokens: input ${u.total_input_tokens ?? "?"} · output ${u.total_output_tokens ?? "?"} · thinking ${u.total_thought_tokens ?? "?"}`;
  } catch (error) {
    const d = describeGeminiError(error, redact);
    outcome = `failed · ${category(d, signal.aborted, timeoutS)}`;
    if (!signal.aborted) extra = `Error details: ${redact(JSON.stringify(d))}`;
  }
  const a = trace.attempts[0];
  console.log(`Outcome: ${outcome}`);
  console.log(`HTTP status: ${a?.status ?? "none"} · first response (headers): ${a?.headersSeconds != null ? `${a.headersSeconds.toFixed(1)} s` : "—"} · total: ${total()} s`);
  if (extra) console.log(extra);
  for (const line of formatAttempts(trace.attempts)) console.log(line);
  return ok ? 0 : 1;
}

/** One models.get request: no generation. Same summary format as the generation test. */
async function lookup(o: { apiKey: string; model: string; baseUrl: string | undefined; timeoutS: number; trace: ReturnType<typeof traceFetch>; redact: (s: string) => string }): Promise<number> {
  const url = `${(o.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/$/, "")}/v1beta/models/${o.model}`;
  const signal = AbortSignal.timeout(o.timeoutS * 1000);
  console.log(`Model lookup (no generation): GET ${o.baseUrl ? "LOCAL TEST SERVER" : "Google"} /v1beta/models/${o.model} · one request · time limit ${o.timeoutS} s (cancels the request)`);
  console.log(`Started: ${new Date().toISOString()}`);
  const started = performance.now();
  let ok = false;
  let outcome: string;
  let extra = "";
  try {
    const res = await fetch(url, { method: "GET", headers: { "x-goog-api-key": o.apiKey }, signal });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* reported below */
    }
    if (res.ok) {
      const m = (body ?? {}) as Record<string, unknown>;
      ok = m.name === `models/${o.model}`;
      outcome = ok ? "answered · model found" : `answered · unexpected body (${body === null ? "not JSON" : `name ${JSON.stringify(m.name ?? null)}`})`;
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods.join(", ") : "?";
      extra = `Model: name ${String(m.name ?? "?")} · display name ${String(m.displayName ?? "?")} · version ${String(m.version ?? "?")} · input limit ${String(m.inputTokenLimit ?? "?")} · output limit ${String(m.outputTokenLimit ?? "?")} · methods ${methods}`;
    } else {
      const d = providerErrorFromBody(body, res.status, res.headers, o.redact);
      outcome = `failed · ${category(d, false, o.timeoutS)}`;
      extra = `Error details: ${o.redact(JSON.stringify(d))}`;
    }
  } catch (error) {
    const d = describeGeminiError(error, o.redact);
    outcome = `failed · ${category(d, signal.aborted, o.timeoutS)}`;
    if (!signal.aborted) extra = `Error details: ${o.redact(JSON.stringify(d))}`;
  }
  const a = o.trace.attempts[0];
  console.log(`Outcome: ${outcome}`);
  console.log(`HTTP status: ${a?.status ?? "none"} · first response (headers): ${a?.headersSeconds != null ? `${a.headersSeconds.toFixed(1)} s` : "—"} · total: ${((performance.now() - started) / 1000).toFixed(1)} s`);
  if (extra) console.log(extra);
  for (const line of formatAttempts(o.trace.attempts)) console.log(line);
  return ok ? 0 : 1;
}

/** One tiny generateContent request (no document). Same summary format as the other modes. */
async function generateContent(o: { apiKey: string; model: string; baseUrl: string | undefined; timeoutS: number; trace: ReturnType<typeof traceFetch>; redact: (s: string) => string }): Promise<number> {
  const url = `${(o.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/$/, "")}/v1beta/models/${o.model}:generateContent`;
  const signal = AbortSignal.timeout(o.timeoutS * 1000);
  console.log(`generateContent: POST ${o.baseUrl ? "LOCAL TEST SERVER" : "Google"} /v1beta/models/${o.model}:generateContent · prompt "Reply with OK" · one request, no retries · time limit ${o.timeoutS} s (cancels the request)`);
  console.log(`Started: ${new Date().toISOString()}`);
  const started = performance.now();
  let ok = false;
  let outcome: string;
  let extra = "";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": o.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }] }),
      signal,
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* reported below */
    }
    if (res.ok) {
      const b = (body ?? {}) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; usageMetadata?: Record<string, number>; modelVersion?: string };
      const c = b.candidates?.[0];
      const reply = (c?.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === "string").map((p) => p.text).join("").trim();
      ok = reply.length > 0;
      outcome = ok ? `answered · reply "${reply.slice(0, 20)}" · finish ${c?.finishReason ?? "?"}` : `answered · no text (${body === null ? "not JSON" : `finish ${c?.finishReason ?? "?"}`})`;
      const u = b.usageMetadata ?? {};
      extra = `Model version: ${b.modelVersion ?? "not reported"} · service tier header: ${res.headers.get("x-gemini-service-tier") ?? "not sent"} · tokens: input ${u.promptTokenCount ?? "?"} · output ${u.candidatesTokenCount ?? "?"} · thinking ${u.thoughtsTokenCount ?? 0} · total ${u.totalTokenCount ?? "?"}`;
    } else {
      const d = providerErrorFromBody(body, res.status, res.headers, o.redact);
      outcome = `failed · ${category(d, false, o.timeoutS)}`;
      extra = `Error details: ${o.redact(JSON.stringify(d))}`;
    }
  } catch (error) {
    const d = describeGeminiError(error, o.redact);
    outcome = `failed · ${category(d, signal.aborted, o.timeoutS)}`;
    if (!signal.aborted) extra = `Error details: ${o.redact(JSON.stringify(d))}`;
  }
  const a = o.trace.attempts[0];
  console.log(`Outcome: ${outcome}`);
  console.log(`HTTP status: ${a?.status ?? "none"} · first response (headers): ${a?.headersSeconds != null ? `${a.headersSeconds.toFixed(1)} s` : "—"} · total: ${((performance.now() - started) / 1000).toFixed(1)} s`);
  if (extra) console.log(extra);
  for (const line of formatAttempts(o.trace.attempts)) console.log(line);
  return ok ? 0 : 1;
}

function category(d: ProviderErrorDetails, timedOut: boolean, timeoutS: number): string {
  return timedOut
    ? `time limit reached (${timeoutS} s): request cancelled`
    : d.kind === "network" ? `network / connection${d.causeCodes.length ? ` (${d.causeCodes.join(", ")})` : ""}`
    : d.httpStatus === 401 || d.httpStatus === 403 ? "authentication / permission"
    : d.httpStatus === 404 ? "model not found / not available to this project"
    : d.httpStatus === 429 ? (isHardQuota(d) ? "quota used up (daily or zero limit)" : "rate limit / quota")
    : d.httpStatus === 400 ? "invalid request"
    : d.httpStatus !== null && d.httpStatus >= 500 ? "Google server error"
    : "other";
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
