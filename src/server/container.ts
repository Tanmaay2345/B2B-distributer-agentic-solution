import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { PostgresRepository } from "./adapters/postgres";
import { SupabaseDocumentStorage, type StorageBucket } from "./adapters/supabase-storage";
import type { AuthContext } from "./auth";
import { SupabaseIdentity } from "./supabase-auth";
import { databaseUrlProblem } from "./database-target";
import { ClaudeExtractor } from "./extractors/claude";
import { DisabledExtractor, MisconfiguredExtractor } from "./extractors/disabled";
import { FixtureExtractor } from "./extractors/fixture";
import { GeminiExtractor } from "./extractors/gemini";
import { SyntheticExtractor } from "./extractors/synthetic";
import { GeminiCommandInterpreter, misconfiguredInterpreter } from "./voice/gemini-interpreter";
import { GnaniSpeechToText, type GnaniFormat, type GnaniModel } from "./voice/gnani";
import { GnaniTextToSpeech, type GnaniTtsModel } from "./voice/gnani-tts";
import { DisabledSpeechToText, MockSpeechToText, MockTextToSpeech, RuleBasedInterpreter } from "./voice/offline";
import { SPEECH_LANGUAGES, type CommandInterpreter, type SpeechLanguage, type SpeechToText, type TextToSpeech } from "./voice/ports";
import type { BatchRepository, Extractor } from "./ports";
import { AgentService } from "./agent/orchestrator";
import { BatchService, DEFAULT_DEMO_LIMITS, DEFAULT_ORG_LIMITS } from "./service";
import { previewDatabaseProblem } from "./supabase-project";

/** Private Storage bucket created by supabase/migrations (D-042). */
export const DOCUMENTS_BUCKET = "documents";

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
  if (provider === "gemini") {
    try {
      return new GeminiExtractor({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL });
    } catch (e) {
      return new MisconfiguredExtractor("gemini", (e as Error).message); // e.g. a display name in GEMINI_MODEL: readings fail clearly, the app still runs
    }
  }
  throw new Error(`Unknown EXTRACTION_PROVIDER "${provider}" (expected "disabled", "fixture", "synthetic", "gemini" or "claude")`);
}

/** Speech-to-text provider. Default "disabled"; Gnani requires explicit opt-in (paid, external). */
export function createSpeech(provider = process.env.SPEECH_PROVIDER || "disabled"): SpeechToText {
  if (provider === "disabled") return new DisabledSpeechToText();
  if (provider === "mock") return new MockSpeechToText({}, { echo: true });
  if (provider === "gnani") {
    // Opt-in code-switched recognition (D-076): GNANI_STT_MODEL=prisma-v3.0, GNANI_STT_LANGUAGES=hi-IN,en-IN,
    // GNANI_STT_FORMAT=transliterate. Unset = Prisma v2.5 with SPEECH_LANGUAGE, as before.
    return new GnaniSpeechToText({
      apiKey: process.env.GNANI_API_KEY,
      model: (process.env.GNANI_STT_MODEL || undefined) as GnaniModel | undefined,
      languageHints: process.env.GNANI_STT_LANGUAGES || undefined,
      format: (process.env.GNANI_STT_FORMAT || undefined) as GnaniFormat | undefined,
    });
  }
  throw new Error(`Unknown SPEECH_PROVIDER "${provider}" (expected "disabled", "mock" or "gnani")`);
}

/**
 * Spoken replies (D-076). Default "disabled": the browser's own voice reads replies (no service, no cost).
 * "gnani" sends the assistant's reply text to Gnani Timbre (paid, external; GNANI_TTS_VOICE / GNANI_TTS_MODEL optional).
 */
export function createSpeechOutput(provider = process.env.TTS_PROVIDER || "disabled"): TextToSpeech | undefined {
  if (provider === "disabled") return undefined;
  if (provider === "mock") return new MockTextToSpeech();
  if (provider === "gnani") {
    return new GnaniTextToSpeech({ apiKey: process.env.GNANI_API_KEY, voice: process.env.GNANI_TTS_VOICE, model: (process.env.GNANI_TTS_MODEL || undefined) as GnaniTtsModel | undefined });
  }
  throw new Error(`Unknown TTS_PROVIDER "${provider}" (expected "disabled", "mock" or "gnani")`);
}

