import type Anthropic from "@anthropic-ai/sdk";
import { ExtractionOutputSchema, type ExtractionOutput } from "@/domain/extraction";
import { ExtractionError, type Extractor, type ExtractorInput } from "../ports";
import { EXTRACTION_SYSTEM_PROMPT as SYSTEM_PROMPT, EXTRACTION_USER_PROMPT } from "./prompt";

const MODEL = "claude-opus-5-5";


/** Real extraction with Claude vision + structured output (D-014). */
export class ClaudeExtractor implements Extractor {
  readonly provider = "anthropic";
  readonly model = MODEL;
  readonly demo = false;
  readonly gatesRequests = true;
  private client: Anthropic | null = null;

  async extract({ bytes, mimeType, beforeRequest }: ExtractorInput): Promise<ExtractionOutput> {
    const data = Buffer.from(bytes).toString("base64");
    const source: Anthropic.Beta.BetaContentBlockParam =
      mimeType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
        : { type: "image", source: { type: "base64", media_type: mimeType, data } };

    await beforeRequest?.(1);
    // Loaded here: most requests never read a document, and they should not pay for this library (D-087).
    const { default: Sdk } = await import("@anthropic-ai/sdk");
    const { betaZodOutputFormat } = await import("@anthropic-ai/sdk/helpers/beta/zod");
    let response;
    try {
      this.client ??= new Sdk();
      response = await this.client.beta.messages.parse({
        model: MODEL,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM_PROMPT,
        output_config: { effort: "high", format: betaZodOutputFormat(ExtractionOutputSchema) },
        messages: [
          {
            role: "user",
            content: [source, { type: "text", text: EXTRACTION_USER_PROMPT }],
          },
        ],
      });
    } catch (error) {
      if (error instanceof Sdk.AuthenticationError) {
        throw new ExtractionError("The extraction service rejected our credentials. Check the Anthropic API key configuration.", "credentials");
      } else if (error instanceof Sdk.RateLimitError) {
        throw new ExtractionError("The extraction service is busy (rate limited). Please retry in a minute.", "rate_limited");
      } else if (error instanceof Sdk.BadRequestError) {
        throw new ExtractionError(`The extraction service could not process this file: ${error.message}`, "invalid_request");
      } else if (error instanceof Sdk.APIError) {
        throw new ExtractionError(`The extraction service failed (${error.status ?? "network"}). Please retry.`, error.status === 503 ? "provider_unavailable" : error.status ? "provider_error" : "network");
      } else if (error instanceof Sdk.AnthropicError) {
        // e.g. no credentials configured: the client cannot be constructed.
        throw new ExtractionError(`Extraction is not configured: ${error.message}`, "not_configured");
      }
      throw error;
    }

    if (response.stop_reason === "refusal") {
      throw new ExtractionError("The extraction service declined to process this file.", "invalid_request");
    }
    if (response.stop_reason === "max_tokens") {
      throw new ExtractionError("The document is too long to extract in one pass. Split it into smaller uploads.", "incomplete_output");
    }
    if (!response.parsed_output) {
      throw new ExtractionError("The extraction result was not in the expected format. Please retry.", "malformed_output");
    }
    // Re-validate defensively; the domain must only ever see schema-valid data.
    const checked = ExtractionOutputSchema.safeParse(response.parsed_output);
    if (!checked.success) throw new ExtractionError("The extraction result failed validation. Please retry.", "malformed_output");
    return checked.data;
  }
}
