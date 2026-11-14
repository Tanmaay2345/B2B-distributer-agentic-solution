/**
 * Scores an extraction provider against a document set with verified answer keys (DESIGN.md §J.0, §J.0.7).
 *
 *   npm run eval                                   # provider "synthetic" (offline harness check)
 *   npm run eval -- --provider fixture
 *   npm run eval -- --provider gemini --allow-paid --case s02-three-stores   # ONE real request to Google
 *   npm run eval -- --provider gemini --allow-paid                           # all 5 slips (5 requests)
 *   npm run eval -- --provider gemini --allow-paid --case s02-three-stores --timeout 300   # test-only answer limit (s)
 *   npm run eval -- --provider gemini --allow-paid --case s02-three-stores --stream        # same request, streamed, with stage timings
 *   # D-136: long generated slips (output-ceiling measurement): npm run eval:long-set, render them, then
 *   npm run eval -- --set eval/synthetic-long --provider gemini --allow-paid --max-cost-usd 0.60
 *   # Controlled real-document test (sanitized slips + hand-written answer key in eval/private, §I.2):
 *   npm run eval -- --set eval/private --provider gemini --allow-paid --confirm-real-documents --max-cost-usd <ceiling>
 *
 * External providers are refused without --allow-paid and (D-136) without --max-cost-usd at or above the run's cost
 * ceiling, which is printed before anything is sent. Any set other than eval/synthetic and eval/synthetic-long
 * additionally needs --confirm-real-documents before a document is sent to an external provider.
 * Output: a JSON file and a Markdown field-level report in eval/results/offline/ (no AI read the
 * documents) or eval/results/real/ (a real model read them), or in --out <dir>.
 * The API key is read by the adapter from the environment and is never printed or written.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import { createExtractor } from "@/server/container";
import { GEMINI_MAX_ATTEMPTS, GEMINI_MAX_OUTPUT_TOKENS, GeminiExtractor, type GeminiAttempt } from "@/server/extractors/gemini";
import { PAID_INPUT_TOKENS_ESTIMATE, paidRunCeiling, SYNTHETIC_LONG_DIR } from "@/eval/long-cases";
import { geminiFetch } from "@/server/extractors/gemini-fetch";
import { sniffMimeType } from "@/server/service";
import { formatStreamTiming, streamingTimingClient, type StreamingSdk, type StreamTiming } from "@/eval/gemini-stream";
import { formatAttempts, traceFetch, type HttpAttempt } from "@/eval/http-trace";
import { computeBenchmark, renderBenchmark } from "@/eval/benchmark";
import { fieldLevelReport, renderReport, type FieldReport } from "@/eval/report";
import { scoreExtraction, type CaseScore } from "@/eval/score";
import { documentPath, expectedOutput, loadCases, SYNTHETIC_DIR } from "@/eval/synthetic";

const EXTERNAL_PROVIDERS = new Set(["claude", "gemini"]);

/** Paid-tier list prices per 1M tokens, from ai.google.dev/gemini-api/docs/pricing (read 2026-10-19). Free tier: $0. */
const PAID_PRICES: Record<string, { input: number; output: number; validUntil: string }> = {
  "gemini-3.8-flash": { input: 0.75, output: 3.75, validUntil: "2026-12-31" },
};

