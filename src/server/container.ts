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
import { orgList, readerTestFaultOrgs, readerTestFaults } from "./extractors/test-faults";
import { SyntheticExtractor } from "./extractors/synthetic";
import { CloudVisionOcr } from "./ocr/cloud-vision";
import { ocrDocumentReader } from "./ocr/ocr-reader";
import { PDF_TEXT_PROVIDER, PdfTextExtractor } from "./extractors/pdf-text";
import { GeminiCommandInterpreter, misconfiguredInterpreter } from "./voice/gemini-interpreter";
import { GnaniSpeechToText, type GnaniFormat, type GnaniModel } from "./voice/gnani";
import { GnaniTextToSpeech, type GnaniTtsModel } from "./voice/gnani-tts";
import { DisabledSpeechToText, MockSpeechToText, MockTextToSpeech, RuleBasedInterpreter } from "./voice/offline";
import { SPEECH_LANGUAGES, type CommandInterpreter, type SpeechLanguage, type SpeechToText, type TextToSpeech } from "./voice/ports";
import type { BatchRepository, DocumentReader, Extractor } from "./ports";
import { AgentService } from "./agent/orchestrator";
import { BatchService, DEFAULT_DEMO_LIMITS, DEFAULT_ORG_LIMITS, DEFAULT_READING_LIMITS, DEFAULT_VOICE_LIMITS, type ReadingLimitsConfig, type VoiceLimitsConfig } from "./service";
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
  // D-163: digital PDFs read from their own text by fixed rules — no AI, no network, no key (the Docker demo default).
  if (provider === PDF_TEXT_PROVIDER) return new PdfTextExtractor();
  // TEST ONLY: another folder of synthetic documents and answer keys (local browser tests); default eval/synthetic.
  if (provider === "synthetic") return new SyntheticExtractor(process.env.SYNTHETIC_DIR?.trim() || undefined);
  if (provider === "claude") return new ClaudeExtractor();
  // Server-side only: the key is read here and never passed to client code (DESIGN.md §E.11).
  if (provider === "gemini") {
    try {
      return new GeminiExtractor({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL });
    } catch (e) {
      return new MisconfiguredExtractor("gemini", (e as Error).message); // e.g. a display name in GEMINI_MODEL: readings fail clearly, the app still runs
    }
  }
  throw new Error(`Unknown EXTRACTION_PROVIDER "${provider}" (expected "disabled", "fixture", "pdf-text", "synthetic", "gemini" or "claude")`);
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

