import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExtractionOutput } from "@/domain/extraction";
import { SYNTHETIC_DIR, documentPath, expectedOutput, loadCases } from "@/eval/synthetic";
import { ExtractionError, type Extractor, type ExtractorInput } from "../ports";

/**
 * TEST ONLY (G7). Recognises the synthetic slips in eval/synthetic by file hash and
 * returns their answer key, so the complete workflow can run end to end on
 * different documents with no external service. It does not read the image;
 * batches are flagged `demo: true`. Any other file is refused.
 */
export class SyntheticExtractor implements Extractor {
  readonly provider = "synthetic";
  readonly model = null;
  readonly demo = true;
  private byHash: Map<string, ExtractionOutput> | null = null;

  constructor(private dir = SYNTHETIC_DIR) {}

  private index(): Map<string, ExtractionOutput> {
    if (!this.byHash) {
      this.byHash = new Map(
        // Any test document of a case (png, jpg, webp or pdf): its bytes identify it.
        loadCases(this.dir).flatMap((c) => {
          const file = documentPath(c, this.dir);
          return file ? [[createHash("sha256").update(readFileSync(file)).digest("hex"), expectedOutput(c)] as const] : [];
        }),
      );
    }
    return this.byHash;
  }

  async extract({ bytes }: ExtractorInput): Promise<ExtractionOutput> {
    const output = this.index().get(createHash("sha256").update(bytes).digest("hex"));
    if (!output) {
      throw new ExtractionError("The synthetic test provider only accepts the generated test slips in eval/synthetic/images.", "unsupported_document");
    }
    return structuredClone(output);
  }
}
