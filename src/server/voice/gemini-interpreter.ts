import "server-only";
import { ApiError, GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { ActionSchema, EDITABLE_LINE_FIELDS } from "@/domain/actions";
import { DEFAULT_GEMINI_MODEL, type GeminiClient } from "../extractors/gemini";
import { FOCUSED_LINE, InterpreterError, type CommandInterpreter, type InterpretContext, type Interpretation } from "./ports";

/**
 * Turns one spoken/typed instruction into ONE structured action using Gemini
 * (D-022). PREPARED, NOT ACTIVE: used only when COMMAND_INTERPRETER=gemini.
 * The model sees retailer/product NAMES only (never ids) and cannot write data:
 * its output is validated by the action allowlist, then resolved and previewed
 * by deterministic code, and applied only after the employee confirms.
 */

const INSTRUCTIONS = `You convert one instruction from a distributor's accountant into ONE structured edit of the order data being reviewed.
Allowed actions:
- update_order_line: change one field of one product line. Fields: product_name, quantity, unit, selling_rate, discount_or_scheme.
- move_order_line: move a product line to another retailer (to_retailer).
- remove_order_line: delete a product line.
- add_order_line: add a product line (product_name, quantity, unit) for a retailer.
- query_needs_review: the user asks which products/lines need review or have problems.
- query_missing_info: the user asks what information is missing.
- undo: the user wants to undo their last change.
- approve: the user wants to approve the order (this only opens the approval step; it never approves by itself).
- process_documents: the user wants today's uploaded slips/documents processed and draft orders prepared (a multi-step task that is planned and confirmed step by step).
- unsupported: anything else (invoicing, payments, credit, deleting retailers, several changes at once).
Rules:
- If the user means the line they have selected ("this product", "this line", "it"), set product to "@selected".
- Copy retailer and product names as the user said them; do not correct them to the closest name in the list — matching is done later.
- Leave retailer null if the user did not name one. Never invent values. Numbers as digits.
- If the instruction is unclear or asks for more than one change, return unsupported with a short reason.`;

const INTENTS = ["update_order_line", "move_order_line", "remove_order_line", "add_order_line", "query_needs_review", "query_missing_info", "undo", "approve", "process_documents", "unsupported"] as const;
const NULLABLE_STRING = { type: ["string", "null"] } as const;
const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...INTENTS] },
    retailer: NULLABLE_STRING,
    product: NULLABLE_STRING,
    field: { type: ["string", "null"], enum: [...EDITABLE_LINE_FIELDS, null] },
    new_value: NULLABLE_STRING,
    to_retailer: NULLABLE_STRING,
    product_name: NULLABLE_STRING,
    quantity: NULLABLE_STRING,
    unit: NULLABLE_STRING,
    reason: NULLABLE_STRING,
  },
  required: ["action", "retailer", "product", "field", "new_value", "to_retailer", "product_name", "quantity", "unit", "reason"],
  additionalProperties: false,
} as const;

const Flat = z.object({
  action: z.enum(INTENTS),
  retailer: z.string().nullable(),
  product: z.string().nullable(),
  field: z.enum(EDITABLE_LINE_FIELDS).nullable(),
  new_value: z.string().nullable(),
  to_retailer: z.string().nullable(),
  product_name: z.string().nullable(),
  quantity: z.string().nullable(),
  unit: z.string().nullable(),
  reason: z.string().nullable(),
});

export class GeminiCommandInterpreter implements CommandInterpreter {
  readonly provider = "gemini";
  readonly model: string;
  private apiKey: string;
  private client: GeminiClient | null;

  constructor(options: { apiKey?: string; model?: string; client?: GeminiClient } = {}) {
    this.apiKey = options.apiKey?.trim() ?? "";
    this.model = options.model?.trim() || DEFAULT_GEMINI_MODEL;
    this.client = options.client ?? null;
  }

  async interpret(text: string, context: InterpretContext): Promise<Interpretation> {
    if (!this.apiKey && !this.client) throw new InterpreterError("Command interpretation is not configured: GEMINI_API_KEY is not set on the server.");
    let result;
    try {
      this.client ??= new GoogleGenAI({ apiKey: this.apiKey }) as unknown as GeminiClient;
      result = await this.client.interactions.create({
        model: this.model,
        system_instruction: INSTRUCTIONS,
        input: [
          {
            type: "text",
            text: `Retailers on this document: ${JSON.stringify(context.retailers)}\nProducts: ${JSON.stringify(context.products)}\nInstruction: ${JSON.stringify(text)}`,
          },
        ],
        response_format: { type: "text", mime_type: "application/json", schema: RESPONSE_SCHEMA },
        generation_config: { thinking_level: "low", max_output_tokens: 2000 },
        store: false,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) throw new InterpreterError("The command service is busy. Try again in a moment.");
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw new InterpreterError("The command service rejected the server's credentials.");
      throw new InterpreterError("The command could not be interpreted right now. Try again or edit the field manually.");
    }
    if (result.status !== "completed" || !result.output_text) throw new InterpreterError("The command could not be interpreted. Try again or edit manually.");

    let flat: z.infer<typeof Flat>;
    try {
      flat = Flat.parse(JSON.parse(result.output_text));
    } catch {
      throw new InterpreterError("The command service returned an invalid result. Try again or edit manually.");
    }
    if (flat.action === "unsupported") return { kind: "unsupported", reason: flat.reason ?? "That instruction is not a supported order change." };
    if (flat.action === "query_needs_review") return { kind: "query", query: "needs_review" };
    if (flat.action === "query_missing_info") return { kind: "query", query: "missing_info" };
    if (flat.action === "undo") return { kind: "undo" };
    if (flat.action === "approve") return { kind: "approve" };
    if (flat.action === "process_documents") return { kind: "task", task: "process_documents", day: "today" };
    const product = flat.product === "@selected" ? FOCUSED_LINE : flat.product;

    // Rebuild a strict action from the flat fields; the allowlist schema is the final gate.
    const candidate =
      flat.action === "update_order_line"
        ? { action: flat.action, retailer: flat.retailer ?? undefined, product, field: flat.field, new_value: flat.new_value }
        : flat.action === "move_order_line"
          ? { action: flat.action, retailer: flat.retailer ?? undefined, product, to_retailer: flat.to_retailer }
          : flat.action === "remove_order_line"
            ? { action: flat.action, retailer: flat.retailer ?? undefined, product: flat.product }
            : { action: flat.action, retailer: flat.retailer, product_name: flat.product_name, quantity: flat.quantity, unit: flat.unit };
    const parsed = ActionSchema.safeParse(candidate);
    if (!parsed.success || parsed.data.action === "revert_change") {
      return { kind: "unsupported", reason: "The instruction was missing required details (retailer, product, field or value)." };
    }
    return { kind: "action", action: parsed.data };
  }
}