/** Command interpreter. Default "rules" (offline, deterministic); Gemini requires explicit opt-in. */
export function createInterpreter(provider = process.env.COMMAND_INTERPRETER || "rules"): CommandInterpreter {
  if (provider === "rules") return new RuleBasedInterpreter();
  if (provider === "gemini") {
    try {
      return new GeminiCommandInterpreter({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL });
    } catch (e) {
      return misconfiguredInterpreter((e as Error).message);
    }
  }
  throw new Error(`Unknown COMMAND_INTERPRETER "${provider}" (expected "rules" or "gemini")`);
}

function speechLanguage(): SpeechLanguage {
  const v = process.env.SPEECH_LANGUAGE || "en-IN";
  if (!(SPEECH_LANGUAGES as readonly string[]).includes(v)) throw new Error(`Unsupported SPEECH_LANGUAGE "${v}"`);
  return v as SpeechLanguage;
}

/**
 * Where local data is stored (P-038). An absolute DATA_DIR is used as given; a
 * relative one is resolved against the working directory; unset or blank means
 * ".data" (git-ignored). The working directory itself, the filesystem root and
 * values containing NUL are refused, so data never lands beside the source code.
 */
export function resolveDataDir(value: string | undefined, cwd: string): string {
  // Blank = default. The value itself is not trimmed: folder names may end in a space (P-050).
  if (!value?.trim()) return path.resolve(cwd, ".data");
  const v = value;
  if (v.includes("\0")) throw new Error("DATA_DIR contains an invalid character.");
  const dir = path.resolve(cwd, v);
  if (dir === path.resolve(cwd)) throw new Error("DATA_DIR must not be the project folder itself; use a subfolder such as .data or a folder outside the project.");
  if (dir === path.parse(dir).root) throw new Error("DATA_DIR must not be the filesystem root.");
  return dir;
}

/** Where data lives: "local" (DATA_DIR, default) or "supabase" (Postgres + Storage, D-042). */
export function persistenceMode(env: NodeJS.ProcessEnv = process.env): "local" | "supabase" {
  const v = (env.PERSISTENCE || "local").trim();
  if (v !== "local" && v !== "supabase") throw new ConfigurationError(`Unknown PERSISTENCE "${v}" (expected "local" or "supabase")`);
  return v;
}

/** The server is set up inconsistently (missing or contradictory settings). Details go to the server log only. */
export class ConfigurationError extends Error {
  override name = "ConfigurationError";
}

export interface SupabaseConfig {
  databaseUrl: string;
  url: string;
  secretKey: string;
  publishableKey: string;
}

/**
 * Server-side Supabase settings. Missing ones are named (never their values). Supabase
 * persistence and Supabase sign-in go together: the organisation of a request comes from
 * the memberships table, and stored ids must be real user/organisation UUIDs.
 */
