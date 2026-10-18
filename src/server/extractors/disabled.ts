import { ExtractionError, type Extractor } from "../ports";

/**
 * Default when no provider is chosen (P-007). Makes no network calls and sends
 * no data anywhere; every extraction fails with a clear message so the
 * accountant can enter the order manually. A paid/external provider must be
 * opted into explicitly via EXTRACTION_PROVIDER.
 */
export class DisabledExtractor implements Extractor {
  readonly provider = "disabled";
  readonly model = null;
  readonly demo = false;

  async extract(): Promise<never> {
    throw new ExtractionError(
      "Automatic extraction is turned off on this installation. Enter the order manually, or ask an administrator to configure an extraction provider.",
    );
  }
}
