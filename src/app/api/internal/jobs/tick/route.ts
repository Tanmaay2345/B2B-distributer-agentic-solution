import { after } from "next/server";
import { getService } from "@/server/container";
import { refuseWithoutRunnerSecret } from "@/server/jobs/runner-secret";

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
  const refused = refuseWithoutRunnerSecret(request);
  if (refused) return refused;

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
