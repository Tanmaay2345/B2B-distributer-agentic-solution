import "server-only";
import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { ExtractionOutputSchema, type ExtractionOutput } from "@/domain/extraction";
import { ExtractionError, ProviderCallRefused, type Extractor, type ExtractorInput, type ProviderAttemptRecord, type ProviderTokens } from "../ports";
import { describeGeminiError, isHardQuota, type ProviderErrorDetails } from "./gemini-errors";
import { geminiFetch, withRequestSignal } from "./gemini-fetch";
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_USER_PROMPT } from "./prompt";
import { DOCUMENT_TYPES } from "@/domain/types";

/**
 * Google Gemini extraction (D-019). PREPARED, NOT ACTIVE: used only when
 * EXTRACTION_PROVIDER=gemini, which is not approved yet (DESIGN.md §E.11).
 *
 * Request shape follows the official Interactions API docs (verified 2026-10-19):
 * inline base64 image/PDF, JSON-schema `response_format`, `store: false` so
 * Google does not keep the interaction for later retrieval.
 * Runs on the server only — the API key must never reach the browser.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/** Accepts API model codes only (e.g. "gemini-3.8-flash"), never display names like "Gemini 3.8 Flash". */
export function validGeminiModel(configured: string | undefined): string {
  const model = configured?.trim() || DEFAULT_GEMINI_MODEL;
  if (!/^gemini-[a-z0-9.-]+$/.test(model)) {
    throw new Error(`GEMINI_MODEL "${model}" is not a valid Gemini model id.`);
  }
  return model;
}

/** Inline requests (prompt + base64 bytes) are limited to 20 MB by the API. */
const MAX_INLINE_BASE64_CHARS = 19 * 1024 * 1024;

type Field = { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };

const FIELD: Field = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["present", "unclear", "missing", "not_applicable"] },
    value: { type: ["string", "null"] },
    raw: { type: ["string", "null"] },
  },
  required: ["status", "value", "raw"],
  additionalProperties: false,
};

const ROW = {
  type: "object",
  properties: {
    product_name: FIELD,
    quantity: FIELD,
    unit: FIELD,
    selling_rate: FIELD,
    discount_or_scheme: FIELD,
  },
  required: ["product_name", "quantity", "unit", "selling_rate", "discount_or_scheme"],
  additionalProperties: false,
};

/**
 * JSON Schema sent to Gemini, mirroring `ExtractionOutputSchema` and using only
 * the documented subset (object/array/string/boolean/null, enum, required).
 * A test keeps the two in sync; the zod schema remains the gatekeeper.
 */
export const GEMINI_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    is_sales_document: { type: "boolean" },
    document_type: { type: "string", enum: [...DOCUMENT_TYPES] },
    document_date: FIELD,
    retailer_groups: {
      type: "array",
      items: {
        type: "object",
        properties: { retailer_name: FIELD, delivery_date_or_instructions: FIELD, retailer_address: FIELD, retailer_phone: FIELD, rows: { type: "array", items: ROW } },
        required: ["retailer_name", "delivery_date_or_instructions", "retailer_address", "retailer_phone", "rows"],
        additionalProperties: false,
      },
    },
    unassigned_rows: { type: "array", items: ROW },
    document_notes: { type: "array", items: { type: "string" } },
  },
  required: ["is_sales_document", "document_type", "document_date", "retailer_groups", "unassigned_rows", "document_notes"],
  additionalProperties: false,
} as const;

/** Token counts reported by Gemini for one extraction (used to measure cost). */
export interface GeminiUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtTokens: number | null;
  totalTokens: number | null;
}

type InteractionResult = {
  status: string;
  /** The model Google says answered (a retired alias can be routed to another model). */
  model?: unknown;
  output_text?: string;
  usage?: { total_input_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number; total_tokens?: number };
};

