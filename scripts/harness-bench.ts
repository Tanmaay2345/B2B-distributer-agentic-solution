/**
 * D-136 (orchestration harness, M8): the OFFLINE harness benchmark. Every synthetic slip and the generated long slips go
 * through upload → reading job → scheduler → saved review state, with a keyed fake reader (each document's answer key)
 * and injected provider faults, on a throw-away local store and a simulated clock. No provider is called, nothing is
 * sent anywhere, and no database other than a temporary JSON file is touched.
 *
 *   npm run bench:harness
 *
 * Output: eval/results/offline/<time>-harness.{json,md}. These numbers measure the harness (duplicates, recovery, stuck
 * jobs, retailer separation, queueing), not any provider's accuracy or cost.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countingExtractor, keyedExtractor, renderHarnessBenchmark, runHarnessBenchmark, type Fault, type HarnessDoc } from "@/eval/harness-benchmark";
import { longCases } from "@/eval/long-cases";
import { expectedOutput, loadCases, SYNTHETIC_DIR, type SyntheticCase } from "@/eval/synthetic";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "@/server/ports";
import { BatchService } from "@/server/service";

const IHDR = [0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0];
const bytesOf = (id: string) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...IHDR, ...new TextEncoder().encode(id)]);
const doc = (c: SyntheticCase, orgId: string): HarnessDoc => ({ id: `${c.id}@${orgId}`, bytes: bytesOf(`${c.id}@${orgId}`), originalName: `${c.id}.png`, expected: expectedOutput(c), orgId });
const make = (category: Fault) => new ExtractionError(`injected ${category}`, category);

async function scenario(name: string, docs: HarnessDoc[], faults: Record<string, Fault[]>, fallback: boolean) {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-bench-"));
  let clock = new Date("2026-11-14T09:00:00.000Z");
  try {
    const reader = countingExtractor(keyedExtractor(docs, faults, make) as Extractor);
    const fallbackDocumentReader = fallback ? { ...readerFromExtractor({ ...keyedExtractor(docs, {}, make), provider: "bench-ocr" }), kind: "ocr" as const } : undefined;
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: reader, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: true, sectionChecks: "all", fallbackDocumentReader });
    const b = await runHarnessBenchmark({ service, docs, reads: reader.readsOf, expectedReads: (d) => 1 + (faults[d.id]?.length ?? 0), afterTick: () => void (clock = new Date(clock.getTime() + 61_000)) });
    return { name, fallback, faults: Object.keys(faults).length, benchmark: b };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const all = [...loadCases(), ...longCases()];
  const twoOrgs = all.flatMap((c) => [doc(c, "org-bench-a"), doc(c, "org-bench-b")]);
  // One injected fault on every third document: a 503, a 429 and a timeout in turn, and one malformed answer.
  const kinds: Fault[] = ["provider_unavailable", "rate_limited", "provider_timeout"];
  const faults: Record<string, Fault[]> = {};
  twoOrgs.forEach((d, i) => {
    if (i % 3 === 0) faults[d.id] = [kinds[(i / 3) % kinds.length]];
  });
  faults[twoOrgs[1].id] = ["malformed_output"];
  const runs = [
    await scenario("clean, two distributors at once", twoOrgs, {}, false),
    await scenario("faults, fallback reader configured (delayed retry on)", twoOrgs, faults, true),
    await scenario("faults, no fallback reader (Cloud Vision off: no delayed retry)", twoOrgs, faults, false),
  ];
  const md = ["# Offline harness benchmark (D-136)", "", "Keyed fake reader, simulated clock, temporary local store. Measures the harness, not a provider.", ""];
  for (const r of runs) md.push(`### ${r.name} — ${r.benchmark.documents} documents, ${r.faults} with an injected fault`, "", renderHarnessBenchmark(r.benchmark, "offline"), "");
  console.log(md.join("\n"));
  const out = path.join(SYNTHETIC_DIR, "..", "results", "offline");
  mkdirSync(out, { recursive: true });
  const stem = path.join(out, `${new Date().toISOString().replace(/[:.]/g, "-")}-harness`);
  writeFileSync(`${stem}.json`, JSON.stringify({ kind: "offline", at: new Date().toISOString(), syntheticOnly: true, runs }, null, 2));
  writeFileSync(`${stem}.md`, md.join("\n"));
  console.log(`Written: ${path.relative(process.cwd(), stem)}.{json,md}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
