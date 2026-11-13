import { FAILURE_POLICY } from "@/domain/extraction-failure";
import { ExtractionError, type DocumentReader, type ExtractorInput, type ProviderAttemptRecord } from "../ports";

/**
 * A controlled fallback between two readers (D-119, harness Phase 4). Off unless a second reader is configured
 * (EXTRACTION_FALLBACK_PROVIDER); then:
 *
 *   * the primary reads first, exactly as before (its own retries, D-114);
 *   * only if it ends with a failure whose category allows a fallback (FAILURE_POLICY: the provider was unavailable,
 *     overloaded, timed out, rate-limited, out of quota, or unreachable) does the second reader read the same document;
 *   * a primary that answered — even with something the check then rejects — is never "corrected" by the second reader,
 *     and a content judgement (not a sales document), a configuration fault or our own limits never fall back;
 *   * only one reader's answer is ever returned: nothing is merged, and the result says which reader answered and why
 *     the primary did not (`source.fallbackFrom`). It goes through the same validation and human review as any reading.
 *
 * Every request of both readers asks for its own permission under the same reservation (D-085): the second reader's
 * requests are numbered after the primary's, and all attempts are reported together, each with the reader it went to.
 */
export function fallbackReader(primary: DocumentReader, secondary: DocumentReader): DocumentReader {
  return {
    kind: primary.kind,
    provider: primary.provider,
    model: primary.model,
    demo: primary.demo && secondary.demo,
    // The composite asks for permission for both readers itself (see `run`), so the caller must not ask again.
    gatesRequests: true,
    async read(input: ExtractorInput) {
      const attempts: ProviderAttemptRecord[] = [];
      const report = () => input.onAttempts?.([...attempts]);
      let sent = 0;
      const run = async (reader: DocumentReader) => {
        const base = sent;
        const own: ProviderAttemptRecord[] = [];
        const beforeRequest = input.beforeRequest
          ? async (n: number) => {
              await input.beforeRequest!(base + n);
              sent = Math.max(sent, base + n);
            }
          : undefined;
        try {
          if (!reader.gatesRequests) await beforeRequest?.(1);
          return await reader.read({ ...input, beforeRequest, onAttempts: (a) => own.push(...a) });
        } finally {
          sent = Math.max(sent, base + own.length);
          attempts.push(...own.map((a) => ({ ...a, n: base + a.n, provider: reader.provider })));
        }
      };
      try {
        const result = await run(primary);
        report();
        return result;
      } catch (error) {
        const category = error instanceof ExtractionError ? error.category : null;
        if (!category || !FAILURE_POLICY[category].fallbackEligible) {
          report();
          throw error;
        }
        try {
          const result = await run(secondary);
          report();
          return { ...result, source: { ...result.source, fallbackFrom: { provider: primary.provider, model: primary.model, category } }, attempts: attempts.map((a) => ({ ...a })) };
        } catch (second) {
          report();
          throw second;
        }
      }
    },
  };
}
