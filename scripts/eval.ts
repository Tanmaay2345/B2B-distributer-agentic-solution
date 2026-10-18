/**
 * Scores an extraction provider against the synthetic slip set (DESIGN.md §J.0).
 *
 *   npm run eval                       # provider "synthetic" (offline harness check)
 *   npm run eval -- --provider fixture
 *   npm run eval -- --provider claude --allow-paid   # PAID; sends the synthetic images to Anthropic
 *
 * Paid/external providers are refused without --allow-paid. Only synthetic,
 * fictional documents are ever used here — never real retailer documents.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createExtractor } from "@/server/container";
import { scoreExtraction, type CaseScore } from "@/eval/score";
import { expectedOutput, imagePath, loadCases, SYNTHETIC_DIR } from "@/eval/synthetic";

const EXTERNAL_PROVIDERS = new Set(["claude"]);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const provider = arg("provider") ?? "synthetic";
  if (EXTERNAL_PROVIDERS.has(provider) && !process.argv.includes("--allow-paid")) {
    console.error(`Refusing to run "${provider}": it is a paid external API. Re-run with --allow-paid once the provider is approved (DESIGN.md D-014).`);
    process.exit(2);
  }
  const extractor = createExtractor(provider);
  const results: { id: string; score?: CaseScore; error?: string }[] = [];

  for (const c of loadCases()) {
    try {
      const bytes = new Uint8Array(readFileSync(imagePath(c)));
      const actual = await extractor.extract({ bytes, mimeType: "image/png" });
      results.push({ id: c.id, score: scoreExtraction(actual, expectedOutput(c)) });
    } catch (e) {
      results.push({ id: c.id, error: (e as Error).message });
    }
  }

  const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);
  const sum = (f: (s: CaseScore) => number) => results.reduce((n, r) => n + (r.score ? f(r.score) : 0), 0);
  console.log(`Provider: ${provider}${extractor.demo ? " (returns answer keys / canned data — validates the harness, NOT model accuracy)" : ""}\n`);
  console.log("case                         retailers  rows found  grouped ok  wrong store  qty    unit   rate   scheme  issues");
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

  const outDir = path.join(SYNTHETIC_DIR, "..", "results");
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${provider}.json`);
  writeFileSync(file, JSON.stringify({ provider, model: extractor.model, at: new Date().toISOString(), results }, null, 2));
  console.log(`\nDetails: ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