type Usage = { inputTokens: number | null; outputTokens: number | null; thoughtTokens: number | null; totalTokens: number | null };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const provider = arg("provider") ?? "synthetic";
  const external = EXTERNAL_PROVIDERS.has(provider);
  if (external && !process.argv.includes("--allow-paid")) {
    console.error(`Refusing to run "${provider}": it is a paid external API. Re-run with --allow-paid only after the paid test is approved (DESIGN.md D-019, §E.11).`);
    process.exit(2);
  }
  const setDir = path.resolve(arg("set") ?? SYNTHETIC_DIR);
  const longSet = setDir === path.resolve(SYNTHETIC_LONG_DIR);
  const synthetic = setDir === path.resolve(SYNTHETIC_DIR) || longSet;
  if (external && !synthetic && !process.argv.includes("--confirm-real-documents")) {
    console.error(`Refusing to send documents from ${setDir} to "${provider}". Real documents need --confirm-real-documents (after consent and sanitising, DESIGN.md §I.2, OPEN-Q27).`);
    process.exit(2);
  }
  const onlyCase = arg("case");
  const cases = loadCases(setDir).filter((c) => !onlyCase || c.id === onlyCase);
  if (cases.length === 0) {
    console.error(`No case${onlyCase ? ` named "${onlyCase}"` : ""} in ${path.join(setDir, "cases.json")}.`);
    process.exit(2);
  }
  // --timeout <s>: a longer (or shorter) Gemini answer limit for this measurement only; the app keeps its default.
  const timeoutArg = arg("timeout");
  const timeoutS = timeoutArg === undefined ? undefined : Number(timeoutArg);
  if (timeoutS !== undefined && (provider !== "gemini" || !Number.isInteger(timeoutS) || timeoutS < 10 || timeoutS > 600)) {
    console.error("--timeout takes a whole number of seconds from 10 to 600, and only with --provider gemini.");
    process.exit(2);
  }
  // --stream: the adapter's unchanged request plus `stream: true`, to time when each stage began (evaluation only).
  const stream = process.argv.includes("--stream");
  if (stream && provider !== "gemini") {
    console.error("--stream works only with --provider gemini.");
    process.exit(2);
  }
  if (stream && !process.env.GEMINI_API_KEY?.trim()) {
    console.error("--stream needs GEMINI_API_KEY to be set on this machine.");
    process.exit(2);
  }
  const probe = stream ? streamingTimingClient(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY!.trim(), httpOptions: { fetch: geminiFetch } }) as unknown as StreamingSdk) : null;
  const extractor =
    timeoutS !== undefined || probe
      ? new GeminiExtractor({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL, timeoutMs: timeoutS === undefined ? undefined : timeoutS * 1000, client: probe?.client })
      : createExtractor(provider);
  const kind = extractor.demo || provider === "disabled" ? "offline" : "real";
  // D-136: the most this run can cost, stated before anything is sent. A model without a listed price is refused.
  if (external) {
    const ceiling = paidRunCeiling({ model: extractor.model, documents: cases.length, requestsPerReading: GEMINI_MAX_ATTEMPTS, inputTokens: PAID_INPUT_TOKENS_ESTIMATE, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS });
    if (!ceiling) {
      console.error(`Refusing to run: model "${extractor.model}" has no listed price, so the cost ceiling cannot be stated.`);
      process.exit(2);
    }
    const usd = (n: number) => "$" + n.toFixed(4);
    console.log(`Cost ceiling: ${cases.length} reading(s), up to ${GEMINI_MAX_ATTEMPTS} requests each, ${usd(ceiling.perRequestUsd)} per request (${PAID_INPUT_TOKENS_ESTIMATE} input + ${GEMINI_MAX_OUTPUT_TOKENS} output tokens): at most ${usd(ceiling.ceilingUsd)}, expected about ${usd(ceiling.expectedUsd)}. List price; nothing on the free tier.`);
    const allowed = Number(arg("max-cost-usd"));
    if (!Number.isFinite(allowed) || allowed < ceiling.ceilingUsd) {
      console.error(`Refusing to run: pass --max-cost-usd with the approved maximum, at least ${ceiling.ceilingUsd}.`);
      process.exit(2);
    }
  }
  const results: { id: string; score?: CaseScore; report?: FieldReport; error?: string; usage?: Usage | null; seconds?: number; http?: HttpAttempt[]; attempts?: GeminiAttempt[]; stream?: StreamTiming[] }[] = [];
  // Gemini runs: time every HTTP attempt the SDK makes (incl. silent retries). Host + path, status and timings only.
  const trace = provider === "gemini" ? traceFetch(globalThis.fetch) : null;
  if (trace) globalThis.fetch = trace.fetch;

  for (const c of cases) {
    try {
      const file = documentPath(c, setDir);
      if (!file) throw new Error(`No document file images/${c.id}.(png|jpg|jpeg|webp|pdf)`);
      const bytes = new Uint8Array(readFileSync(file));
      const mimeType = sniffMimeType(bytes); // the real file type, never assumed from the extension
      if (!mimeType) throw new Error("Unsupported file type (JPEG, PNG, WEBP or PDF only)");
      const started = Date.now();
      const firstAttempt = trace?.attempts.length ?? 0;
      const firstStream = probe?.timings.length ?? 0;
      const httpOf = () => (trace ? trace.attempts.slice(firstAttempt) : undefined);
      const streamOf = () => probe?.timings.slice(firstStream);
      try {
        const actual = await extractor.extract({ bytes, mimeType });
        const expected = expectedOutput(c);
        results.push({ id: c.id, score: scoreExtraction(actual, expected), report: fieldLevelReport(actual, expected), usage: usageOf(extractor), seconds: (Date.now() - started) / 1000, http: httpOf(), attempts: attemptsOf(extractor), stream: streamOf() });
      } catch (e) {
        results.push({ id: c.id, error: (e as Error).message, usage: usageOf(extractor), seconds: (Date.now() - started) / 1000, http: httpOf(), attempts: attemptsOf(extractor), stream: streamOf() });
      }
    } catch (e) {
      results.push({ id: c.id, error: (e as Error).message, usage: usageOf(extractor) });
    }
  }

  const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);
  const sum = (f: (s: CaseScore) => number) => results.reduce((n, r) => n + (r.score ? f(r.score) : 0), 0);
  console.log(`Provider: ${provider}${extractor.model ? ` (${extractor.model})` : ""}${probe ? " · streamed" : ""} · results kind: ${kind.toUpperCase()}`);
  if (kind === "offline") console.log("Offline run: no AI read the images — this validates the harness, NOT model accuracy.");
  console.log("\ncase                         retailers  rows found  grouped ok  wrong store  qty    unit   rate   scheme  issues");
  for (const r of results) {
    if (!r.score) {
      console.log(`${r.id.padEnd(28)} ERROR: ${r.error}`);
      continue;
    }
    const s = r.score;
    const f = (k: string) => pct(s.fields[k].correct, s.fields[k].total).padEnd(6);
    console.log(
      `${r.id.padEnd(28)} ${`${s.retailers.matched}/${s.retailers.expected}`.padEnd(10)} ${`${s.rows.matched}/${s.rows.expected}`.padEnd(11)} ${`${s.rows.correctlyGrouped}/${s.rows.expected}`.padEnd(11)} ${String(s.rows.wrongStore).padEnd(12)} ${f("quantity")} ${f("unit")} ${f("rate")} ${f("discountOrScheme")}  ${s.mismatches.length}`,
    );
  }
  const totalRows = sum((s) => s.rows.expected);
  console.log(
    `\nTOTAL  retailers ${pct(sum((s) => s.retailers.matched), sum((s) => s.retailers.expected))} · rows found ${pct(sum((s) => s.rows.matched), totalRows)} · correctly grouped ${pct(sum((s) => s.rows.correctlyGrouped), totalRows)} · wrong-store rows ${sum((s) => s.rows.wrongStore)} · errors ${results.filter((r) => r.error).length}`,
  );

  for (const r of results) {
    if (r.seconds !== undefined) console.log(`Response time ${r.id}: ${r.seconds.toFixed(1)} s`);
    if (r.http) for (const line of formatAttempts(r.http)) console.log(`  ${line}`);
    if (r.attempts) for (const line of formatGeminiAttempts(r.attempts)) console.log(`  ${line}`);
    for (const [i, t] of (r.stream ?? []).entries()) for (const line of formatStreamTiming(t)) console.log(`  ${i ? `[attempt ${i + 1}] ` : ""}${line}`);
  }
  const usages = results.map((r) => r.usage).filter((u): u is Usage => Boolean(u));
  if (usages.length > 0) {
    const t = (k: keyof Usage) => usages.reduce((n, u) => n + (u[k] ?? 0), 0);
    const price = extractor.model ? PAID_PRICES[extractor.model] : undefined;
    const cost = price ? (t("inputTokens") * price.input + (t("outputTokens") + t("thoughtTokens")) * price.output) / 1e6 : null;
    console.log(
      `Tokens: input ${t("inputTokens")} · output ${t("outputTokens")} · thinking ${t("thoughtTokens")}` +
        (cost !== null ? ` · cost if on PAID tier ≈ $${cost.toFixed(4)} (list price valid to ${price!.validUntil}; $0 on free tier)` : " · price unknown for this model"),
    );
  }

  // D-119: the headline reliability metrics of this run (accuracy, association, first-attempt success, recovery,
  // failure rate, latency, estimated cost).
  const benchmark = computeBenchmark(results, extractor.model);
  console.log(`\n${renderBenchmark(benchmark, kind)}`);

  const outDir = arg("out") ? path.resolve(arg("out")!) : path.join(SYNTHETIC_DIR, "..", "results", kind);
  mkdirSync(outDir, { recursive: true });
  const stem = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${provider}${synthetic ? "" : "-private"}`);
  writeFileSync(`${stem}.json`, JSON.stringify({ kind, provider, model: extractor.model, demo: extractor.demo, at: new Date().toISOString(), documentSet: longSet ? "synthetic-long" : synthetic ? "synthetic" : "private", syntheticOnly: synthetic, benchmark, results }, null, 2));
  writeFileSync(
    `${stem}.md`,
    renderReport({
      title: `Extraction test report — ${synthetic ? "synthetic slips" : "private document set"}`,
      provider,
      model: extractor.model,
      real: kind === "real",
      documentSet: synthetic ? "synthetic (fictional slips)" : `private (${path.basename(setDir)}; sanitized real documents, verified by hand)`,
      cases: results.map((r) => ({ id: r.id, report: r.report, error: r.error })),
    }) + `\n${renderBenchmark(benchmark, kind)}`,
  );
  console.log(`\nDetails: ${path.relative(process.cwd(), stem)}.json · report: ${path.relative(process.cwd(), stem)}.md`);
}

function attemptsOf(extractor: object): GeminiAttempt[] | undefined {
  return "lastAttempts" in extractor ? [...(extractor as { lastAttempts: GeminiAttempt[] }).lastAttempts] : undefined;
}

/** Adapter-level attempts: outcome, safe provider error details, waits and why retrying stopped. */
function formatGeminiAttempts(attempts: GeminiAttempt[]): string[] {
  return [
    `Adapter attempts: ${attempts.length}`,
    ...attempts.map((a) => {
      const e = a.error;
      const err = e
        ? ` · ${e.httpStatus ?? e.errorName}${e.status ? ` ${e.status}` : ""}${e.causeCodes.length ? ` (${e.causeCodes.join(", ")})` : ""}` +
          (e.retryAfterSeconds !== null ? ` · retry-after ${e.retryAfterSeconds} s` : "") +
          (e.retryDelaySeconds !== null ? ` · RetryInfo ${e.retryDelaySeconds} s` : "") +
          (e.quota.length ? ` · quota ${e.quota.map((q) => `${q.id ?? q.metric ?? "?"}${q.value !== null ? `=${q.value}` : ""}${Object.keys(q.dimensions).length ? ` (${Object.entries(q.dimensions).map(([k, v]) => `${k}=${v}`).join(", ")})` : ""}`).join("; ")}` : "") +
          (e.message ? `\n      provider message: ${e.message}` : "")
        : "";
      return `  #${a.n} ${a.outcome} · started +${a.startedSeconds.toFixed(1)} s · took ${a.seconds.toFixed(1)} s${err}` + (a.waitSeconds !== null ? ` · waited ${a.waitSeconds.toFixed(1)} s before retrying` : "") + (a.stopReason ? ` · stopped: ${a.stopReason}` : "");
    }),
  ];
}

function usageOf(extractor: object): Usage | null {
  return "lastUsage" in extractor ? ((extractor as { lastUsage: Usage | null }).lastUsage ?? null) : null;
}

main().then(() => process.exit(0)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
