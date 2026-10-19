import path from "node:path";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { ClaudeExtractor } from "./extractors/claude";
import { DisabledExtractor } from "./extractors/disabled";
import { FixtureExtractor } from "./extractors/fixture";
import { GeminiExtractor } from "./extractors/gemini";
import { SyntheticExtractor } from "./extractors/synthetic";
import type { Extractor } from "./ports";
import { BatchService } from "./service";

/**
 * Chooses the extraction provider. Defaults to "disabled" so no document is
 * ever sent to an external, paid service without an explicit opt-in (P-007).
 */
export function createExtractor(provider = process.env.EXTRACTION_PROVIDER || "disabled"): Extractor {
  if (provider === "disabled") return new DisabledExtractor();
  if (provider === "fixture") return new FixtureExtractor();
  if (provider === "synthetic") return new SyntheticExtractor();
  if (provider === "claude") return new ClaudeExtractor();
  // Server-side only: the key is read here and never passed to client code (DESIGN.md §E.11).
  if (provider === "gemini") return new GeminiExtractor({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL });
  throw new Error(`Unknown EXTRACTION_PROVIDER "${provider}" (expected "disabled", "fixture", "synthetic", "gemini" or "claude")`);
}

const globalForService = globalThis as unknown as { batchService?: BatchService };

/** One service per server process (survives dev hot reloads). */
export function getService(): BatchService {
  if (!globalForService.batchService) {
    const dataDir = path.join(/*turbopackIgnore: true*/ process.cwd(), process.env.DATA_DIR ?? ".data");
    globalForService.batchService = new BatchService({
      storage: new LocalDocumentStorage(path.join(dataDir, "documents")),
      repo: new JsonFileRepository(path.join(dataDir, "db.json")),
      extractor: createExtractor(),
    });
  }
  return globalForService.batchService;
}
