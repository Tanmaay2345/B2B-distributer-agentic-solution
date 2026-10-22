import path from "node:path";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { ClaudeExtractor } from "./extractors/claude";
import { DisabledExtractor } from "./extractors/disabled";
import { FixtureExtractor } from "./extractors/fixture";
import { GeminiExtractor } from "./extractors/gemini";
import { SyntheticExtractor } from "./extractors/synthetic";
import { GeminiCommandInterpreter } from "./voice/gemini-interpreter";
import { GnaniSpeechToText } from "./voice/gnani";
import { DisabledSpeechToText, MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";
import { SPEECH_LANGUAGES, type CommandInterpreter, type SpeechLanguage, type SpeechToText } from "./voice/ports";
import type { Extractor } from "./ports";
import { AgentService } from "./agent/orchestrator";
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

/** Speech-to-text provider. Default "disabled"; Gnani requires explicit opt-in (paid, external). */
export function createSpeech(provider = process.env.SPEECH_PROVIDER || "disabled"): SpeechToText {
  if (provider === "disabled") return new DisabledSpeechToText();
  if (provider === "mock") return new MockSpeechToText({}, { echo: true });
  if (provider === "gnani") return new GnaniSpeechToText({ apiKey: process.env.GNANI_API_KEY });
  throw new Error(`Unknown SPEECH_PROVIDER "${provider}" (expected "disabled", "mock" or "gnani")`);
}

/** Command interpreter. Default "rules" (offline, deterministic); Gemini requires explicit opt-in. */
export function createInterpreter(provider = process.env.COMMAND_INTERPRETER || "rules"): CommandInterpreter {
  if (provider === "rules") return new RuleBasedInterpreter();
  if (provider === "gemini") return new GeminiCommandInterpreter({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL });
  throw new Error(`Unknown COMMAND_INTERPRETER "${provider}" (expected "rules" or "gemini")`);
}

function speechLanguage(): SpeechLanguage {
  const v = process.env.SPEECH_LANGUAGE || "en-IN";
  if (!(SPEECH_LANGUAGES as readonly string[]).includes(v)) throw new Error(`Unsupported SPEECH_LANGUAGE "${v}"`);
  return v as SpeechLanguage;
}

const globalForService = globalThis as unknown as { batchService?: BatchService; agentService?: AgentService; repo?: JsonFileRepository };

function getRepo(): JsonFileRepository {
  const dataDir = path.join(/*turbopackIgnore: true*/ process.cwd(), process.env.DATA_DIR ?? ".data");
  globalForService.repo ??= new JsonFileRepository(path.join(dataDir, "db.json"));
  return globalForService.repo;
}

/** One service per server process (survives dev hot reloads). */
export function getService(): BatchService {
  if (!globalForService.batchService) {
    const dataDir = path.join(/*turbopackIgnore: true*/ process.cwd(), process.env.DATA_DIR ?? ".data");
    globalForService.batchService = new BatchService({
      storage: new LocalDocumentStorage(path.join(dataDir, "documents")),
      repo: getRepo(),
      extractor: createExtractor(),
      speech: createSpeech(),
      interpreter: createInterpreter(),
      defaultLanguage: speechLanguage(),
    });
  }
  return globalForService.batchService;
}

/** The deterministic agent (D-034): same repository and services, rules interpreter by default. */
export function getAgentService(): AgentService {
  // Background mode: documents are read after the request returns (single process; see DESIGN.md §E.16).
  globalForService.agentService ??= new AgentService({ batches: getService(), repo: getRepo(), interpreter: createInterpreter(), background: true });
  return globalForService.agentService;
}
