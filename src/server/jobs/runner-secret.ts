import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The scheduler's credential (D-118): `Authorization: Bearer <JOB_RUNNER_SECRET>`. Shared by the tick and health
 * endpoints (D-129), so both refuse in exactly the same way:
 *   * JOB_RUNNER_SECRET unset or shorter than 32 characters → the endpoint does not exist (404);
 *   * missing, wrong or differently formatted secret → 401.
 * Returns the refusal to send, or null when the caller holds the secret.
 */
export function refuseWithoutRunnerSecret(request: Request, env: NodeJS.ProcessEnv = process.env): Response | null {
  const secret = env.JOB_RUNNER_SECRET?.trim() ?? "";
  if (secret.length < 32) return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "Not found." } }, { status: 404 });
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!sameSecret(given, secret)) return Response.json({ ok: false, error: { code: "UNAUTHENTICATED", message: "Not allowed." } }, { status: 401 });
  return null;
}

/** Constant-time comparison of two secrets of any length (hashed first, so lengths do not leak either). */
function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b) && given.length > 0;
}