/** Per-request options passed to the SDK: its own retries are off (we retry explicitly), and `signal` cancels the request. */
export interface GeminiRequestOptions {
  retries: { strategy: "none" };
  signal: AbortSignal;
}

/** The part of the SDK client this adapter uses (lets tests inject a fake; no network). */
export interface GeminiClient {
  interactions: {
    create(params: Record<string, unknown>, options?: GeminiRequestOptions): Promise<InteractionResult>;
  };
}

/** One HTTP request to Gemini, as seen by the adapter (safe to log: no key, no document content). */
export interface GeminiAttempt {
  n: number;
  /** Seconds after extract() started. */
  startedSeconds: number;
  seconds: number;
  outcome: "answered" | "error" | "timed_out";
  error: ProviderErrorDetails | null;
  /** How long the adapter waited before the next attempt (null: no further attempt). */
  waitSeconds: number | null;
  /** Why there was no further attempt, when this attempt failed. */
  stopReason: string | null;
}

export interface GeminiExtractorOptions {
  apiKey?: string;
  model?: string;
  /** Injected in tests only. */
  client?: GeminiClient;
  /** Longest wait for Gemini's answer, retries included (default 120 s, below the 5-minute "stuck reading" limit). */
  timeoutMs?: number;
  /** Total requests per extraction, first one included (default GEMINI_MAX_ATTEMPTS). */
  maxAttempts?: number;
  /** Injected in tests only. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  /** Injected in tests only: points the real SDK client at a local test server. */
  baseUrl?: string;
}

/** Default answer time limit: a hung request becomes a retryable failure instead of a stuck document. */
export const GEMINI_TIMEOUT_MS = 120_000;

/**
 * D-135: the most a reading may write. Gemini counts its thinking against this limit, so the room left for the answer
 * shrinks as thinking grows. Measured on a real synthetic slip (6 lines, 3 retailers): about 1,535 answer tokens and
 * 680–1,210 thinking tokens, so roughly 200–250 answer tokens per line including each retailer's fields. That puts one
 * reading's ceiling near 55–70 lines: an ESTIMATE from one slip, not a measured limit (docs/large-documents.md).
 */
export const GEMINI_MAX_OUTPUT_TOKENS = 16_000;
/** A reply that does not parse after using this share of the limit is treated as cut off, not as malformed. */
export const GEMINI_OUTPUT_CAP_SHARE = 0.95;
const TOO_LONG_MESSAGE = "This document has more lines than one reading can return, so Gemini's answer was cut off and nothing was saved. Split it into smaller uploads (fewer pages, or one part of the photo at a time) and read each part.";

/** True when a reply used (almost) all of the output limit: a parse failure then means truncation. */
export function nearOutputCap(usage: { total_output_tokens?: number; total_thought_tokens?: number } | undefined, cap = GEMINI_MAX_OUTPUT_TOKENS): boolean {
  if (!usage) return false;
  return (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0) >= cap * GEMINI_OUTPUT_CAP_SHARE;
}

/**
 * Retry policy (D-047, D-114): the SDK's hidden retries are off. At most GEMINI_MAX_ATTEMPTS requests per
 * extraction, only for transient failures (408, 429, 5xx, connection errors), never for a daily or
 * zero quota or a permanent error (400, 401, 403, 404). The wait is Google's own Retry-After / RetryInfo when
 * given, else base × 2^(n-1) with ±25 % jitter: base 1 s, or GEMINI_BUSY_BACKOFF_MS when Google says the model is
 * overloaded (503 / UNAVAILABLE), because an immediate retry into the same overload rarely helps (D-111: two readings,
 * each two 503s about a second apart). No retry is started if the wait exceeds GEMINI_MAX_PROVIDER_WAIT_MS or would
 * leave less than GEMINI_MIN_ATTEMPT_MS before the overall time limit, so the reading always ends within it.
 */
export const GEMINI_MAX_ATTEMPTS = 3;
export const GEMINI_BUSY_BACKOFF_MS = 4_000;
export const GEMINI_MAX_PROVIDER_WAIT_MS = 60_000;
export const GEMINI_MIN_ATTEMPT_MS = 15_000;
const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504]);

