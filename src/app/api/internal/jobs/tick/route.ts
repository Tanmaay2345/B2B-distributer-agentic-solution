import { createHash, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { getService } from "@/server/container";

/**
 * The scheduler's door to the document job runner (D-118). Called every minute by Supabase pg_cron through pg_net, with
 * `Authorization: Bearer <JOB_RUNNER_SECRET>`. Not for browsers: no session, no organisation; it only wakes the runner,
 * which works through due steps of any organisation under the same claims, leases and checks as every other trigger.
 *
 *   * JOB_RUNNER_SECRET unset (or shorter than 32 characters): the endpoint does not exist (404).
 *   * wrong or missing secret: 401, nothing runs.
 *   * right secret: 202 at once; the run continues after the answer (bounded: a few steps, no new claim after 20 s),
 *     so the scheduler's short request timeout never cuts a reading off.
 */
export async function POST(request: Request) {
  const secret = process.env.JOB_RUNNER_SECRET?.trim() ?? "";
  if (secret.length < 32) return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "Not found." } }, { status: 404 });
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!sameSecret(given, secret)) return Response.json({ ok: false, error: { code: "UNAUTHENTICATED", message: "Not allowed." } }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { trigger?: unknown } | null;
  const trigger = body?.trigger === "manual" ? "manual" : "scheduler";
  const service = getService();
  const run = () => service.dispatchJobs(trigger).catch((e) => console.error("job tick", e instanceof Error ? e.name : "unknown"));
  try {
    after(run);
  } catch {
    await run(); // outside a request (scripts): run now
  }
  return Response.json({ ok: true, data: { accepted: true, jobs: service.documentJobsEnabled } }, { status: 202 });
}

/** Only POST: a scheduler request, never a link someone opens. */
export function GET() {
  return Response.json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST." } }, { status: 405, headers: { Allow: "POST" } });
}

/** Constant-time comparison of two secrets of any length (hashed first, so lengths do not leak either). */
function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b) && given.length > 0;
}