/** D-084: optional overrides of the paid-reading limits (whole numbers ≥ 0). 0 turns that door off. Server-only. */
export function readingLimits(env: NodeJS.ProcessEnv = process.env): ReadingLimitsConfig {
  const n = (name: string, fallback: number) => {
    const raw = env[name];
    const v = raw === undefined || raw === "" ? NaN : Number(raw);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  const d = DEFAULT_READING_LIMITS;
  return {
    global: { perDay: n("READING_GLOBAL_PER_DAY", d.global.perDay), perMinute: n("READING_GLOBAL_PER_MINUTE", d.global.perMinute), concurrent: n("READING_GLOBAL_CONCURRENT", d.global.concurrent) },
    demo: { ...d.demo, concurrent: n("DEMO_READINGS_CONCURRENT", d.demo.concurrent) },
    provider: { perDay: n("READING_PROVIDER_CALLS_PER_DAY", d.provider.perDay), perMinute: n("READING_PROVIDER_CALLS_PER_MINUTE", d.provider.perMinute), tokensPerDay: n("READING_PROVIDER_TOKENS_PER_DAY", d.provider.tokensPerDay) },
    demoVisitor: { perDay: n("DEMO_VISITOR_READINGS_PER_DAY", d.demoVisitor.perDay), perMinute: n("DEMO_VISITOR_READINGS_PER_MINUTE", d.demoVisitor.perMinute) },
    demoNetwork: { perDay: n("DEMO_NETWORK_READINGS_PER_DAY", d.demoNetwork.perDay), perMinute: n("DEMO_NETWORK_READINGS_PER_MINUTE", d.demoNetwork.perMinute) },
    demoPass: { perDay: n("DEMO_PASSES_PER_DAY", d.demoPass.perDay), perNetworkPerDay: n("DEMO_PASSES_PER_NETWORK_PER_DAY", d.demoPass.perNetworkPerDay), difficulty: Math.min(24, n("DEMO_PASS_DIFFICULTY", d.demoPass.difficulty)) },
    documents: {
      signedIn: { maxPdfBytes: n("READING_MAX_PDF_BYTES", d.documents.signedIn.maxPdfBytes), maxPdfPages: n("READING_MAX_PDF_PAGES", d.documents.signedIn.maxPdfPages), maxPdfContentBytes: n("READING_MAX_PDF_CONTENT_BYTES", d.documents.signedIn.maxPdfContentBytes), maxImagePixels: n("READING_MAX_IMAGE_PIXELS", d.documents.signedIn.maxImagePixels) },
      demo: { maxPdfBytes: n("DEMO_MAX_PDF_BYTES", d.documents.demo.maxPdfBytes), maxPdfPages: n("DEMO_MAX_PDF_PAGES", d.documents.demo.maxPdfPages), maxPdfContentBytes: n("DEMO_MAX_PDF_CONTENT_BYTES", d.documents.demo.maxPdfContentBytes), maxImagePixels: n("DEMO_MAX_IMAGE_PIXELS", d.documents.demo.maxImagePixels) },
    },
    organisation: { ...d.organisation, perMinute: n("READING_ORG_PER_MINUTE", d.organisation.perMinute), concurrent: n("READING_ORG_CONCURRENT", d.organisation.concurrent) },
    user: { perDay: n("READING_USER_PER_DAY", d.user.perDay), perMinute: n("READING_USER_PER_MINUTE", d.user.perMinute) },
    document: { perDay: n("READING_DOCUMENT_PER_DAY", d.document.perDay) },
  };
}

/** D-086: optional overrides of the paid voice limits (whole numbers ≥ 0). 0 closes that door. Server-only. */
export function voiceLimits(env: NodeJS.ProcessEnv = process.env): VoiceLimitsConfig {
  const n = (name: string, fallback: number) => {
    const raw = env[name];
    const v = raw === undefined || raw === "" ? NaN : Number(raw);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  const one = (prefix: string, d: VoiceLimitsConfig["speak"]) => ({
    calls: { ...d.calls, perDay: n(`${prefix}_PROVIDER_CALLS_PER_DAY`, d.calls.perDay), perMinute: n(`${prefix}_PROVIDER_CALLS_PER_MINUTE`, d.calls.perMinute) },
    global: { perDay: n(`${prefix}_GLOBAL_PER_DAY`, d.global.perDay), perMinute: n(`${prefix}_GLOBAL_PER_MINUTE`, d.global.perMinute), concurrent: n(`${prefix}_GLOBAL_CONCURRENT`, d.global.concurrent) },
    // No daily allowance per organisation, user, visitor or network (D-108): only per-minute and concurrent limits.
    organisation: { perMinute: n(`${prefix}_ORG_PER_MINUTE`, d.organisation.perMinute), concurrent: n(`${prefix}_ORG_CONCURRENT`, d.organisation.concurrent) },
    user: { perMinute: n(`${prefix}_USER_PER_MINUTE`, d.user.perMinute) },
    demo: { perMinute: n(`${prefix}_DEMO_PER_MINUTE`, d.demo.perMinute), concurrent: n(`${prefix}_DEMO_CONCURRENT`, d.demo.concurrent) },
    demoVisitor: { perMinute: n(`${prefix}_DEMO_VISITOR_PER_MINUTE`, d.demoVisitor.perMinute) },
    demoNetwork: { perMinute: n(`${prefix}_DEMO_NETWORK_PER_MINUTE`, d.demoNetwork.perMinute) },
  });
  return { transcribe: one("VOICE_TRANSCRIBE", DEFAULT_VOICE_LIMITS.transcribe), speak: one("VOICE_SPEAK", DEFAULT_VOICE_LIMITS.speak) };
}

/** D-085: who may see the usage report. Exact ids only: nothing here means "everyone", and empty means nobody. */
export function usageAdmins(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set((env.USAGE_ADMIN_USER_IDS ?? "").split(",").map((id) => id.trim()).filter((id) => /^[0-9a-f-]{36}$/i.test(id)));
}

/** D-065: optional overrides of the demo workspace's paid-provider budget (whole numbers ≥ 0). */
export function demoLimits(env: NodeJS.ProcessEnv = process.env) {
  const n = (name: string, fallback: number) => {
    const v = Number(env[name]);
    return Number.isInteger(v) && v >= 0 ? v : fallback;
  };
  return {
    readingsPerDay: n("DEMO_READINGS_PER_DAY", DEFAULT_DEMO_LIMITS.readingsPerDay),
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
      // D-126: streamed spoken replies, only when explicitly turned on.
      speechStreaming: process.env.TTS_STREAMING?.trim() === "on",
      interpreter: createInterpreter(),
      defaultLanguage: speechLanguage(),
      demoLimits: demoLimits(),
      readingLimits: readingLimits(),
      voiceLimits: voiceLimits(),
      usageAdmins: usageAdmins(),
      orgLimits: orgLimits(),
      // D-117: durable document jobs, only when explicitly turned on (needs the document_jobs migration).
      documentJobs: process.env.DOCUMENT_JOBS?.trim() === "on",
      // D-146: with jobs on, only these organisations read through them (unset: all); others read inline as before.
      documentJobsOrgs: orgList(process.env.DOCUMENT_JOBS_ORGS),
      // D-118: Preview and Production share one database; each deployment's runners work only on its own jobs.
      jobScope: jobScope(),
      // D-129: how much one scheduler run takes on (steps in all, at the same time). Defaults in dispatcher.ts.
      dispatchLimits: dispatchLimits(),
      // D-131: section checks for every reading (JOB_SECTION_CHECKS=all) or the fallback's only (default).
      sectionChecks: process.env.JOB_SECTION_CHECKS?.trim() === "all" ? "all" : "fallback",
      // D-119: a backup reader only when explicitly configured (unset: the primary alone, as before).
      ...fallbackExtractorConfig(),
      // D-121/D-122: the fallback path's reader for document jobs, only when explicitly configured.
      ...fallbackDocumentReaderConfig(),
      // D-120: drafts saved at validation, only when explicitly turned on (needs the D-120 migration).
      liveDrafts: process.env.LIVE_DRAFTS?.trim() === "on",
      // D-138: injected primary-reader failures for Preview verification; refused in Production.
      readerTestFaults: readerTestFaults(),
      // D-146: the organisations test faults may act on (required in Production).
      readerTestFaultOrgs: readerTestFaultOrgs(),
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

/** The deployment's job scope (D-118): JOB_RUNNER_SCOPE, else Vercel's environment, else "development". */
export function jobScope(env: NodeJS.ProcessEnv = process.env): string {
  const chosen = (env.JOB_RUNNER_SCOPE ?? env.VERCEL_ENV ?? "development").trim().toLowerCase();
  return /^[a-z][a-z0-9-]{0,39}$/.test(chosen) ? chosen : "development";
}

/**
 * D-119: the backup reader, only when EXTRACTION_FALLBACK_PROVIDER names a provider other than the primary (the same one
 * again would only read the same document twice through the same outage) and other than "disabled".
 */
export function fallbackExtractorConfig(env: NodeJS.ProcessEnv = process.env): { fallbackExtractor?: Extractor } {
  const backup = env.EXTRACTION_FALLBACK_PROVIDER?.trim();
  const primary = env.EXTRACTION_PROVIDER?.trim() || "disabled";
  if (!backup || backup === "disabled") return {};
  if (backup === primary) {
    console.error("EXTRACTION_FALLBACK_PROVIDER is the same as EXTRACTION_PROVIDER; no backup reader is used.");
    return {};
  }
  return { fallbackExtractor: createExtractor(backup) };
}

/**
 * D-122: the fallback path's reader (OCR + structuring rules), only with FALLBACK_READER=cloud-vision and a key. It is
 * used only by document jobs (DOCUMENT_JOBS=on), and only after Gemini failed in a way that allows a fallback (D-121).
 * Unset (default): no fallback. Misconfigured: no fallback, and the reason logged (never the key).
 */
export function fallbackDocumentReaderConfig(env: NodeJS.ProcessEnv = process.env): { fallbackDocumentReader?: DocumentReader } {
  const chosen = env.FALLBACK_READER?.trim().toLowerCase();
  if (!chosen || chosen === "off" || chosen === "disabled") return {};
  if (chosen !== "cloud-vision") {
    console.error("FALLBACK_READER must be cloud-vision or off; no fallback reader is used.");
    return {};
  }
  if (!env.GOOGLE_CLOUD_VISION_API_KEY?.trim()) {
    console.error("FALLBACK_READER=cloud-vision needs GOOGLE_CLOUD_VISION_API_KEY; no fallback reader is used.");
    return {};
  }
  const raw = env.OCR_MIN_CONFIDENCE?.trim();
  const minConfidence = raw ? Number(raw) : undefined;
  if (minConfidence !== undefined && !(minConfidence > 0 && minConfidence <= 1)) {
    console.error("OCR_MIN_CONFIDENCE must be a number above 0 and at most 1; no fallback reader is used.");
    return {};
  }
  // Cost-controlled tests (2026-11-15): CLOUD_VISION_MAX_ATTEMPTS=1 turns off the adapter's one retry after a 429/5xx,
  // so a reading sends Cloud Vision at most one request. Unset: the default (2). Anything but 1-3 is refused.
  const attemptsRaw = env.CLOUD_VISION_MAX_ATTEMPTS?.trim();
  const maxAttempts = attemptsRaw ? Number(attemptsRaw) : undefined;
  if (maxAttempts !== undefined && !(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 3)) {
    console.error("CLOUD_VISION_MAX_ATTEMPTS must be 1, 2 or 3; no fallback reader is used.");
    return {};
  }
  return { fallbackDocumentReader: ocrDocumentReader(new CloudVisionOcr({ apiKey: env.GOOGLE_CLOUD_VISION_API_KEY, maxAttempts }), { minConfidence }) };
}

/** D-129: JOB_DISPATCH_MAX_STEPS (1–40) and JOB_DISPATCH_PARALLEL (1–8); anything else keeps the default. */
export function dispatchLimits(env: NodeJS.ProcessEnv = process.env): { maxSteps?: number; parallel?: number } {
  const n = (name: string, min: number, max: number) => {
    const v = Number(env[name]?.trim());
    return Number.isInteger(v) && v >= min && v <= max ? v : undefined;
  };
  const maxSteps = n("JOB_DISPATCH_MAX_STEPS", 1, 40);
  const parallel = n("JOB_DISPATCH_PARALLEL", 1, 8);
  return { ...(maxSteps ? { maxSteps } : {}), ...(parallel ? { parallel } : {}) };
}
