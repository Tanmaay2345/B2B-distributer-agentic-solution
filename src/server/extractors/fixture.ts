import type { ExtractionOutput } from "@/domain/extraction";
import type { Extractor } from "../ports";

const f = (status: "present" | "unclear" | "missing" | "not_applicable", value: string | null = null, raw: string | null = value) => ({ status, value, raw });

/**
 * DEMO ONLY (D-014). Returns invented sample data without reading the file, so the
 * review flow can be tried without API credentials. Every batch it produces is
 * flagged `demo: true` and labelled in the UI. The sample deliberately includes
 * an unclear quantity, an unknown-unit row, and an unassigned row.
 */
export const DEMO_SAMPLE: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    {
      retailer_name: f("present", "Sharma General Store"),
      delivery_date_or_instructions: f("present", "Deliver tomorrow morning"),
      rows: [
        { product_name: f("present", "Parle-G 70g"), quantity: f("present", "10"), unit: f("present", "cs"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
        { product_name: f("present", "Maggi 70g"), quantity: f("unclear", null, "1?"), unit: f("present", "box"), selling_rate: f("missing"), discount_or_scheme: f("present", "1+1 free") },
      ],
    },
    {
      retailer_name: f("present", "Gupta Kirana"),
      delivery_date_or_instructions: f("missing"),
      rows: [
        { product_name: f("present", "Tata Salt 1kg"), quantity: f("present", "20"), unit: f("present", "pkt"), selling_rate: f("present", "25"), discount_or_scheme: f("not_applicable", null, "-") },
        { product_name: f("present", "Surf Excel 500g"), quantity: f("present", "6"), unit: f("missing"), selling_rate: f("missing"), discount_or_scheme: f("present", "5%") },
      ],
    },
  ],
  unassigned_rows: [
    { product_name: f("present", "Dettol Soap 75g"), quantity: f("present", "12"), unit: f("present", "pcs"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
  ],
  document_notes: ["DEMO DATA: the uploaded file was not read."],
};

export class FixtureExtractor implements Extractor {
  readonly provider = "fixture";
  readonly model = null;
  readonly demo = true;

  constructor(private output: ExtractionOutput = DEMO_SAMPLE) {}

  async extract(): Promise<ExtractionOutput> {
    return structuredClone(this.output);
  }
}
