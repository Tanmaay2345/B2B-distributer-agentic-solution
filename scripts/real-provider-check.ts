/**
 * D-142: REAL-provider verification of the job harness, on synthetic slips only, without any deployed environment.
 * Real Gemini and real Cloud Vision, through the real job harness (claims, steps, fallback, validation, placement,
 * save), into a throw-away local store; every saved reading is scored against its answer key.
 *
 *   node --env-file=.env.providers.local --conditions=react-server --import tsx scripts/real-provider-check.ts \
 *     --allow-paid --max-cost-usd <the ceiling it prints, or more>
 *
 * .env.providers.local (git-ignored, you create it; never shown here): GEMINI_API_KEY (the separate Preview / test
 * key, NOT Production's), GOOGLE_CLOUD_VISION_API_KEY, optional GEMINI_MODEL. The script refuses Production's key
 * (the one in .env.local, compared by hash only), refuses without --allow-paid, and refuses unless --max-cost-usd is
 * at least the list-price ceiling it prints first. Cases R3–R6 make Gemini fail on purpose by file name (D-138):
 * Gemini is not called for them; Cloud Vision is. Results: eval/results/real/<time>-providers.{json,md} (git-ignored).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countingExtractor, renderHarnessBenchmark, runHarnessBenchmark, type HarnessDoc } from "@/eval/harness-benchmark";
import { fieldLevelReport } from "@/eval/report";
import { bytesFor, expectedFor, REAL_CASES, REAL_RESULTS_DIR, realRunCeiling, sameKeyAsEnvFile } from "@/eval/real-provider-plan";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { GeminiExtractor } from "@/server/extractors/gemini";
import { CloudVisionOcr } from "@/server/ocr/cloud-vision";
import { ocrDocumentReader } from "@/server/ocr/ocr-reader";
import { BatchService } from "@/server/service";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const ms = (a?: string | null, b?: string | null) => (a && b ? Date.parse(b) - Date.parse(a) : null);

async function main(): Promise<number> {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const visionKey = process.env.GOOGLE_CLOUD_VISION_API_KEY?.trim();
  if (!geminiKey || !visionKey) {
    console.error("Refused: GEMINI_API_KEY and GOOGLE_CLOUD_VISION_API_KEY must both be set (in .env.providers.local).");
    return 2;
  }
  // Production's Gemini key is never used for tests: compared by hash with the one in .env.local, never printed.
  if (existsSync(".env.local")) {
    if (sameKeyAsEnvFile(readFileSync(".env.local", "utf8"), geminiKey)) {
      console.error("Refused: this GEMINI_API_KEY is the one in .env.local (Production's). Use the separate test key.");
      return 4;
    }
  }
  const model = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash";
  const ceiling = realRunCeiling(model);
  if (!ceiling) {
    console.error(`Refused: no listed price for "${model}" or Cloud Vision, so the ceiling cannot be stated.`);
    return 4;
  }
  console.log(`Cost ceiling (list price; $0 on free tiers): Gemini at most $${ceiling.gemini.toFixed(4)}, Cloud Vision at most $${ceiling.vision.toFixed(4)}, total at most $${ceiling.total.toFixed(4)}.`);
  if (!process.argv.includes("--allow-paid")) {
    console.error("Refused: real providers are paid. Re-run with --allow-paid and --max-cost-usd once the ceiling is approved.");
    return 2;
  }
  const allowed = Number(arg("max-cost-usd"));
  if (!Number.isFinite(allowed) || allowed < ceiling.total) {
    console.error(`Refused: pass --max-cost-usd ${ceiling.total} or more (the approved maximum).`);
    return 2;
  }

  const dir = mkdtempSync(path.join(tmpdir(), "real-providers-"));
  let visionRequests = 0;
  const visionFetch = ((input: RequestInfo | URL, init?: RequestInit) => (visionRequests++, globalThis.fetch(input, init))) as typeof fetch;
  try {
    const gemini = countingExtractor(new GeminiExtractor({ apiKey: geminiKey, model }));
    const service = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: gemini,
      fallbackDocumentReader: ocrDocumentReader(new CloudVisionOcr({ apiKey: visionKey, fetch: visionFetch })),
      documentJobs: true,
      readerTestFaults: true, // local only: R3–R6 make Gemini fail on purpose (D-138)
    });
    const s = service.forActor({ userId: "real-check", orgId: "org-real-check" });

    // R1–R5: read together, the way several uploads at once would be.
    const readCases = REAL_CASES.filter((c) => c.via !== "refused");
    const docs: HarnessDoc[] = [];
    for (const c of readCases) docs.push({ id: c.id, bytes: await bytesFor(c), originalName: c.name, expected: expectedFor(c), orgId: "org-real-check" });
    const t0 = Date.now();
    const bench = await runHarnessBenchmark({ service, docs, reads: gemini.readsOf, paid: true, expectedReads: (d) => (REAL_CASES.find((c) => c.id === d.id)!.via === "gemini" ? 1 : 0), maxTicks: 50, pricedModel: model });
    const wallSeconds = (Date.now() - t0) / 1000;

    // Per document: who read it, accuracy, steps and their times, attempts, cost — from what the harness stored.
    const perDoc = [];
    for (const r of bench.results) {
      const c = REAL_CASES.find((x) => x.id === r.id)!;
      const batch = (await s.list()).find((b) => b.document.originalName === c.name)!;
      const view = await s.view(batch.id);
      const [job] = await s.jobs(batch.id);
      const event = ((await s.audit(batch.id)) as { action: string; after?: { reading?: { provider: string; fallbackFrom?: unknown; attempts: { provider?: string; outcome: string; seconds: number; units?: number | null }[]; cost: { usd: number } | null; durationSeconds: number | null } } }[]).find((e) => e.action === "document_understood");
      const record = await s.extraction(batch.id);
      perDoc.push({
        id: c.id,
        purpose: c.purpose,
        expectedReader: c.via,
        status: view.batch.status,
        readBy: view.batch.extraction?.provider ?? null,
        fallbackFrom: view.batch.extraction?.fallbackFrom ?? null,
        error: view.batch.extraction?.error ?? null,
        accuracy: record ? fieldLevelReport(record.output, expectedFor(c)) : null,
        savedUnderWrongRetailer: r.savedUnderWrongRetailer,
        saves: r.saves,
        jobSeconds: job ? (ms(job.createdAt, job.updatedAt) ?? 0) / 1000 : null,
        steps: job?.steps.map((st) => ({ step: st.step + (st.stepKey ? `:${st.stepKey}` : ""), status: st.status, attempts: st.attempt, seconds: (ms(st.startedAt, st.finishedAt) ?? 0) / 1000 })) ?? [],
        attempts: event?.after?.reading?.attempts.map((a) => ({ provider: a.provider, outcome: a.outcome, seconds: a.seconds, units: a.units ?? null })) ?? [],
        costUsd: event?.after?.reading?.cost?.usd ?? null,
        blockingIssues: view.issues.filter((i) => i.severity === "blocking").map((i) => i.code),
        draftOrders: view.orders.length,
      });
    }

    // R6: a PDF over Cloud Vision's page limit — refused whole, nothing sent to Cloud Vision.
    const r6 = REAL_CASES.find((c) => c.id === "R6")!;
    const visionBefore = visionRequests;
    const b6 = await s.upload({ bytes: await bytesFor(r6), originalName: r6.name });
    await (await s.startReading(b6.id, { allowPaid: true })).finish();
    const v6 = await s.view(b6.id);
    const r6Result = { id: "R6", status: v6.batch.status, error: v6.batch.extraction?.error ?? null, visionRequests: visionRequests - visionBefore };
    // R7: the same file again — refused at upload, nothing read.
    const r7 = REAL_CASES.find((c) => c.id === "R7")!;
    const r7Result = await s.upload({ bytes: await bytesFor(r7), originalName: r7.name }).then(() => ({ id: "R7", refused: false, code: null as string | null }), (e) => ({ id: "R7", refused: true, code: (e as { code?: string }).code ?? "error" }));

    const report = { kind: "real", at: new Date().toISOString(), syntheticOnly: true, model, ceiling, wallSeconds, visionRequests, geminiReadsPerDoc: Object.fromEntries(docs.map((d) => [d.id, gemini.readsOf(d.bytes)])), harness: bench, perDoc, r6: r6Result, r7: r7Result };
    mkdirSync(REAL_RESULTS_DIR, { recursive: true });
    const stem = path.join(REAL_RESULTS_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-providers`);
    writeFileSync(`${stem}.json`, JSON.stringify(report, null, 2));
    const md = [
      `# Real-provider verification (D-142) — ${report.at}`,
      "",
      `REAL Gemini (${model}) and REAL Cloud Vision, synthetic slips only, local job harness and store (not a deployed environment).`,
      "",
      renderHarnessBenchmark(bench, "real"),
      "",
      "| Case | Purpose | Expected reader | Status | Read by | Lines matched | Wrong retailer | Job s | Cost $ |",
      "|---|---|---|---|---|---|---|---|---|",
      ...perDoc.map((d) => `| ${d.id} | ${d.purpose} | ${d.expectedReader} | ${d.status} | ${d.readBy ?? "—"} | ${d.accuracy ? `${d.accuracy.lines.matched}/${d.accuracy.lines.expected}` : "—"} | ${d.savedUnderWrongRetailer} | ${d.jobSeconds?.toFixed(1) ?? "—"} | ${d.costUsd ?? "—"} |`),
      `| R6 | 6-page PDF refused by Cloud Vision | refused | ${r6Result.status} | — | — | — | — | Vision requests: ${r6Result.visionRequests} |`,
      `| R7 | Duplicate upload | refused | ${r7Result.refused ? `refused (${r7Result.code})` : "ACCEPTED"} | — | — | — | — | — |`,
      "",
      `Wall time for R1–R5 together: ${wallSeconds.toFixed(1)} s. Cloud Vision requests in all: ${visionRequests}.`,
    ].join("\n");
    writeFileSync(`${stem}.md`, md + "\n");
    console.log(md);
    console.log(`\nWritten: ${path.relative(process.cwd(), stem)}.{json,md}`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("real provider check failed:", (e as Error).message.split("\n")[0].slice(0, 200));
    process.exit(1);
  },
);
