import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplaySpeechToText, sha256, storedCodemixTranscripts } from "@/eval/replay-speech";
import { SYNTHETIC_DIR } from "@/eval/synthetic";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { SyntheticExtractor } from "./extractors/synthetic";
import { BatchService } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

/**
 * The code-mix recordings through the app's real routes (D-050/D-051), offline: each WAV is posted to
 * /api/voice/transcriptions; the speech provider replays the transcript Gnani returned for exactly that
 * file (no new request). Skipped where the git-ignored recordings / real run are not present.
 */
const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));
const stored = storedCodemixTranscripts(process.cwd(), "en-IN");
const suite = describe.skipIf(!stored || Object.keys(stored.byId).length < 4);
const headers = { "x-dev-user-id": "codemix-e2e", "x-dev-org-id": "codemix-e2e-org" };
const g = globalThis as unknown as { batchService?: BatchService };
let dir: string;
let replay: ReplaySpeechToText;

beforeAll(async () => {
  if (!stored) return;
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "codemix-e2e-"));
  replay = new ReplaySpeechToText(Object.fromEntries(Object.values(stored.byId).map((v) => [sha256(v.audio), v])));
  g.batchService = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new SyntheticExtractor(), speech: replay, interpreter: new RuleBasedInterpreter() });
});
afterAll(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const json = async (res: Response) => (await res.json()) as { ok: boolean; data?: any; error?: { code: string } };
const post = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

/** Fresh s02 in review, then the recording through the voice route and the commands route. */
async function run(id: string) {
  const service = g.batchService!.forActor({ userId: headers["x-dev-user-id"], orgId: headers["x-dev-org-id"] });
  for (const b of await service.list()) if (b.status !== "cancelled") await service.cancel(b.id);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(await readFile(path.join(SYNTHETIC_DIR, "images", "s02-three-stores.png")))], { type: "image/png" }), "s02.png");
  const batchId = (await json(await (await import("@/app/api/batches/route")).POST(new Request("http://localhost/api/batches", { method: "POST", headers, body: form })))).data.batchId as string;
  while (background.length) await background.shift()!();
  const audio = new FormData();
  audio.append("audio", new Blob([stored!.byId[id].audio as BlobPart], { type: "audio/wav" }), `${id}.wav`);
  audio.append("batchId", batchId);
  const t = await json(await (await import("@/app/api/voice/transcriptions/route")).POST(new Request("http://localhost/api/voice/transcriptions", { method: "POST", headers, body: audio })));
  const c = await json(await (await import("@/app/api/batches/[id]/commands/route")).POST(post({ transcriptionId: t.data.transcription.id }), { params: Promise.resolve({ id: batchId }) }));
  const stored_ = async () => (await json(await (await import("@/app/api/batches/[id]/route")).GET(new Request("http://localhost/api", { headers }), { params: Promise.resolve({ id: batchId }) }))).data;
  return { batchId, transcript: t.data.transcription.transcript as string, outcome: c.data, stored: stored_ };
}

suite("code-mix recordings through the real routes (replayed Gnani transcripts)", () => {
  it("c01 / c03 'kalgat': Colgate 100g is OFFERED; choosing it gives the proposal 24 → 30; nothing changes before confirming", async () => {
    for (const id of ["c01", "c03"]) {
      const r = await run(id);
      expect(r.outcome).toMatchObject({ status: "clarification_required", candidates: [{ label: "Colgate 100g" }] });
      expect(r.outcome.clarificationId).toBeTruthy();
      const chosen = await json(await (await import("@/app/api/batches/[id]/clarifications/[clarificationId]/resolve/route")).POST(post({ candidateId: r.outcome.candidates[0].id }), { params: Promise.resolve({ id: r.batchId, clarificationId: r.outcome.clarificationId }) }));
      expect(chosen.data).toMatchObject({ status: "proposal_created", proposal: { valueCheck: { before: "24", value: "30", mustRetype: true } } });
      if (id === "c03") {
        // The delivery clause is not saved with the change, and that stays visible before and after the choice.
        expect(r.outcome.message).toMatch(/Not saved: "kal delivery rakhna"/);
        expect(chosen.data.proposal.reasons.join(" ")).toMatch(/Not saved: "kal delivery rakhna"/);
      }
      const after = await r.stored();
      expect(after.batch.review.rows.find((x: { productName: { value: string } }) => x.productName.value === "Colgate 100g").quantity.value).toBe(24);
      expect(after.orders).toEqual([]);
    }
  });

  it("c02 (number lost) and c04 (no product) are refused with a reason; nothing changes", async () => {
    const c02 = await run("c02");
    expect(c02.outcome).toMatchObject({ status: "ask", missing: "value" }); // D-079: asked for, not refused
    const c04 = await run("c04");
    expect(c04.outcome).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/^Which product\?/) });
    expect((await c04.stored()).orders).toEqual([]);
    expect(replay.calls).toBeGreaterThanOrEqual(4); // every recording went through the voice route
  });
});
