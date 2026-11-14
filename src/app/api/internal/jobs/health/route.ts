import { getService } from "@/server/container";
import { refuseWithoutRunnerSecret } from "@/server/jobs/runner-secret";

/**
 * D-129: is the document job scheduler running and keeping up? For a monitor (or the operator), with the scheduler's
 * secret like the tick (404 without JOB_RUNNER_SECRET, 401 without the right one). 200 when healthy, 503 when not, so a
 * plain uptime check alerts. Counts and times of this deployment's jobs only: no organisation, document or reading data.
 */
export async function POST(request: Request) {
  const refused = refuseWithoutRunnerSecret(request);
  if (refused) return refused;
  const service = getService();
  if (!service.documentJobsEnabled) return Response.json({ ok: true, data: { jobs: false } }, { status: 200 });
  try {
    const health = await service.schedulerHealth();
    return Response.json({ ok: health.ok, data: { jobs: true, ...health } }, { status: health.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("ALERT document-jobs health unavailable", e instanceof Error ? e.name : "unknown");
    return Response.json({ ok: false, error: { code: "UNAVAILABLE", message: "Health could not be read." } }, { status: 503 });
  }
}

/** Only POST, like the tick: never a link someone opens. */
export function GET() {
  return Response.json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST." } }, { status: 405, headers: { Allow: "POST" } });
}