export function supabaseConfig(env: NodeJS.ProcessEnv = process.env): SupabaseConfig {
  const pick = (...names: string[]) => names.map((n) => env[n]?.trim()).find(Boolean) ?? "";
  const config = {
    databaseUrl: pick("DATABASE_URL"),
    url: pick("SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"),
    secretKey: pick("SUPABASE_SECRET_KEY"),
    publishableKey: pick("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
  };
  const missing = [
    !config.databaseUrl && "DATABASE_URL",
    !config.url && "SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL)",
    !config.secretKey && "SUPABASE_SECRET_KEY",
    !config.publishableKey && "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  ].filter(Boolean);
  if (missing.length) throw new ConfigurationError(`PERSISTENCE=supabase needs ${missing.join(", ")} on the server.`);
  const placeholders = Object.entries({ DATABASE_URL: config.databaseUrl, SUPABASE_URL: config.url, SUPABASE_SECRET_KEY: config.secretKey, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: config.publishableKey })
    .filter(([, v]) => /PASTE_|_HERE\b/.test(v))
    .map(([k]) => k);
  if (placeholders.length) throw new ConfigurationError(`Replace the placeholder value of ${placeholders.join(", ")} in .env.local with the value from Supabase.`);
  // A malformed connection string otherwise surfaces as a bare "Invalid URL" on every request (500, "Something went wrong").
  const urlProblem = databaseUrlProblem(config.databaseUrl);
  if (urlProblem) throw new ConfigurationError(`${urlProblem}. Expected postgresql://postgres.<project-ref>:<password>@<pooler host>:6543/postgres.`);
  if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(config.url)) throw new ConfigurationError("SUPABASE_URL must be the project's https URL.");
  if (config.secretKey.startsWith("sb_publishable_")) throw new ConfigurationError("SUPABASE_SECRET_KEY holds a publishable key; use the project's secret (service role) key.");
  if ((env.AUTH_MODE || "") !== "supabase") throw new ConfigurationError("PERSISTENCE=supabase requires AUTH_MODE=supabase.");
  // Preview must not use the Production database once PRODUCTION_SUPABASE_REF is set (D-070).
  const previewProblem = previewDatabaseProblem(env);
  if (previewProblem) throw new ConfigurationError(previewProblem);
  return config;
}

const globalForService = globalThis as unknown as { batchService?: BatchService; authContext?: AuthContext; agentService?: AgentService; repo?: BatchRepository };

function supabaseBackend(config: SupabaseConfig) {
  const repo = PostgresRepository.connect(config.databaseUrl);
  // Secret key: server-only. No session is kept; the client is used for Storage only.
  const admin = createClient(config.url, config.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const storage = new SupabaseDocumentStorage(admin.storage.from(DOCUMENTS_BUCKET) as unknown as StorageBucket);
  globalForService.authContext = { identity: new SupabaseIdentity(config.url, config.publishableKey), memberships: repo };
  return { repo, storage };
}

/** D-065: optional overrides of the demo workspace's paid-provider budget (whole numbers ≥ 0). */
export function demoLimits(env: NodeJS.ProcessEnv = process.env) {
  const n = (name: string, fallback: number) => {
    const v = Number(env[name]);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  return {
    readingsPerDay: n("DEMO_READINGS_PER_DAY", DEFAULT_DEMO_LIMITS.readingsPerDay),
    voicePerDay: n("DEMO_VOICE_PER_DAY", DEFAULT_DEMO_LIMITS.voicePerDay),
    readingsPerMinute: n("DEMO_READINGS_PER_MINUTE", DEFAULT_DEMO_LIMITS.readingsPerMinute),
  };
}

/** D-066: optional overrides of every organisation's daily paid-provider ceiling (whole numbers ≥ 0). */
export function orgLimits(env: NodeJS.ProcessEnv = process.env) {
  const n = (name: string, fallback: number) => {
    const v = Number(env[name]);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  return {
    readingsPerDay: n("ORG_READINGS_PER_DAY", DEFAULT_ORG_LIMITS.readingsPerDay),
    voicePerDay: n("ORG_VOICE_PER_DAY", DEFAULT_ORG_LIMITS.voicePerDay),
  };
}

/** One service per server process (survives dev hot reloads). */
export function getService(): BatchService {
  if (!globalForService.batchService) {
    let backend;
    if (persistenceMode() === "supabase") {
      backend = supabaseBackend(supabaseConfig());
    } else {
      if (process.env.AUTH_MODE === "supabase") throw new ConfigurationError("AUTH_MODE=supabase requires PERSISTENCE=supabase (memberships live in the database).");
      const dataDir = resolveDataDir(process.env.DATA_DIR, /*turbopackIgnore: true*/ process.cwd());
      backend = { storage: new LocalDocumentStorage(path.join(dataDir, "documents")), repo: new JsonFileRepository(path.join(dataDir, "db.json")) };
    }
    globalForService.repo = backend.repo; // the agent uses the same repository (local or Postgres)
    globalForService.batchService = new BatchService({
      ...backend,
      extractor: createExtractor(),
      speech: createSpeech(),
      speechOutput: createSpeechOutput(),
      interpreter: createInterpreter(),
      defaultLanguage: speechLanguage(),
      demoLimits: demoLimits(),
      orgLimits: orgLimits(),
    });
  }
  return globalForService.batchService;
}

/** The deterministic agent (D-034): same repository and services, rules interpreter by default. */
export function getAgentService(): AgentService {
  // Background mode: documents are read after the request returns (single process; see DESIGN.md §E.16).
  const batches = getService();
  globalForService.agentService ??= new AgentService({ batches, repo: globalForService.repo!, interpreter: createInterpreter(), background: true });
  return globalForService.agentService;
}

/** Session verification + membership lookup for AUTH_MODE=supabase. */
export function getAuthContext(): AuthContext {
  getService();
  if (!globalForService.authContext) throw new ConfigurationError("AUTH_MODE=supabase requires PERSISTENCE=supabase.");
  return globalForService.authContext;
}
