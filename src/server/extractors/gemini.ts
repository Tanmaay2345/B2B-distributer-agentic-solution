import "server-only";
import { ApiError, GoogleGenAI } from "@google/genai";
import { ExtractionOutputSchema, type ExtractionOutput } from "@/domain/extraction";
import { ExtractionError, type Extractor, type ExtractorInput } from "../ports";
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_USER_PROMPT } from "./prompt";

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
    retailer_groups: {
      type: "array",
      items: {
        type: "object",
        properties: { retailer_name: FIELD, delivery_date_or_instructions: FIELD, rows: { type: "array", items: ROW } },
        required: ["retailer_name", "delivery_date_or_instructions", "rows"],
        additionalProperties: false,
      },
    },
    unassigned_rows: { type: "array", items: ROW },
    document_notes: { type: "array", items: { type: "string" } },
  },
  required: ["is_sales_document", "retailer_groups", "unassigned_rows", "document_notes"],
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
  output_text?: string;
  usage?: { total_input_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number; total_tokens?: number };
};

/** The part of the SDK client this adapter uses (lets tests inject a fake; no network). */
export interface GeminiClient {
  interactions: {
    create(params: Record<string, unknown>): Promise<InteractionResult>;
  };
}

export interface GeminiExtractorOptions {
  apiKey?: string;
  model?: string;
  /** Injected in tests only. */
  client?: GeminiClient;
}

export class GeminiExtractor implements Extractor {
  readonly provider = "gemini";
  readonly model: string;
  readonly demo = false;
  /** Usage of the most recent completed request (billed even if its output is later rejected). */
  lastUsage: GeminiUsage | null = null;
  private apiKey: string;
  private client: GeminiClient | null;

  constructor(options: GeminiExtractorOptions = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    const model = options.model?.trim() || DEFAULT_GEMINI_MODEL;
    if (!/^gemini-[a-z0-9.-]+$/.test(model)) {
      throw new Error(`GEMINI_MODEL "${model}" is not a valid Gemini model id.`);
    }
    this.model = model;
    this.client = options.client ?? null; // real client is created lazily, never at startup
  }

  async extract({ bytes, mimeType }: ExtractorInput): Promise<ExtractionOutput> {
    if (!this.apiKey && !this.client) {
      throw new ExtractionError("Gemini extraction is not configured: GEMINI_API_KEY is not set on the server.");
    }
    const data = Buffer.from(bytes).toString("base64");
    if (data.length > MAX_INLINE_BASE64_CHARS) {
      throw new ExtractionError("This file is too large for Gemini inline input (20 MB request limit). Upload a smaller photo or a shorter PDF.");
    }
    const media =
      mimeType === "application/pdf"
        ? { type: "document", data, mime_type: "application/pdf" }
        : { type: "image", data, mime_type: mimeType };

    this.lastUsage = null;
    let interaction: InteractionResult;
    try {
      this.client ??= new GoogleGenAI({ apiKey: this.apiKey }) as unknown as GeminiClient;
      interaction = await this.client.interactions.create({
        model: this.model,
        system_instruction: EXTRACTION_SYSTEM_PROMPT,
        input: [{ type: "text", text: EXTRACTION_USER_PROMPT }, media],
        response_format: { type: "text", mime_type: "application/json", schema: GEMINI_RESPONSE_SCHEMA },
        generation_config: { thinking_level: "medium", max_output_tokens: 16000 },
        store: false,
      });
    } catch (error) {
      throw this.toExtractionError(error);
    }

    const u = interaction.usage;
    this.lastUsage = u
      ? { inputTokens: u.total_input_tokens ?? null, outputTokens: u.total_output_tokens ?? null, thoughtTokens: u.total_thought_tokens ?? null, totalTokens: u.total_tokens ?? null }
      : null;

    if (interaction.status !== "completed") {
      if (interaction.status === "incomplete" || interaction.status === "budget_exceeded") {
        throw new ExtractionError("Gemini stopped before finishing this document. Split it into smaller uploads and retry.");
      }
      throw new ExtractionError(`Gemini did not complete the extraction (status: ${interaction.status}). Please retry.`);
    }
    if (!interaction.output_text) {
      throw new ExtractionError("Gemini returned no result. Please retry or enter the order manually.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(interaction.output_text);
    } catch {
      throw new ExtractionError("Gemini's result was not valid JSON. Please retry or enter the order manually.");
    }
    // The domain only ever sees schema-valid data; anything else is rejected, never repaired by guessing.
    const checked = ExtractionOutputSchema.safeParse(parsed);
    if (!checked.success) {
      throw new ExtractionError("Gemini's result did not match the expected structure. Please retry or enter the order manually.");
    }
    return checked.data;
  }

  /** Maps SDK/network errors to safe, user-facing messages. Never includes the API key. */
  private toExtractionError(error: unknown): ExtractionError {
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) {
        return new ExtractionError("Gemini rejected the server's credentials. Check GEMINI_API_KEY and the project's API access.");
      }
      if (error.status === 429) {
        return new ExtractionError("Gemini rate limit or quota reached. Wait a minute and retry.");
      }
      if (error.status === 400) {
        return new ExtractionError(`Gemini could not process this request: ${this.redact(error.message).slice(0, 300)}`);
      }
      if (error.status >= 500) {
        return new ExtractionError(`Gemini is temporarily unavailable (${error.status}). Please retry.`);
      }
      return new ExtractionError(`Gemini request failed (${error.status}). Please retry.`);
    }
    console.error("gemini extraction error:", this.redact(error instanceof Error ? error.message : String(error)));
    return new ExtractionError("Could not reach Gemini. Check the server's network connection and retry.");
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[REDACTED]") : text;
  }
}
