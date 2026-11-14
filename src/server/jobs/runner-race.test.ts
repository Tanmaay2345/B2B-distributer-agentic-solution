import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_POLICY_VERSION, newStep, type ClaimedStep, type DocumentJob, type StepCompletion } from "@/domain/jobs";
import { JsonFileRepository } from "../adapters/local";
import type { BatchRepository } from "../ports";
import { DEFAULT_JOB_TIMINGS, JobRunner } from "./runner";
import { forceRace } from "./race-gates";

/**
 * D-134: the race found in M6, reproduced deterministically (gates, not timing). A run claims step A and, with a slot
 * free, asks for another step; that claim looks BEFORE A's completion commits its next step B, and returns empty AFTER
 * A has finished. The run then saw nothing running and nothing claimed, and stopped — leaving B due but unclaimed until
 * a later run. Fixed by looking again whenever a step finished during the claim.
 */
const clock = new Date("2026-11-14T09:00:00.000Z");
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "race-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function twoStepJob(repo: BatchRepository) {
  const job: DocumentJob = { id: "job-race", orgId: "org-a", batchId: "batch-race", status: "queued", failureCategory: null, batchClaimId: "c", createdBy: "u", runnerScope: "default", path: "primary", createdAt: clock.toISOString(), updatedAt: clock.toISOString(), quotaContext: { demo: false, userId: "u", clientKey: "user:u", networkKey: null }, policyVersion: JOB_POLICY_VERSION };
  await repo.createJob(job, newStep(job.id, job.orgId, "read_document", 1, "step-a", clock, { reservationId: null }));
}

function executor(race: { queried: Promise<void> }) {
  const ran: string[] = [];
  return {
    ran,
    executeStep: async ({ step }: ClaimedStep): Promise<StepCompletion> => {
      ran.push(step.step);
      if (step.step === "read_document") {
        await race.queried; // A finishes only once the second claim has looked
        return { status: "succeeded", output: { result: null, failure: { message: "x", category: "unknown" }, attempts: [], providerCalled: false, reservationId: null }, outputSchema: "read-outcome@1", next: newStep("job-race", "org-a", "save_reading", 2, "step-b", clock, { fromStepId: "step-a" }) };
      }
      return { status: "succeeded", output: { documentStatus: "in_review" }, outputSchema: "job-end@1", job: { status: "needs_review" } };
    },
    abandon: async () => {},
  };
}

describe("a step finishing while a claim is in flight (D-134)", () => {
  it("run: the step it adds is claimed in the same run, not left for a later one", async () => {
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    await twoStepJob(repo);
    const race = forceRace(repo);
    const exec = executor(race);
    const runner = new JobRunner(repo, exec, { now: () => clock, newId: () => crypto.randomUUID() }, DEFAULT_JOB_TIMINGS);
    expect(await runner.runJob("job-race")).toBe(2);
    expect(exec.ran).toEqual(["read_document", "save_reading"]);
    expect((await repo.getJob("job-race"))!.job.status).toBe("needs_review");
  });

  it("dispatch (the scheduler's run): the same", async () => {
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    await twoStepJob(repo);
    const race = forceRace(repo);
    const exec = executor(race);
    const runner = new JobRunner(repo, exec, { now: () => clock, newId: () => crypto.randomUUID() }, DEFAULT_JOB_TIMINGS);
    const runs = await runner.dispatch({ maxSteps: 8, parallel: 4, claimUntil: clock.getTime() + 60_000 });
    expect(runs.map((r) => [r.step, r.outcome])).toEqual([["read_document", "succeeded"], ["save_reading", "succeeded"]]);
  });
});
