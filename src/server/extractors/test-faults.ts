import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { ExtractionError, type DocumentReader, type ProviderAttemptRecord } from "../ports";

/**
 * D-138 (M9, Preview verification): a TEST-ONLY switch that makes the primary reader fail on purpose, so the immediate
 * fallback (D-137) can be verified against the real Cloud Vision service without waiting for Gemini to fail by itself.
 *
 *   * On only with READER_TEST_FAULTS=on. In Production (D-146) only together with READER_TEST_FAULTS_ORGS, and then
 *     only for those organisations' documents; without the list the setting is ignored and a warning is logged.
 *   * Acts only on a document whose file name carries a marker (`TEST_FAULT_MARKERS`); every other document is read
 *     normally, so success and failure can be tested on one deployment.
 *   * Replaces the primary read only (never the fallback reader). Gemini is NOT called: no request, no reservation used,
 *     nothing billed. The attempt is recorded as an injected failure, so the audit can never be mistaken for a real one.
 */
export const TEST_FAULT_MARKERS: Readonly<Record<string, ExtractionFailureCategory>> = {
  __fail_gemini_503__: "provider_unavailable",
  __fail_gemini_timeout__: "provider_timeout",
  __fail_gemini_429__: "rate_limited",
  __fail_gemini_quota__: "quota_exhausted",
  __fail_gemini_auth__: "credentials",
};

export const INJECTED_STOP_REASON = "injected test fault (test organisations only): the primary reader was not called";

/** The category a file name asks for, or null. */
export function testFaultFor(fileName: string): ExtractionFailureCategory | null {
  const lower = fileName.toLowerCase();
  for (const [marker, category] of Object.entries(TEST_FAULT_MARKERS)) if (lower.includes(marker)) return category;
  return null;
}

/** D-146: an organisation list from a comma-separated setting; null when unset or empty (meaning "every organisation"). */
export function orgList(value: string | undefined): ReadonlySet<string> | null {
  const ids = (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

/** D-146: the organisations test faults may act on (READER_TEST_FAULTS_ORGS); null = every organisation. */
export function readerTestFaultOrgs(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | null {
  return orgList(env.READER_TEST_FAULTS_ORGS);
}

/**
 * Whether the switch is on: READER_TEST_FAULTS=on. Outside Production that is enough (D-138). In Production (D-146) it
 * is on only together with READER_TEST_FAULTS_ORGS, so markers act on the listed (synthetic) organisations' documents
 * and on nobody else's; without the list it is refused, loudly.
 */
export function readerTestFaults(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.READER_TEST_FAULTS?.trim().toLowerCase() !== "on") return false;
  if (env.VERCEL_ENV === "production" && !readerTestFaultOrgs(env)) {
    console.error("READER_TEST_FAULTS is ignored in Production without READER_TEST_FAULTS_ORGS; no test faults are injected.");
    return false;
  }
  return true;
}

/** A reader standing in for `primary` that fails with `category` at once, without any request. */
export function injectedFaultReader(primary: DocumentReader, category: ExtractionFailureCategory): DocumentReader {
  return {
    kind: primary.kind,
    provider: primary.provider,
    model: primary.model,
    demo: primary.demo,
    gatesRequests: true, // it asks for no permission: it sends nothing
    async read(input) {
      const attempt: ProviderAttemptRecord = {
        n: 1,
        startedSeconds: 0,
        seconds: 0,
        outcome: category === "provider_timeout" ? "timed_out" : "error",
        category,
        provider: primary.provider,
        httpStatus: null,
        providerStatus: null,
        bodyKind: null,
        errorName: "InjectedTestFault",
        causeCodes: [],
        retryAfterSeconds: null,
        waitSeconds: null,
        stopReason: INJECTED_STOP_REASON,
        servedModel: null,
        tokens: null,
      };
      input.onAttempts?.([attempt]);
      throw new ExtractionError(`Injected test failure (${category.replace(/_/g, " ")}): ${primary.provider} was not called. Test verification only.`, category);
    },
  };
}
