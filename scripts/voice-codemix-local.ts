/**
 * Local end-to-end run of the code-mix recordings through the app's own routes — no paid request.
 *
 *   npm run voice-codemix-local
 *
 * For each eval/private/voice-codemix/c0N.wav: upload synthetic slip s02 → synthetic read →
 * POST /api/voice/transcriptions with the WAV (Gnani replaced by the transcript it already returned
 * for exactly this file, matched by SHA-256; see src/eval/replay-speech.ts) → POST
 * /api/batches/:id/commands → if a line is suggested, choose it → read the stored document back.
 * Nothing is confirmed or approved. Throwaway local store; dev sign-in; network not needed.
 * Timings are measured here with performance.now(); the Gnani latency is the one RECORDED in the run.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toReviewState } from "@/domain/extraction";
import { ReplaySpeechToText, sha256, storedCodemixTranscripts } from "@/eval/replay-speech";
import { expectedOutput, loadCases, SYNTHETIC_DIR } from "@/eval/synthetic";
import { contextOf } from "@/eval/voice-score";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { SyntheticExtractor } from "@/server/extractors/synthetic";
import { BatchService } from "@/server/service";
import { RuleBasedInterpreter } from "@/server/voice/offline";

process.env.AUTH_MODE = "dev";
const headers = { "x-dev-user-id": "codemix-local", "x-dev-org-id": "codemix-local-org" };
const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main(): Promise<number> {
  const stored = storedCodemixTranscripts(process.cwd(), "en-IN");
  if (!stored || Object.keys(stored.byId).length === 0) {
    console.error("No recordings and/or no real code-mix run on this machine (eval/private/voice-codemix, eval/results/voice/codemix/real).");
    return 2;
  }
  const replay = new ReplaySpeechToText(Object.fromEntries(Object.values(stored.byId).map((v) => [sha256(v.audio), v])));
  const dir = mkdtempSync(path.join(tmpdir(), "codemix-local-"));
  const g = globalThis as unknown as { batchService?: BatchService };
  g.batchService = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new SyntheticExtractor(),
    speech: replay,
    interpreter: new RuleBasedInterpreter(),
  });
  const upload = (await import("@/app/api/batches/route")).POST;
  const voice = (await import("@/app/api/voice/transcriptions/route")).POST;
  const commands = (await import("@/app/api/batches/[id]/commands/route")).POST;
  const resolve = (await import("@/app/api/batches/[id]/clarifications/[clarificationId]/resolve/route")).POST;
  const view = (await import("@/app/api/batches/[id]/route")).GET;
  const service = g.batchService.forActor({ userId: headers["x-dev-user-id"], orgId: headers["x-dev-org-id"] });
  const json = async (res: Response) => ((await res.json()) as { ok: boolean; data?: any; error?: { code: string; message: string } });
  const jsonReq = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const slipBytes = new Uint8Array(readFileSync(path.join(SYNTHETIC_DIR, "images", "s02-three-stores.png")));
  const slipCase = loadCases().find((c) => c.id === "s02-three-stores")!;
  let n = 0;
  const context = contextOf(toReviewState(expectedOutput(slipCase), () => `x-${n++}`));

  console.log(`Replaying the en-IN transcripts of ${stored.run} (recorded Gnani latency shown; NO new Gnani request).`);
  console.log("case | audio route ms | interpreter ms (median of 50) | command route ms | choose ms | local total ms | recorded Gnani ms | outcome | stored Colgate qty | orders");
  try {
    for (const id of Object.keys(stored.byId).sort()) {
      const s = stored.byId[id];
      // Fresh copy of s02 in review for each case (the previous copy is cancelled: one active copy per organisation).
      for (const b of await service.list()) if (b.status !== "cancelled") await service.cancel(b.id);
      const form = new FormData();
      form.append("file", new Blob([slipBytes], { type: "image/png" }), "s02-three-stores.png");
      const up = await json(await upload(new Request("http://localhost/api/batches", { method: "POST", headers, body: form })));
      const batchId = up.data.batchId as string;
      await service.runExtraction(batchId);
      const p = { params: Promise.resolve({ id: batchId }) };

      const audioForm = new FormData();
      audioForm.append("audio", new Blob([s.audio as BlobPart], { type: "audio/wav" }), `${id}.wav`);
      audioForm.append("batchId", batchId);
      audioForm.append("requestId", `codemix-local-${id}-${Date.now()}`);
      let t0 = performance.now();
      const t = await json(await voice(new Request("http://localhost/api/voice/transcriptions", { method: "POST", headers, body: audioForm })));
      const audioMs = ms(t0);
      if (!t.ok) throw new Error(`${id}: transcription route refused: ${t.error?.code}`);

      const interpretMs = median(
        await Promise.all(
          Array.from({ length: 50 }, async () => {
            const t1 = performance.now();
            await new RuleBasedInterpreter().interpret(t.data.transcription.transcript, context);
            return performance.now() - t1;
          }),
        ),
      );

      t0 = performance.now();
      const c = await json(await commands(jsonReq({ transcriptionId: t.data.transcription.id, requestId: `codemix-local-cmd-${id}-${Date.now()}` }), p));
      const commandMs = ms(t0);
      let outcome = c.ok ? c.data.status : `error ${c.error?.code}`;
      let chooseMs: number | null = null;
      if (c.ok && c.data.status === "clarification_required" && c.data.clarificationId && c.data.candidates.length === 1) {
        t0 = performance.now();
        const r = await json(await resolve(jsonReq({ candidateId: c.data.candidates[0].id }), { params: Promise.resolve({ id: batchId, clarificationId: c.data.clarificationId }) }));
        chooseMs = ms(t0);
        outcome = `suggested "${c.data.candidates[0].label}" → chosen → ${r.ok ? r.data.status : r.error?.code}${r.ok && r.data.proposal?.valueCheck ? ` ${r.data.proposal.valueCheck.before}→${r.data.proposal.valueCheck.value}${r.data.proposal.valueCheck.mustRetype ? " (type the number)" : ""}` : ""}`;
      } else if (c.ok && c.data.status === "proposal_created") {
        const v = c.data.proposal.valueCheck;
        outcome = `proposal_created${v ? ` ${v.before}→${v.value}` : ` "${c.data.proposal.preview.summary}"`}`;
      } else if (c.ok && c.data.status === "unsupported") outcome = `unsupported: ${c.data.reason}`;
      else if (c.ok && c.data.status === "clarification_required") outcome = `asks: ${c.data.message}`;

      // Read the stored document back (nothing may have changed: nothing was confirmed).
      const after = await json(await view(new Request("http://localhost/api", { headers }), p));
      const colgate = after.data.batch.review.rows.find((r: { productName: { value: string } }) => r.productName.value === "Colgate 100g");
      const local = Math.round((audioMs + commandMs + (chooseMs ?? 0)) * 10) / 10;
      console.log(`${id} | ${audioMs} | ${Math.round(interpretMs * 1000) / 1000} | ${commandMs} | ${chooseMs ?? "—"} | ${local} | ${s.recordedLatencyMs ?? "—"} | ${outcome} | ${colgate.quantity.value} | ${after.data.orders.length}`);
      console.log(`     heard (recorded en-IN transcript): "${s.transcript}"`);
    }
  } finally {
    delete g.batchService;
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Replay provider calls: ${replay.calls}; Gnani requests: 0.`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("voice-codemix-local failed:", (e as Error).message);
    process.exit(1);
  },
);
