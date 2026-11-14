import { after } from "next/server";
import { getAgentService, getService } from "@/server/container";
import { refuseWithoutRunnerSecret } from "@/server/jobs/runner-secret";

/**
 * D-144: no agent task is started being advanced after this long into a tick. The dispatch claims steps for 20 s and a
 * step runs at most 170 s; advancing a task is reads and checks only (seconds), so the tick ends inside the 300 s limit.
 */
const AGENT_ADVANCE_WINDOW_MS = 240_000;

/**
 * The scheduler's door to the document job runner (D-118) and, after its dispatch, to the agent tasks that follow those
 * jobs (D-144) — the only thing that moves backend work on when no request is open. Called every minute by Supabase pg_cron through pg_net, with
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
  const started = Date.now();
  // D-144: one tick = the job steps due (dispatch, bounded), then the agent tasks following those jobs (observe and move
  // on, no job step). Both run here, in the scheduler's request, whether or not any browser is open.
  const run = async () => {
    await service.dispatchJobs(trigger).catch((e) => console.error("job tick", e instanceof Error ? e.name : "unknown"));
    if (service.documentJobsEnabled) {
      await getAgentService()
        .advanceFollowing({ until: started + AGENT_ADVANCE_WINDOW_MS })
        .catch((e) => console.error("agent tick", e instanceof Error ? e.name : "unknown"));
    }
  };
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
