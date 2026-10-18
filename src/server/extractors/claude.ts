import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ExtractionOutputSchema, type ExtractionOutput } from "@/domain/extraction";
import { ExtractionError, type Extractor, type ExtractorInput } from "../ports";

const MODEL = "claude-opus-5-5";

const SYSTEM_PROMPT = `You transcribe sales records written by FMCG salespeople in India after visiting several Kirana (grocery) stores in one day. The records may be handwritten or printed, in English, Hindi, or a mix, and may be photographed at an angle.

Your output is reviewed by an accountant who will copy it into billing software, so accuracy matters more than completeness. Transcribe only what is on the page. Never fill a gap with a guess, a typical value, or a calculation.

Structure:
- Create one retailer group per Kirana store, in the order they appear. Put each product row under the store it belongs to. Never merge products of different stores into one group.
- If you cannot tell which store a product row belongs to, put it in unassigned_rows instead of guessing.
- Skip crossed-out entries and page totals; mention them in document_notes instead.
- If the file is not a sales record at all, set is_sales_document to false and return empty lists.

Every field has a status:
- "present": clearly legible. Put the transcribed value in "value" and the literal text in "raw".
- "unclear": something is written but you are not confident what. Set "value" to null and put your best literal reading in "raw" (use "?" for illegible characters).
- "missing": nothing is written for this field.
- "not_applicable": the page explicitly says it does not apply (for example "nil", "no scheme", or a dash in that column).

Field rules:
- retailer_name: the store name as written (keep the salesperson's spelling; do not expand abbreviations).
- product_name: as written, including brand, variant and pack size if present. Do not correct or standardise names.
- quantity: digits only in "value" (e.g. "12"); keep fractions or ranges as "unclear".
- unit: the unit as written (e.g. "cs", "box", "pkt", "pcs"). If no unit is written, the status is "missing".
- selling_rate: only a price written on the page, digits only. Never look up or compute a price.
- discount_or_scheme: the discount or scheme text as written (e.g. "10%", "1+1 free").
- delivery_date_or_instructions: delivery date or special instructions for that store, as written.

Use document_notes for anything the accountant should know: torn or blurred areas, overwritten numbers, a page total that does not match, etc.`;

/** Real extraction with Claude vision + structured output (D-014). */
export class ClaudeExtractor implements Extractor {
  readonly provider = "anthropic";
  readonly model = MODEL;
  readonly demo = false;
  private client: Anthropic | null = null;

  async extract({ bytes, mimeType }: ExtractorInput): Promise<ExtractionOutput> {
    const data = Buffer.from(bytes).toString("base64");
    const source: Anthropic.Beta.BetaContentBlockParam =
      mimeType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
        : { type: "image", source: { type: "base64", media_type: mimeType, data } };

    let response;
    try {
      this.client ??= new Anthropic();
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
            content: [source, { type: "text", text: "Transcribe this salesperson's sales record." }],
          },
        ],
      });
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) {
        throw new ExtractionError("The extraction service rejected our credentials. Check the Anthropic API key configuration.");
      } else if (error instanceof Anthropic.RateLimitError) {
        throw new ExtractionError("The extraction service is busy (rate limited). Please retry in a minute.");
      } else if (error instanceof Anthropic.BadRequestError) {
        throw new ExtractionError(`The extraction service could not process this file: ${error.message}`);
      } else if (error instanceof Anthropic.APIError) {
        throw new ExtractionError(`The extraction service failed (${error.status ?? "network"}). Please retry.`);
      } else if (error instanceof Anthropic.AnthropicError) {
        // e.g. no credentials configured: the client cannot be constructed.
        throw new ExtractionError(`Extraction is not configured: ${error.message}`);
      }
      throw error;
    }

    if (response.stop_reason === "refusal") {
      throw new ExtractionError("The extraction service declined to process this file.");
    }
    if (response.stop_reason === "max_tokens") {
      throw new ExtractionError("The document is too long to extract in one pass. Split it into smaller uploads.");
    }
    if (!response.parsed_output) {
      throw new ExtractionError("The extraction result was not in the expected format. Please retry.");
    }
    // Re-validate defensively; the domain must only ever see schema-valid data.
    const checked = ExtractionOutputSchema.safeParse(response.parsed_output);
    if (!checked.success) throw new ExtractionError("The extraction result failed validation. Please retry.");
    return checked.data;
  }
}
