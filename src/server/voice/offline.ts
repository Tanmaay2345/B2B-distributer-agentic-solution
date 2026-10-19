import { ActionSchema } from "@/domain/actions";
import { SpeechError, type CommandInterpreter, type InterpretContext, type Interpretation, type SpeechInput, type SpeechResult, type SpeechToText } from "./ports";

/**
 * Offline voice components for development and tests (no network, no cost).
 * Neither is a real speech or language model; both are clearly labelled.
 */

/** Disabled speech provider (default): voice input fails clearly, nothing is sent anywhere. */
export class DisabledSpeechToText implements SpeechToText {
  readonly provider = "disabled";
  async transcribe(): Promise<SpeechResult> {
    throw new SpeechError("NOT_CONFIGURED", "Voice input is turned off on this installation.");
  }
}

/**
 * Mock speech provider: returns a scripted transcript. TEST/DEV ONLY.
 * `script` maps a key (the audio bytes' UTF-8 text when the "audio" is a text
 * stand-in, otherwise "*") to a transcript or an error.
 */
export class MockSpeechToText implements SpeechToText {
  readonly provider = "mock";
  calls = 0;
  /**
   * @param echo when true and no script entry matches, returns the text after the WAV header
   *             (dev convenience: send "RIFF....WAVE" + the sentence you want "heard").
   */
  constructor(private script: Record<string, string | SpeechError> = {}, private options: { echo?: boolean } = {}) {}

  async transcribe({ audio }: SpeechInput): Promise<SpeechResult> {
    this.calls++;
    const key = Buffer.from(audio).toString("utf8").replace(/^RIFF.{4}WAVE/s, "").trim();
    const entry = this.script[key] ?? this.script["*"] ?? (this.options.echo && key ? key : undefined);
    if (entry === undefined) throw new SpeechError("EMPTY_TRANSCRIPT", "No speech was recognised (mock).");
    if (entry instanceof SpeechError) throw entry;
    return { transcript: entry, providerRequestId: `mock-${this.calls}` };
  }
}

const FIELD_WORDS: Record<string, "quantity" | "unit" | "selling_rate" | "discount_or_scheme"> = {
  quantity: "quantity",
  qty: "quantity",
  unit: "unit",
  units: "unit",
  rate: "selling_rate",
  price: "selling_rate",
  discount: "discount_or_scheme",
  scheme: "discount_or_scheme",
};

const NUMBER_WORDS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17",
  eighteen: "18", nineteen: "19", twenty: "20", thirty: "30", forty: "40", fifty: "50", hundred: "100",
};

const clean = (s: string) => s.trim().replace(/^(the|a|an)\s+/i, "").replace(/[.?!]+$/, "").trim();
const value = (s: string) => NUMBER_WORDS[clean(s).toLowerCase()] ?? clean(s);

/**
 * Deterministic English command grammar. OFFLINE STAND-IN for the LLM interpreter:
 * it understands a few fixed sentence shapes and returns "unsupported" for anything else
 * (it never guesses). Production interpretation is the Gemini interpreter (prepared).
 */
export class RuleBasedInterpreter implements CommandInterpreter {
  readonly provider = "rules";

  async interpret(text: string, _context: InterpretContext): Promise<Interpretation> {
    const t = text.trim().replace(/\s+/g, " ").replace(/^please\s+/i, "");
    const fields = Object.keys(FIELD_WORDS).join("|");
    let m: RegExpMatchArray | null;

    // "change the cooking oil quantity for Sharma Store to 12"
    if ((m = t.match(new RegExp(`^(?:change|set|update|make)\\s+(.+?)\\s+(${fields})\\s+(?:for|of|at|in)\\s+(.+?)\\s+to\\s+(.+)$`, "i")))) {
      return this.ok({ action: "update_order_line", product: clean(m[1]), field: FIELD_WORDS[m[2].toLowerCase()], retailer: clean(m[3]), new_value: value(m[4]) });
    }
    // "set the Maggi quantity to 5"
    if ((m = t.match(new RegExp(`^(?:change|set|update|make)\\s+(.+?)\\s+(${fields})\\s+to\\s+(.+)$`, "i")))) {
      return this.ok({ action: "update_order_line", product: clean(m[1]), field: FIELD_WORDS[m[2].toLowerCase()], new_value: value(m[3]) });
    }
    // "move Kurkure from Laxmi Provision to Sai Krupa Mart" / "move Kurkure to Sai Krupa Mart"
    if ((m = t.match(/^move\s+(.+?)\s+from\s+(.+?)\s+to\s+(.+)$/i))) {
      return this.ok({ action: "move_order_line", product: clean(m[1]), retailer: clean(m[2]), to_retailer: clean(m[3]) });
    }
    if ((m = t.match(/^move\s+(.+?)\s+to\s+(.+)$/i))) {
      return this.ok({ action: "move_order_line", product: clean(m[1]), to_retailer: clean(m[2]) });
    }
    // "remove Lux Soap from Sai Krupa Mart" / "remove Lux Soap"
    if ((m = t.match(/^(?:remove|delete)\s+(.+?)\s+from\s+(.+)$/i))) {
      return this.ok({ action: "remove_order_line", product: clean(m[1]), retailer: clean(m[2]) });
    }
    if ((m = t.match(/^(?:remove|delete)\s+(.+)$/i))) {
      return this.ok({ action: "remove_order_line", product: clean(m[1]) });
    }
    // "add 5 box Lux Soap for Sai Krupa Mart"
    if ((m = t.match(/^add\s+(\S+)\s+(\S+)\s+(?:of\s+)?(.+?)\s+(?:for|to)\s+(.+)$/i))) {
      return this.ok({ action: "add_order_line", quantity: value(m[1]), unit: clean(m[2]), product_name: clean(m[3]), retailer: clean(m[4]) });
    }
    return { kind: "unsupported", reason: "I could not understand that as an order change. Try e.g. \"change the Maggi quantity for Sharma Store to 12\"." };
  }

  private ok(candidate: Record<string, unknown>): Interpretation {
    const parsed = ActionSchema.safeParse(candidate);
    if (!parsed.success || parsed.data.action === "revert_change") {
      return { kind: "unsupported", reason: "The command was understood but is not a permitted change." };
    }
    return { kind: "action", action: parsed.data };
  }
}
