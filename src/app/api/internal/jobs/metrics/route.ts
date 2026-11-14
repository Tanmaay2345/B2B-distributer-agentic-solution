import { getService } from "@/server/container";
import { refuseWithoutRunnerSecret } from "@/server/jobs/runner-secret";

/**
 * D-133: the document job harness's metrics for an operator or a monitor: per-step attempts, successes, retries,
 * timeouts and durations; queue wait; job time; provider failure rates; estimated cost; and the alerts they raise. With
 * the scheduler's secret, like the tick and health (404 without JOB_RUNNER_SECRET, 401 without the right one).
 * Body (optional): { "hours": 1–168 } (default 1). This deployment's jobs only; counts, times and costs, no content.
 */
export async function POST(request: Request) {
  const refused = refuseWithoutRunnerSecret(request);
  if (refused) return refused;
  const service = getService();
  if (!service.documentJobsEnabled) return Response.json({ ok: true, data: { enabled: false } });
  const body = (await request.json().catch(() => null)) as { hours?: unknown } | null;
  const hours = typeof body?.hours === "number" && Number.isFinite(body.hours) ? Math.min(168, Math.max(1, body.hours)) : 1;
  try {
    const metrics = await service.jobMetrics(hours * 60 * 60_000);
    return Response.json({ ok: true, data: { enabled: true, ...metrics } }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("job metrics unavailable", e instanceof Error ? e.name : "unknown");
    return Response.json({ ok: false, error: { code: "UNAVAILABLE", message: "Metrics could not be read." } }, { status: 503 });
  }
}

/** Only POST: never a link someone opens. */
export function GET() {
  return Response.json({ ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST." } }, { status: 405, headers: { Allow: "POST" } });
}
