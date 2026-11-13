/**
 * Why a reading failed, as a category the orchestration can act on (D-116, harness Phase 1). Every reader (Gemini today,
 * the OCR fallback later) and the service set one of these where the error is created. Phase 1 only records them: nothing
 * routes on them yet, and no message, retry or status changes because of them.
 */

export const EXTRACTION_FAILURE_CATEGORIES = [
  /** The provider said it cannot serve now (HTTP 503 / UNAVAILABLE, including a 503 without the provider's error body). */
  "provider_unavailable",
  /** The provider answered 503 or 429 and then did not finish within the time limit. */
  "provider_overloaded_timeout",
  /** No answer within the time limit, with no earlier sign of overload. */
  "provider_timeout",
  /** Another server-side error from the provider (5xx other than 503, or an unexpected status). */
  "provider_error",
  /** HTTP 429 that is not a used-up quota: wait and try again. */
  "rate_limited",
  /** A daily or zero quota at the provider: retrying today cannot succeed. */
  "quota_exhausted",
  /** The provider could not be reached (connection or DNS errors). */
  "network",
  /** The provider rejected the server's credentials (401 / 403). */
  "credentials",
  /** The configured model does not exist or is not available to this project (404). */
  "model_unavailable",
  /** The reader is not configured (no key, turned off, invalid setting). */
  "not_configured",
  /** The provider refused the request itself (400): most likely the file. */
  "invalid_request",
  /** The file is beyond what the reader accepts (e.g. Gemini's 20 MB inline limit). */
  "document_too_large",
  /** The provider stopped before the answer was complete (output limit). */
  "incomplete_output",
  /** The answer was empty, not JSON, or did not match the expected structure. */
  "malformed_output",
  /** The reader judged the file not to be a sales document. */
  "not_a_sales_document",
  /** Our own reading limits refused the request before it was sent (D-084, D-085). */
  "limit_refused",
  /** Our own limit checks could not run (database unavailable): nothing was sent. */
  "limits_unavailable",
  /** The reader does not accept this file (e.g. the synthetic reader and an unknown slip). */
  "unsupported_document",
  /** Not classified: an unexpected error. */
  "unknown",
] as const;

export type ExtractionFailureCategory = (typeof EXTRACTION_FAILURE_CATEGORIES)[number];

export interface FailurePolicy {
  /** Waiting and reading again with the same provider can help. */
  retryLater: boolean;
  /** A different reader (the OCR fallback) may be tried: the failure is the provider's, not the document's or ours. */
  fallbackEligible: boolean;
  /** Who can fix it when nothing else helps. */
  fix: "wait" | "administrator" | "person_reviewing" | "none";
}

/**
 * What each category allows (harness design §6). Phase 1 defines the table and tests it; the job runner (Phase 2 onwards)
 * is the first code that reads it. A content judgement (not a sales document) or our own limits never trigger a fallback,
 * and neither does a configuration fault, which another reader would only hide.
 */
export const FAILURE_POLICY: Record<ExtractionFailureCategory, FailurePolicy> = {
  provider_unavailable: { retryLater: true, fallbackEligible: true, fix: "wait" },
  provider_overloaded_timeout: { retryLater: true, fallbackEligible: true, fix: "wait" },
  provider_timeout: { retryLater: true, fallbackEligible: true, fix: "wait" },
  provider_error: { retryLater: true, fallbackEligible: true, fix: "wait" },
  rate_limited: { retryLater: true, fallbackEligible: true, fix: "wait" },
  quota_exhausted: { retryLater: false, fallbackEligible: true, fix: "administrator" },
  network: { retryLater: true, fallbackEligible: true, fix: "wait" },
  credentials: { retryLater: false, fallbackEligible: false, fix: "administrator" },
  model_unavailable: { retryLater: false, fallbackEligible: false, fix: "administrator" },
  not_configured: { retryLater: false, fallbackEligible: false, fix: "administrator" },
  invalid_request: { retryLater: false, fallbackEligible: false, fix: "person_reviewing" },
  document_too_large: { retryLater: false, fallbackEligible: false, fix: "person_reviewing" },
  incomplete_output: { retryLater: true, fallbackEligible: false, fix: "person_reviewing" },
  malformed_output: { retryLater: true, fallbackEligible: false, fix: "person_reviewing" },
  not_a_sales_document: { retryLater: false, fallbackEligible: false, fix: "person_reviewing" },
  limit_refused: { retryLater: true, fallbackEligible: false, fix: "wait" },
  limits_unavailable: { retryLater: true, fallbackEligible: false, fix: "wait" },
  unsupported_document: { retryLater: false, fallbackEligible: false, fix: "person_reviewing" },
  unknown: { retryLater: false, fallbackEligible: false, fix: "administrator" },
};

export const isExtractionFailureCategory = (v: unknown): v is ExtractionFailureCategory => typeof v === "string" && (EXTRACTION_FAILURE_CATEGORIES as readonly string[]).includes(v);