export class GeminiExtractor implements Extractor {
  readonly provider = "gemini";
  readonly model: string;
  readonly demo = false;
  readonly gatesRequests = true;
  /** Usage of the most recent completed request (billed even if its output is later rejected). */
  lastUsage: GeminiUsage | null = null;
  /** Every request of the most recent extraction, with safe error details and waits. */
  lastAttempts: GeminiAttempt[] = [];
  private apiKey: string;
  private client: GeminiClient | null;
  private timeoutMs: number;
  private maxAttempts: number;
  private sleep: (ms: number) => Promise<void>;
  private random: () => number;
  private now: () => number;
  private baseUrl: string | undefined;

  constructor(options: GeminiExtractorOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.model = validGeminiModel(options.model);
    this.client = options.client ?? null; // real client is created lazily, never at startup
    this.timeoutMs = options.timeoutMs ?? GEMINI_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? GEMINI_MAX_ATTEMPTS);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.baseUrl = options.baseUrl;
  }

  async extract(input: ExtractorInput): Promise<ExtractionOutput> {
    const attempts: GeminiAttempt[] = [];
    const answer: { servedModel: string | null; tokens: ProviderTokens | null } = { servedModel: null, tokens: null };
    try {
      return await this.read(input, attempts, answer);
    } finally {
      // Succeeded or not, every request of this reading goes to the audit trail (D-114). Local to this reading, so two
      // readings at the same time never mix their attempts.
      input.onAttempts?.(attempts.map((a, i) => attemptRecord(a, i === attempts.length - 1 && a.outcome === "answered" ? answer : null)));
    }
  }

  private async read({ bytes, mimeType, beforeRequest, onUsage }: ExtractorInput, attempts: GeminiAttempt[], answer: { servedModel: string | null; tokens: ProviderTokens | null }): Promise<ExtractionOutput> {
    if (!this.apiKey && !this.client) {
      throw new ExtractionError("Gemini extraction is not configured: GEMINI_API_KEY is not set on the server.", "not_configured");
    }
    const data = Buffer.from(bytes).toString("base64");
    if (data.length > MAX_INLINE_BASE64_CHARS) {
      throw new ExtractionError("This file is too large for Gemini inline input (20 MB request limit). Upload a smaller photo or a shorter PDF.", "document_too_large");
    }
    const media =
      mimeType === "application/pdf"
        ? { type: "document", data, mime_type: "application/pdf" }
        : { type: "image", data, mime_type: mimeType };

    this.lastUsage = null;
    // geminiFetch keeps the cancel signal attached (the SDK's own Request clone can lose it; see gemini-fetch.ts).
    // Loaded here, not at the top: most requests never read a document, and they should not pay for this library (D-087).
    const { GoogleGenAI } = await import("@google/genai");
    this.client ??= new GoogleGenAI({ apiKey: this.apiKey, httpOptions: { fetch: geminiFetch, ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}) } }) as unknown as GeminiClient;
    const interaction = await this.send(beforeRequest, attempts, {
      model: this.model,
      system_instruction: EXTRACTION_SYSTEM_PROMPT,
      input: [{ type: "text", text: EXTRACTION_USER_PROMPT }, media],
      response_format: { type: "text", mime_type: "application/json", schema: GEMINI_RESPONSE_SCHEMA },
      generation_config: { thinking_level: "medium", max_output_tokens: GEMINI_MAX_OUTPUT_TOKENS },
      store: false,
    });

    const u = interaction.usage;
    answer.servedModel = typeof interaction.model === "string" ? interaction.model.slice(0, 80) : null;
    if (u) answer.tokens = { inputTokens: u.total_input_tokens ?? null, outputTokens: u.total_output_tokens ?? null, totalTokens: u.total_tokens ?? null };
    if (u) await onUsage?.({ inputTokens: u.total_input_tokens ?? null, outputTokens: u.total_output_tokens ?? null, totalTokens: u.total_tokens ?? null });
    this.lastUsage = u
      ? { inputTokens: u.total_input_tokens ?? null, outputTokens: u.total_output_tokens ?? null, thoughtTokens: u.total_thought_tokens ?? null, totalTokens: u.total_tokens ?? null }
      : null;

    if (interaction.status !== "completed") {
      if (interaction.status === "incomplete" || interaction.status === "budget_exceeded") {
        throw new ExtractionError(TOO_LONG_MESSAGE, "incomplete_output");
      }
      throw new ExtractionError(`Gemini did not complete the extraction (status: ${interaction.status}). Please retry.`, "incomplete_output");
    }
    if (!interaction.output_text) {
      throw new ExtractionError("Gemini returned no result. Please retry or enter the order manually.", "malformed_output");
    }
    // A reply cut at the output limit can still say "completed" (D-135): it then fails to parse, and that is truncation.
    const cutOff = nearOutputCap(u);
    let parsed: unknown;
    try {
      parsed = JSON.parse(interaction.output_text);
    } catch {
      if (cutOff) throw new ExtractionError(TOO_LONG_MESSAGE, "incomplete_output");
      throw new ExtractionError("Gemini's result was not valid JSON. Please retry or enter the order manually.", "malformed_output");
    }
    // The domain only ever sees schema-valid data; anything else is rejected, never repaired by guessing.
    const checked = ExtractionOutputSchema.safeParse(parsed);
    if (!checked.success) {
      if (cutOff) throw new ExtractionError(TOO_LONG_MESSAGE, "incomplete_output");
      throw new ExtractionError("Gemini's result did not match the expected structure. Please retry or enter the order manually.", "malformed_output");
    }
    return checked.data;
  }

  /**
   * Sends the request with explicit, bounded retries inside one overall time limit. When the limit
   * is reached the in-flight request is cancelled (AbortSignal, kept attached by geminiFetch) and the
   * document is marked failed, ready for a retry. A request Google already started may still be billed.
   */
  private async send(beforeRequest: ExtractorInput["beforeRequest"], attempts: GeminiAttempt[], params: Record<string, unknown>): Promise<InteractionResult> {
    const client = this.client!;
    const t0 = this.now();
    const at = () => (this.now() - t0) / 1000;
    const deadline = t0 + this.timeoutMs;
    const controller = new AbortController();
    const timeoutError = new ExtractionError(`Gemini did not answer within ${Math.round(this.timeoutMs / 1000)} s (the service may be busy). Nothing was read. Retry in a few minutes, or enter the order manually.`, "provider_timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, this.timeoutMs);
    });
    expired.catch(() => undefined);
    this.lastAttempts = attempts; // the eval script reads the most recent reading's attempts
    try {
      for (let n = 1; ; n++) {
        const attempt: GeminiAttempt = { n, startedSeconds: at(), seconds: 0, outcome: "answered", error: null, waitSeconds: null, stopReason: null };
        attempts.push(attempt);
        // Every request needs its own permission (D-085): a refused retry ends with the error that caused it, unsent.
        try {
          await beforeRequest?.(n);
        } catch (error) {
          const previous = attempts[n - 2]?.error;
          attempt.outcome = "error";
          attempt.stopReason = "request not permitted";
          if (error instanceof ProviderCallRefused && previous) throw this.toExtractionError(previous);
          throw error;
        }
        const request = withRequestSignal(controller.signal, () => client.interactions.create(params, { retries: { strategy: "none" }, signal: controller.signal }));
        request.catch(() => undefined); // a late failure after the time limit must not become an unhandled rejection
        try {
          const result = await Promise.race([request, expired]);
          attempt.seconds = at() - attempt.startedSeconds;
          return result;
        } catch (error) {
          attempt.seconds = at() - attempt.startedSeconds;
          if (controller.signal.aborted) {
            attempt.outcome = "timed_out";
            attempt.stopReason = "time limit reached; request cancelled";
            throw this.timedOut(timeoutError, attempts);
          }
          attempt.outcome = "error";
          attempt.error = describeGeminiError(error, (t) => this.redact(t));
          const plan = this.retryPlan(attempt.error, n, deadline);
          if (typeof plan === "string") {
            attempt.stopReason = plan;
            throw this.toExtractionError(attempt.error);
          }
          attempt.waitSeconds = plan / 1000;
          await Promise.race([this.sleep(plan), expired]).catch((e) => {
            attempt.stopReason = "time limit reached while waiting to retry";
            throw e === timeoutError ? this.timedOut(timeoutError, attempts) : e;
          });
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The time limit was reached. Logs the attempts (no key, no document) and, when Google had already answered
   * 503 "high demand" or 429, says so: the model is overloaded, not silent (Preview 2026-11-02: 503 after 19 s,
   * then the retry hung until the limit).
   */
  private timedOut(fallback: ExtractionError, attempts: GeminiAttempt[]): ExtractionError {
    console.error("gemini extraction timed out:", JSON.stringify(attempts.map((a) => ({ n: a.n, seconds: Math.round(a.seconds), outcome: a.outcome, httpStatus: a.error?.httpStatus ?? null }))));
    const busy = attempts.find((a) => a.error?.httpStatus === 503 || a.error?.httpStatus === 429)?.error;
    if (!busy) return fallback;
    const said = busy.httpStatus === 503 ? (busy.status === "UNAVAILABLE" ? `HTTP 503 ("high demand")` : "HTTP 503") : "HTTP 429 (rate limit)";
    return new ExtractionError(`Gemini (${this.model}) is overloaded at Google: it answered ${said} and then did not finish within ${Math.round(this.timeoutMs / 1000)} s. Nothing was read. Retry later, or enter the order manually.`, "provider_overloaded_timeout");
  }

  /** Milliseconds to wait before the next attempt, or the reason there is none. */
  private retryPlan(d: ProviderErrorDetails, n: number, deadline: number): number | string {
    const transient = d.kind === "network" || (d.httpStatus !== null && RETRYABLE_HTTP.has(d.httpStatus));
    if (!transient) return "not a transient error";
    if (isHardQuota(d)) return "daily or zero quota: retrying cannot succeed";
    if (n >= this.maxAttempts) return `attempt limit reached (${this.maxAttempts})`;
    const asked = d.retryAfterSeconds ?? d.retryDelaySeconds;
    if (asked !== null && asked * 1000 > GEMINI_MAX_PROVIDER_WAIT_MS) return `Google asked to wait ${Math.round(asked)} s, longer than allowed`;
    const busy = d.httpStatus === 503 || d.status === "UNAVAILABLE";
    const base = busy ? GEMINI_BUSY_BACKOFF_MS : 1000;
    const wait = asked !== null ? asked * 1000 : base * 2 ** (n - 1) * (0.75 + this.random() * 0.5);
    if (this.now() + wait + GEMINI_MIN_ATTEMPT_MS > deadline) return "not enough time left before the time limit";
    return wait;
  }

  /**
   * Maps a failed request to a safe, user-facing message that says whether retrying can help.
   * Never includes the API key; the provider's own text is shown only for 400 (it names the bad field).
   */
  private toExtractionError(d: ProviderErrorDetails): ExtractionError {
    console.error("gemini extraction error:", JSON.stringify({ httpStatus: d.httpStatus, status: d.status, bodyKind: d.bodyKind, errorName: d.errorName, causeCodes: d.causeCodes, quota: d.quota, retryAfterSeconds: d.retryAfterSeconds, retryDelaySeconds: d.retryDelaySeconds, message: d.message }));
    const s = d.httpStatus;
    const category = failureCategory(d);
    if (s === 401 || s === 403) {
      return new ExtractionError("Gemini rejected the server's credentials. Check GEMINI_API_KEY and the project's API access. Retrying will not help; enter the order manually and ask an administrator.", category);
    }
    if (s === 429) {
      const wait = d.retryAfterSeconds ?? d.retryDelaySeconds;
      return new ExtractionError(
        isHardQuota(d)
          ? "Gemini quota for this project is used up (daily or zero limit). Check the project's tier and limits in AI Studio; meanwhile enter the order manually."
          : `Gemini rate limit or quota reached${wait !== null ? ` (Google asked to wait ${Math.round(wait)} s)` : ""}. Nothing was read. Wait a minute and retry, or enter the order manually.`,
        category,
      );
    }
    if (s === 400) {
      return new ExtractionError(`Gemini could not process this request: ${(d.message ?? "invalid request").slice(0, 300)}`, category);
    }
    if (s === 404) {
      return new ExtractionError(`Gemini model "${this.model}" was not found or is not available to this project (404). Check GEMINI_MODEL; retrying will not help. Enter the order manually meanwhile.`, category);
    }
    if (s !== null && s >= 500) {
      // "High demand" only when Google's own error says UNAVAILABLE; a bare 503 (no Google error body) may come from a front end.
      return new ExtractionError(
        d.status === "UNAVAILABLE"
          ? `Gemini is temporarily unavailable (${s}): the model is busy at Google (high demand). Nothing was read. Retry in a few minutes, or enter the order manually.`
          : `Gemini is temporarily unavailable (${s}). Nothing was read. Retry in a few minutes, or enter the order manually.`,
        category,
      );
    }
    if (s !== null) {
      return new ExtractionError(`Gemini request failed (${s}). Please retry.`, category);
    }
    return new ExtractionError("Could not reach Gemini. Check the server's network connection and retry.", category);
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[REDACTED]") : text;
  }
}

/**
 * The category of one failed request (D-116, recorded per attempt from D-119). The single source for both the attempt's
 * record and the error the reading ends with, so the two can never disagree.
 */
export function failureCategory(d: ProviderErrorDetails): ExtractionFailureCategory {
  const s = d.httpStatus;
  if (s === 401 || s === 403) return "credentials";
  if (s === 429) return isHardQuota(d) ? "quota_exhausted" : "rate_limited";
  if (s === 400) return "invalid_request";
  if (s === 404) return "model_unavailable";
  if (s !== null && s >= 500) return s === 503 || d.status === "UNAVAILABLE" ? "provider_unavailable" : "provider_error";
  if (s === 408) return "provider_timeout";
  if (s !== null) return "provider_error";
  return "network";
}

/** An adapter attempt as the audit trail keeps it (D-114): codes and timings only, never the provider's message. */
function attemptRecord(a: GeminiAttempt, answer: { servedModel: string | null; tokens: ProviderTokens | null } | null): ProviderAttemptRecord {
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: a.n,
    startedSeconds: round(a.startedSeconds),
    seconds: round(a.seconds),
    outcome: a.stopReason === "request not permitted" ? "refused" : a.outcome,
    category: a.stopReason === "request not permitted" ? "limit_refused" : a.outcome === "timed_out" ? "provider_timeout" : a.error ? failureCategory(a.error) : null,
    httpStatus: a.error?.httpStatus ?? null,
    providerStatus: a.error?.status ?? null,
    bodyKind: a.error?.bodyKind ?? null,
    errorName: a.error?.errorName ?? null,
    causeCodes: a.error?.causeCodes ?? [],
    retryAfterSeconds: a.error?.retryAfterSeconds ?? a.error?.retryDelaySeconds ?? null,
    waitSeconds: a.waitSeconds === null ? null : round(a.waitSeconds),
    stopReason: a.stopReason,
    servedModel: answer?.servedModel ?? null,
    tokens: answer?.tokens ?? null,
  };
}
