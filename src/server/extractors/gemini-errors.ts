/**
 * Safe details of a failed Gemini request, for retry decisions and diagnostics (D-047).
 * Reads only Google's error envelope ({ error: { code, status, message, details } }) and the
 * Retry-After headers. Never reads request objects, request headers or document content; the
 * provider message is truncated and has the API key removed.
 */

export interface QuotaViolation {
  metric: string | null;
  id: string | null;
  /** e.g. { model, location } — names only, no user data. */
  dimensions: Record<string, string>;
  value: string | null;
}

export interface ProviderErrorDetails {
  kind: "http" | "network" | "aborted";
  httpStatus: number | null;
  /** Google status name, e.g. RESOURCE_EXHAUSTED, UNAVAILABLE. */
  status: string | null;
  /** Provider message, truncated to 300 characters, key removed. */
  message: string | null;
  quota: QuotaViolation[];
  /** From the Retry-After / Retry-After-Ms headers. */
  retryAfterSeconds: number | null;
  /** From the google.rpc.RetryInfo detail in the body. */
  retryDelaySeconds: number | null;
  /** Error class for failures without an HTTP answer. */
  errorName: string | null;
  /** System/undici codes found along the error's cause chain (e.g. UND_ERR_CONNECT_TIMEOUT, ENOTFOUND). */
  causeCodes: string[];
}

const MAX_MESSAGE = 300;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** "30s" / "1.5s" (protobuf Duration JSON) → seconds. */
export function durationSeconds(v: unknown): number | null {
  const m = typeof v === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(v.trim()) : null;
  return m ? Number(m[1]) : null;
}

/** Retry-After-Ms, Retry-After seconds or HTTP date → seconds (null if absent or unparsable). */
export function retryAfterSeconds(headers: { get(name: string): string | null } | null | undefined, now: () => number = Date.now): number | null {
  if (!headers || typeof headers.get !== "function") return null;
  const ms = Number(headers.get("retry-after-ms") ?? NaN);
  if (Number.isFinite(ms) && ms >= 0) return ms / 1000;
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, (at - now()) / 1000) : null;
}

/** Finds Google's { code, status, message, details } object in the shapes the SDK produces. */
function envelope(source: unknown): Record<string, unknown> | null {
  const o = obj(source);
  if (!o) return null;
  for (const candidate of [obj(obj(o.error)?.error), obj(o.error), o]) {
    if (candidate && ("code" in candidate || "status" in candidate || "details" in candidate) && ("message" in candidate || "status" in candidate)) return candidate;
  }
  return null;
}

export function providerErrorFromBody(body: unknown, httpStatus: number | null, headers: { get(name: string): string | null } | null | undefined, redact: (s: string) => string = (s) => s): ProviderErrorDetails {
  const e = envelope(typeof body === "string" ? safeJson(body) : body);
  const quota: QuotaViolation[] = [];
  let retryDelay: number | null = null;
  for (const d of Array.isArray(e?.details) ? e!.details : []) {
    const detail = obj(d);
    const type = str(detail?.["@type"]) ?? "";
    if (type.endsWith("google.rpc.RetryInfo")) retryDelay = durationSeconds(detail?.retryDelay);
    if (type.endsWith("google.rpc.QuotaFailure") && Array.isArray(detail?.violations)) {
      for (const v of detail.violations) {
        const viol = obj(v);
        const dims = obj(viol?.quotaDimensions) ?? {};
        quota.push({
          metric: str(viol?.quotaMetric),
          id: str(viol?.quotaId),
          dimensions: Object.fromEntries(Object.entries(dims).filter(([, val]) => typeof val === "string").map(([k, val]) => [k, (val as string).slice(0, 80)])),
          value: viol?.quotaValue === undefined ? null : String(viol.quotaValue),
        });
      }
    }
  }
  const message = str(e?.message);
  return {
    kind: "http",
    httpStatus: httpStatus ?? (typeof e?.code === "number" ? e.code : null),
    status: str(e?.status),
    message: message ? redact(message).slice(0, MAX_MESSAGE) : null,
    quota,
    retryAfterSeconds: retryAfterSeconds(headers),
    retryDelaySeconds: retryDelay,
    errorName: null,
    causeCodes: [],
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * Details of anything the SDK threw. Works for both the exported `ApiError` and the
 * interactions client's own error classes (e.g. RateLimitError), which are NOT `ApiError`.
 */
export function describeGeminiError(error: unknown, redact: (s: string) => string = (s) => s): ProviderErrorDetails {
  const e = obj(error) ?? {};
  const name = error instanceof Error ? error.name : "Error";
  const status = typeof e.status === "number" ? e.status : null;
  if (status !== null) {
    // Interactions errors carry the parsed body in `.error`; the older ApiError only in its message.
    const body = e.error !== undefined ? e.error : error instanceof Error ? safeJson(error.message.replace(/^[^{]*/, "")) : null;
    return providerErrorFromBody(body, status, obj(e.headers) as { get(name: string): string | null } | null, redact);
  }
  const aborted = name === "AbortError" || name === "APIUserAbortError" || name === "RequestAbortedError";
  return { kind: aborted ? "aborted" : "network", httpStatus: null, status: null, message: null, quota: [], retryAfterSeconds: null, retryDelaySeconds: null, errorName: name, causeCodes: causeCodes(error) };
}

/** Codes only (upper-case identifiers), never messages: those can contain URLs. Follows `cause` (and AggregateError members) a few levels deep. */
export function causeCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const visit = (e: unknown, depth: number) => {
    const o = obj(e);
    if (!o || depth > 6 || seen.has(e)) return;
    seen.add(e);
    if (typeof o.code === "string" && /^[A-Z][A-Z0-9_]{1,60}$/.test(o.code) && !codes.includes(o.code)) codes.push(o.code);
    visit(o.cause, depth + 1);
    if (Array.isArray(o.errors)) for (const inner of o.errors.slice(0, 5)) visit(inner, depth + 1);
  };
  visit(error, 0);
  return codes;
}

/** A quota that will not recover within this request (a daily quota, or a limit of 0 on this project). */
export function isHardQuota(d: ProviderErrorDetails): boolean {
  return d.quota.some((q) => q.value === "0" || /per.?day/i.test(`${q.id ?? ""} ${q.metric ?? ""}`));
}
