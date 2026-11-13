import { ExtractionError, type Extractor } from "../ports";

/**
 * Default when no provider is chosen (P-007). Makes no network calls and sends
 * no data anywhere; every extraction fails with a clear message so the
 * accountant can enter the order manually. A paid/external provider must be
 * opted into explicitly via EXTRACTION_PROVIDER.
 */
/** Stands in when a provider's settings are invalid: every reading fails with this actionable message (the app still starts). */
export class MisconfiguredExtractor implements Extractor {
  readonly model = null;
  readonly demo = false;
  constructor(
    readonly provider: string,
    private readonly reason: string,
  ) {}

  async extract(): Promise<never> {
    throw new ExtractionError(
      `Automatic reading is not configured correctly on the server: ${this.reason} Use an API model code such as "gemini-3.8-flash", not the display name. Retrying will not help; enter the order manually and ask an administrator to fix the setting.`,
      "not_configured",
    );
  }
}

export class DisabledExtractor implements Extractor {
  readonly provider = "disabled";
  readonly model = null;
  readonly demo = false;

  async extract(): Promise<never> {
    throw new ExtractionError(
      "Automatic extraction is turned off on this installation. Enter the order manually, or ask an administrator to configure an extraction provider.",
      "not_configured",
    );
  }
}
