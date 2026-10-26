/**
 * Per-attempt HTTP timing for the evaluation script only (never used by the app). Wraps a fetch
 * function and records, for every attempt the SDK makes (including its silent retries): method,
 * host + path (no query string), status, time to response headers, time until the body finished,
 * body size and any Retry-After value. Request/response bodies and headers carrying credentials
 * are never read or stored.
 */

import { causeCodes } from "@/server/extractors/gemini-errors";

export interface HttpAttempt {
  n: number;
  method: string;
  /** host + path only (the query string is dropped). */
  target: string;
  /** Seconds after tracing started when this attempt began. */
  startSeconds: number;
  status: number | null;
  /** Error class when the attempt failed without a response (e.g. TypeError, AbortError). */
  error: string | null;
  /** Codes along the error's cause chain (e.g. UND_ERR_CONNECT_TIMEOUT, ENOTFOUND); never messages. */
  causeCodes: string[];
  headersSeconds: number | null;
  completeSeconds: number | null;
  bytes: number | null;
  retryAfter: string | null;
}

export function traceFetch(base: typeof fetch, now: () => number = () => performance.now()) {
  const attempts: HttpAttempt[] = [];
  const t0 = now();
  const traced: typeof fetch = async (input, init) => {
    const started = now();
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const a: HttpAttempt = { n: attempts.length + 1, method, target: url.host + url.pathname, startSeconds: (started - t0) / 1000, status: null, error: null, causeCodes: [], headersSeconds: null, completeSeconds: null, bytes: null, retryAfter: null };
    attempts.push(a);
    let res: Response;
    try {
      res = await base(input, init);
    } catch (e) {
      a.error = e instanceof Error ? e.name : "Error"; // the name only: messages can contain URLs
      a.causeCodes = causeCodes(e);
      a.completeSeconds = (now() - started) / 1000;
      throw e;
    }
    a.status = res.status;
    a.headersSeconds = (now() - started) / 1000;
    a.retryAfter = res.headers.get("retry-after-ms") ? `${res.headers.get("retry-after-ms")} ms` : res.headers.get("retry-after");
    // Time the body on a copy, so the SDK receives the original response untouched.
    void res
      .clone()
      .arrayBuffer()
      .then((b) => {
        a.bytes = b.byteLength;
        a.completeSeconds = (now() - started) / 1000;
      })
      .catch(() => {
        a.completeSeconds = (now() - started) / 1000;
      });
    return res;
  };
  return { fetch: traced, attempts };
}

const s = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)} s`);

/** One line per attempt, safe to print. */
export function formatAttempts(attempts: HttpAttempt[]): string[] {
  if (attempts.length === 0) return ["HTTP attempts: 0"];
  return [
    `HTTP attempts: ${attempts.length}${attempts.length > 1 ? " (retried)" : ""}`,
    ...attempts.map(
      (a) =>
        `  #${a.n} ${a.method} ${a.target} → ${a.status ?? `no response (${a.error}${a.causeCodes.length ? `: ${a.causeCodes.join(", ")}` : ""})`} · started +${a.startSeconds.toFixed(1)} s · headers ${s(a.headersSeconds)} · complete ${s(a.completeSeconds)}` +
        (a.bytes !== null ? ` · ${a.bytes} bytes` : "") +
        (a.retryAfter ? ` · retry-after ${a.retryAfter}` : ""),
    ),
  ];
}
