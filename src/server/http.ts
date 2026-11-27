import { NextResponse } from "next/server";
import { describeDatabaseTarget } from "./database-target";
import { ZodError } from "zod";
import { ServiceError, type ServiceErrorCode } from "./service";

/**
 * One response shape for every JSON endpoint (frontend readiness, D-024):
 *   success → { ok: true, data }
 *   failure → { ok: false, error: { code, message, details?, fieldErrors? } }
 * "Clarification required" is a successful response whose data.status says so.
 */
const STATUS: Record<ServiceErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ACTION_EXPIRED: 410,
  ACTION_INVALID: 400,
  DOCUMENT_TYPE_NOT_PROCESSED: 422,
  EMPTY_FILE: 400,
  UNSUPPORTED_TYPE: 415,
  UNSUPPORTED_AUDIO: 415,
  AUDIO_TOO_LONG: 413,
  TOOL_REJECTED: 422,
  TASK_ACTIVE: 409,
  INVALID_TRANSITION: 409,
  FILE_TOO_LARGE: 413,
  DUPLICATE_DOCUMENT: 409,
  CONFLICT: 409,
  INVALID_EDIT: 400,
  VALIDATION_FAILED: 422,
  INVALID_STATE: 409,
  STALE_REVISION: 409,
  STALE_PROPOSAL: 409,
  CLARIFICATION_CLOSED: 409,
  STALE_CLARIFICATION: 409,
  PROPOSAL_CLOSED: 409,
  REVERT_NOT_POSSIBLE: 409,
  BLOCKING_ISSUES: 422,
  ALREADY_POPULATED: 409,
  FEATURE_DISABLED: 503,
  SPEECH_FAILED: 502,
  INTERPRETER_FAILED: 502,
  CONFIRMATION_REQUIRED: 409,
  PAID_CONFIRMATION_REQUIRED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  RATE_LIMITED: 429,
  SERVICE_UNAVAILABLE: 503,
  DEMO_PASS_REQUIRED: 403,
  DOCUMENT_NOT_ACCEPTED: 422,
  BAD_REQUEST: 400,
};

/** Parses a multipart body; a malformed body is a client error (400), not a server error. */
export async function readForm(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch {
    throw new ServiceError("BAD_REQUEST", "The upload could not be read. Send multipart/form-data.");
  }
}

/**
 * Refuses oversized uploads from the Content-Length header before the body is read
 * into memory (P-021). Bodies without the header are still checked after parsing.
 */
export function assertBodySize(request: Request, maxBytes: number, message = "The upload is too large."): void {
  const declared = Number(request.headers.get("content-length") ?? "");
  // Multipart framing adds a little overhead on top of the file itself.
  if (Number.isFinite(declared) && declared > maxBytes + 64 * 1024) {
    throw new ServiceError("FILE_TOO_LARGE", message);
  }
}

export function ok(data: unknown, status = 200): NextResponse {
  return NextResponse.json({ ok: true, data }, { status });
}

export function fail(code: string, message: string, status: number, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ ok: false, error: { code, message, ...extra } }, { status });
}

/** Runs a handler and maps domain/service errors; unexpected errors become a generic 500 with no internals. */
export async function handle(fn: () => Promise<unknown>): Promise<NextResponse> {
  const started = performance.now();
  let response: NextResponse;
  try {
    response = ok(await fn());
  } catch (error) {
    response = errorResponse(error);
  }
  // How long the server itself took, visible in the browser's network panel: tells a slow server from a slow network.
  response.headers.set("Server-Timing", `app;dur=${Math.round(performance.now() - started)}`);
  return response;
}

export function errorResponse(error: unknown): NextResponse {
  if (error instanceof ServiceError) {
    const { fieldErrors, ...details } = error.details ?? {};
    const response = fail(error.code, error.message, STATUS[error.code], {
      ...(Object.keys(details).length ? { details } : {}),
      ...(fieldErrors ? { fieldErrors } : {}),
    });
    if (typeof details.retryAfterSeconds === "number") response.headers.set("Retry-After", String(details.retryAfterSeconds));
    return response;
  }
  if (error instanceof ZodError) {
    const fieldErrors = Object.fromEntries(error.issues.map((i) => [i.path.map(String).join(".") || "body", i.message]));
    return fail("BAD_REQUEST", "Invalid request.", 400, { fieldErrors });
  }
  if (error instanceof SyntaxError) return fail("BAD_REQUEST", "Request body is not valid JSON.", 400);
  if (error instanceof Error && error.name === "ConfigurationError") {
    console.error("server configuration error:", error.message); // names settings, never their values
    return fail("NOT_CONFIGURED", "This server is not fully set up yet (data storage or sign-in). Ask your administrator.", 503);
  }
  // The database rejected the configured login (wrong password, or the pooler does not know the user): a setup
  // problem, not a bug. Logged without any credential; the target description never includes the password.
  if (isDatabaseLoginRefused(error)) {
    console.error("database login refused:", (error as { code?: string }).code ?? "unknown", "—", describeDatabaseTarget(process.env.DATABASE_URL));
    return fail("NOT_CONFIGURED", "This server is not fully set up yet (data storage or sign-in). Ask your administrator.", 503);
  }
  if (isBackendUnavailable(error)) {
    const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
    console.error("storage backend unavailable", code);
    // Where the database connection points (never the password), so a wrong host or format is visible in the logs.
    if (code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
      console.error("database target:", describeDatabaseTarget(process.env.DATABASE_URL));
    }
    return fail("STORAGE_UNAVAILABLE", "The database or file storage could not be reached. Please retry in a moment — a retry is not applied twice.", 503);
  }
  console.error("unhandled API error", error instanceof Error ? error.message : "unknown");
  return fail("INTERNAL", "Something went wrong. Please retry.", 500);
}

/** Database connection failures (postgres.js / Node) and Supabase Storage errors. */
const UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "57P01", "57P03", "53300"]);
function isBackendUnavailable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return (code !== undefined && UNAVAILABLE_CODES.has(code)) || (error instanceof Error && error.name === "StorageError");
}

/** PostgreSQL 28P01/28000 (password or role refused) or Supavisor's unknown tenant/user. */
export function isDatabaseLoginRefused(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (e.code === "28P01" || e.code === "28000") return true;
  return typeof e.message === "string" && /tenant or user not found/i.test(e.message);
}
