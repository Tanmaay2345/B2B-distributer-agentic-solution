/**
 * Scores an extraction provider against the synthetic slip set (DESIGN.md §J.0).
 *
 *   npm run eval                                   # provider "synthetic" (offline harness check)
 *   npm run eval -- --provider fixture
 *   npm run eval -- --provider gemini --allow-paid --case s02-three-stores   # ONE real request to Google
 *   npm run eval -- --provider gemini --allow-paid                           # all 5 slips (5 requests)
 *
 * External providers are refused without --allow-paid. Only synthetic, fictional
 * slips (eval/synthetic) are ever sent — never real retailer documents.
 * Results: eval/results/offline/ (no AI involved) vs eval/results/real/ (a real model read the image).
 * The API key is read by the adapter from the environment and is never printed or written.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createExtractor } from "@/server/container";
import { scoreExtraction, type CaseScore } from "@/eval/score";
import { expectedOutput, imagePath, loadCases, SYNTHETIC_DIR } from "@/eval/synthetic";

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
  const onlyCase = arg("case");
  const cases = loadCases().filter((c) => !onlyCase || c.id === onlyCase);
  if (cases.length === 0) {
    console.error(`No synthetic case named "${onlyCase}".`);
    process.exit(2);
  }
  const extractor = createExtractor(provider);
  const kind = extractor.demo || provider === "disabled" ? "offline" : "real";
  const results: { id: string; score?: CaseScore; error?: string; usage?: Usage | null }[] = [];

  for (const c of cases) {
    try {
      const bytes = new Uint8Array(readFileSync(imagePath(c)));
      const actual = await extractor.extract({ bytes, mimeType: "image/png" });
      results.push({ id: c.id, score: scoreExtraction(actual, expectedOutput(c)), usage: usageOf(extractor) });
    } catch (e) {
      results.push({ id: c.id, error: (e as Error).message, usage: usageOf(extractor) });
    }
  }

  const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);
  const sum = (f: (s: CaseScore) => number) => results.reduce((n, r) => n + (r.score ? f(r.score) : 0), 0);
  console.log(`Provider: ${provider}${extractor.model ? ` (${extractor.model})` : ""} · results kind: ${kind.toUpperCase()}`);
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

  const outDir = path.join(SYNTHETIC_DIR, "..", "results", kind);
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${provider}.json`);
  writeFileSync(file, JSON.stringify({ kind, provider, model: extractor.model, demo: extractor.demo, at: new Date().toISOString(), syntheticOnly: true, results }, null, 2));
  console.log(`\nDetails: ${path.relative(process.cwd(), file)}`);
}

function usageOf(extractor: object): Usage | null {
  return "lastUsage" in extractor ? ((extractor as { lastUsage: Usage | null }).lastUsage ?? null) : null;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
