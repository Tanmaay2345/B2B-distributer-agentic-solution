/**
 * Controlled Gnani speech-to-text evaluation on synthetic voice commands (DESIGN.md §J.0.6).
 *
 *   npm run voice-eval -- --dry-run --compare-bias                    # offline: fake Gnani returns the reference text
 *   npm run voice-eval -- --dry-run --replay-known --compare-bias     # offline: replays real transcripts already received
 *   npm run voice-eval -- --dry-run --replay-file eval/results/voice/real/<run>.json --compare-bias   # offline: re-scores a past real run
 *   npm run voice-eval -- --allow-paid --max-calls 20 --compare-bias  # Stage B: 10 clips × (baseline, word boosting)
 *   npm run voice-eval -- --allow-paid --max-calls 1 --case v01 --boosted-only --format verbatim --bias-score 1.0   # one request, chosen settings
 *   npm run voice-eval -- --own --check                               # offline: check your own recordings (no request)
 *   npm run voice-eval -- --own --allow-paid --max-calls 20 --compare-bias   # Stage C: your recordings (needs approval)
 *
 * Every clip is scored in four separate layers (src/eval/voice-score.ts): transcription
 * (WER, exact number, product words, retailer words), parsing, entity resolution against
 * the synthetic slip, and end to end. Nothing touches the order database or applies changes.
 *
 * Real calls are refused without --allow-paid; --max-calls (default 1, maximum 20) is checked
 * before anything is sent; the run stops at the first credential/rate-limit/service error
 * (no retries). Only the synthetic clips in eval/voice/clips are ever sent. The API key is
 * read from GNANI_API_KEY and never printed or written. Results: eval/results/voice/ (git-ignored).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { toReviewState } from "@/domain/extraction";
import { expectedOutput, loadCases } from "@/eval/synthetic";
import { scoreClip, summarise, type ClipScore, type VoiceCase } from "@/eval/voice-score";
import { describeWav } from "@/lib/wav";
import { GNANI_BIAS_SCORES, GnaniSpeechToText, type GnaniBiasScore, type GnaniFormat } from "@/server/voice/gnani";
import { biasVocabulary, MAX_AUDIO_SECONDS, sniffAudio, SpeechError, wavDurationSeconds, type SpeechLanguage } from "@/server/voice/ports";

const DIR = path.join(process.cwd(), "eval/voice");
/** Your own recordings of the same sentences (git-ignored): eval/private/voice-own/v01.wav … v10.wav. */
const OWN_DIR = path.join(process.cwd(), "eval/private/voice-own");
const HARD_CAP = 20;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const pct = (r: { correct: number; of: number }) => (r.of ? `${r.correct}/${r.of}` : "–");
const mark = (b: boolean | null) => (b === null ? "·" : b ? "✓" : "✗");

async function main() {
  const own = process.argv.includes("--own");
  const clipsDir = own ? OWN_DIR : path.join(DIR, "clips");
  if (process.argv.includes("--check")) return checkClips(clipsDir);
  const dryRun = process.argv.includes("--dry-run");
  const replayKnown = process.argv.includes("--replay-known");
  if (!dryRun && !process.argv.includes("--allow-paid")) {
    console.error("Refusing to call Gnani: it is a paid external API. Use --dry-run for an offline check, or --allow-paid only after the controlled test is approved (DESIGN.md §J.0.6).");
    process.exit(2);
  }
  const replayFile = arg("replay-file");
  if ((replayKnown || replayFile) && !dryRun) {
    console.error("--replay-known and --replay-file only work with --dry-run.");
    process.exit(2);
  }
  const maxCalls = Number(arg("max-calls") ?? "1");
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > HARD_CAP) {
    console.error(`--max-calls must be a whole number from 1 to ${HARD_CAP}.`);
    process.exit(2);
  }
  const compareBias = process.argv.includes("--compare-bias");
  // Documented Gnani settings (docs.gnani.ai): output format and word-boosting strength.
  const boostedOnly = process.argv.includes("--boosted-only");
  const format = (arg("format") ?? "transcribe") as GnaniFormat;
  const biasScore = Number(arg("bias-score") ?? "1.0") as GnaniBiasScore;
  if (format !== "transcribe" && format !== "verbatim") {
    console.error('--format must be "transcribe" or "verbatim".');
    process.exit(2);
  }
  if (!GNANI_BIAS_SCORES.includes(biasScore)) {
    console.error(`--bias-score must be one of ${GNANI_BIAS_SCORES.join(", ")} (documented values).`);
    process.exit(2);
  }
  if (boostedOnly && compareBias) {
    console.error("Use either --compare-bias (baseline + boosted) or --boosted-only, not both.");
    process.exit(2);
  }
  const only = arg("case");
  const { cases, slip } = JSON.parse(readFileSync(path.join(DIR, "cases.json"), "utf8")) as { cases: VoiceCase[]; slip: string };
  const selected = cases.filter((c) => !only || c.id === only);
  if (selected.length === 0) {
    console.error(`No voice case named "${only}".`);
    process.exit(2);
  }
  const planned = selected.length * (compareBias ? 2 : 1); // --boosted-only is one call per clip
  if (planned > maxCalls) {
    console.error(`This run needs ${planned} calls but --max-calls is ${maxCalls}. Nothing was sent.`);
    process.exit(2);
  }
  if (!dryRun && !process.env.GNANI_API_KEY?.trim()) {
    console.error("GNANI_API_KEY is not set in .env.local. Nothing was sent.");
    process.exit(2);
  }

  // The document the commands refer to, in memory only (synthetic slip answer key).
  const slipCase = loadCases().find((c) => c.id === slip);
  if (!slipCase) throw new Error(`Synthetic slip ${slip} not found.`);
  let n = 0;
  const state = toReviewState(expectedOutput(slipCase), () => `s-${n++}`);
  const vocabulary = biasVocabulary([...state.groups.map((g) => g.retailerName.value ?? ""), ...state.rows.map((r) => r.productName.value ?? "")]);

  // Dry runs use the same adapter and request building; a fake fetch answers instead of Gnani.
  // Replays answer with a transcript Gnani really returned, per clip and mode; a clip without one is
  // skipped (never scored with its reference text, which would overstate the results).
  const knownFor: (id: string, mode: string) => string | undefined = replayFile
    ? (() => {
        const past = (JSON.parse(readFileSync(replayFile, "utf8")) as { results?: { id: string; mode?: string; transcript?: string }[] }).results ?? [];
        return (id: string, mode: string) => past.find((r) => r.id === id && r.mode === mode && r.transcript)?.transcript;
      })()
    : replayKnown
      ? (() => {
          const t = JSON.parse(readFileSync(path.join(DIR, "known-transcripts.json"), "utf8")).transcripts as Record<string, { transcript: string }>;
          return (id: string, mode: string) => (mode === "baseline" ? t[id]?.transcript : undefined);
        })()
      : () => undefined;
  const replaying = Boolean(replayFile || replayKnown);
  let currentId = "";
  let currentMode = "";
  let currentText = "";
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ success: true, request_id: "dry-run", transcript: knownFor(currentId, currentMode) ?? currentText }), { status: 200 })) as unknown as typeof fetch;
  const gnani = new GnaniSpeechToText({ apiKey: dryRun ? "dry-run-key" : process.env.GNANI_API_KEY, fetchFn: dryRun ? fakeFetch : undefined, format, biasScore });

  console.log(`Clips: ${path.relative(process.cwd(), clipsDir)}${own ? " (your own recordings)" : " (synthetic)"}`);
  const modeName = dryRun ? (replaying ? `DRY RUN replaying real transcripts${replayFile ? ` from ${path.relative(process.cwd(), replayFile)}` : " (known-transcripts.json)"}` : "DRY RUN (fake Gnani returns the reference text)") : "REAL Gnani requests";
  console.log(`${modeName}: ${planned} call(s), cap ${maxCalls}. Only synthetic clips from eval/voice/clips are used.`);
  const modes = compareBias ? (["baseline", "boosted"] as const) : boostedOnly ? (["boosted"] as const) : (["baseline"] as const);
  console.log(`Settings: language per clip · format=${format} · word boosting ${(modes as readonly string[]).includes("boosted") ? `on (bias_score ${biasScore.toFixed(1)}, ${vocabulary.length} words)` : "off"}${compareBias ? " for the boosted pass" : ""}.`);
  const results: { id: string; mode: string; seconds: number; latencyMs?: number; transcript?: string; error?: string; score?: ClipScore }[] = [];
  let calls = 0;
  let audioSeconds = 0;
  outer: for (const c of selected) {
    const file = path.join(clipsDir, `${c.id}.wav`);
    if (!existsSync(file)) {
      results.push({ id: c.id, mode: "-", seconds: 0, error: `missing ${path.relative(process.cwd(), file)}; not sent` });
      console.log(`${c.id} skipped: ${path.relative(process.cwd(), file)} not found (nothing sent)`);
      continue;
    }
    const audio = new Uint8Array(readFileSync(file));
    const seconds = wavDurationSeconds(audio);
    if (sniffAudio(audio) !== "audio/wav" || seconds === null || seconds > MAX_AUDIO_SECONDS) {
      results.push({ id: c.id, mode: "-", seconds: seconds ?? 0, error: "clip is not a valid WAV within 30 s; not sent" });
      continue;
    }
    // Same audio bytes for both modes; only the bias list differs.
    for (const mode of modes) {
      if (calls >= maxCalls) break outer;
      if (replaying && !knownFor(c.id, mode)) {
        results.push({ id: c.id, mode, seconds: 0, error: "no real transcript to replay; not scored" });
        console.log(`${c.id} ${mode.padEnd(8)} skipped: no real transcript to replay`);
        continue;
      }
      currentId = c.id;
      currentMode = mode;
      currentText = c.text;
      calls++;
      audioSeconds += seconds;
      const started = performance.now();
      try {
        const r = await gnani.transcribe({ audio, mimeType: "audio/wav", language: c.language as SpeechLanguage, requestId: `voice-eval-${c.id}-${mode}`, vocabulary: mode === "boosted" ? vocabulary : undefined });
        const latencyMs = Math.round(performance.now() - started);
        const score = await scoreClip(c, r.transcript, state);
        results.push({ id: c.id, mode, seconds: +seconds.toFixed(2), latencyMs, transcript: r.transcript, score });
        const t = score.transcription;
        console.log(
          `${c.id} ${mode.padEnd(8)} ${String(latencyMs).padStart(5)} ms | heard: WER ${(t.wer * 100).toFixed(0).padStart(3)}% qty ${mark(t.quantity)} product ${mark(t.product)} retailer ${mark(t.retailer)} | parsed ${mark(score.endToEnd === null ? null : score.parsing.intent)} | resolved ${score.resolution.outcome} | end-to-end ${mark(score.endToEnd)} strict ${mark(score.strict)} | "${r.transcript}"`,
        );
      } catch (e) {
        const code = e instanceof SpeechError ? e.code : "FAILED";
        results.push({ id: c.id, mode, seconds: +seconds.toFixed(2), error: `${code}: ${(e as Error).message}` });
        console.log(`${c.id} ${mode} ERROR ${code}: ${(e as Error).message}`);
        if (["AUTH", "NOT_CONFIGURED", "RATE_LIMITED", "UNAVAILABLE", "TIMEOUT"].includes(code)) {
          console.log("Stopping: no further requests after a credential, rate-limit or service error.");
          break outer;
        }
      }
    }
  }

  const byMode = Object.fromEntries(modes.map((m) => [m, summarise(results.filter((r) => r.mode === m && r.score).map((r) => r.score!))]));
  console.log("\nSummary (correct/applicable)");
  const rows: [string, keyof ReturnType<typeof summarise>][] = [
    ["Transcript exact", "transcriptExact"],
    ["Quantity heard exactly", "quantityHeard"],
    ["Product words heard", "productHeard"],
    ["Retailer words heard", "retailerHeard"],
    ["Intent parsed", "intentParsed"],
    ["Product resolved", "productResolved"],
    ["Retailer resolved", "retailerResolved"],
    ["Quantity proposed", "quantityProposed"],
    ["End to end", "endToEnd"],
    ["Strict (end to end + all heard exactly)", "strict"],
  ];
  console.log(`${"".padEnd(42)}${modes.map((m) => m.padStart(10)).join("")}`);
  console.log(`${"Mean WER".padEnd(42)}${modes.map((m) => `${(byMode[m].meanWer * 100).toFixed(1)}%`.padStart(10)).join("")}`);
  for (const [label, key] of rows) console.log(`${label.padEnd(42)}${modes.map((m) => pct(byMode[m][key] as { correct: number; of: number }).padStart(10)).join("")}`);

  const summary = { mode: dryRun ? (replayKnown ? "dry-run-replay" : "dry-run") : "real", at: new Date().toISOString(), settings: { format, biasScore: (modes as readonly string[]).includes("boosted") ? biasScore : null }, calls, audioSeconds: +audioSeconds.toFixed(1), errors: results.filter((r) => r.error).length, byMode };
  const out = path.join(process.cwd(), "eval/results/voice", dryRun ? "offline" : "real");
  mkdirSync(out, { recursive: true });
  const file = path.join(out, `${summary.at.replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
  console.log(`\nCalls: ${calls}, audio: ${summary.audioSeconds} s, errors: ${summary.errors}. Saved ${path.relative(process.cwd(), file)}`);
}

/** Offline: format, length and level of each clip, and what to fix before any paid run. Sends nothing. */
function checkClips(dir: string) {
  const { cases } = JSON.parse(readFileSync(path.join(DIR, "cases.json"), "utf8")) as { cases: VoiceCase[] };
  console.log(`Checking ${path.relative(process.cwd(), dir)} (offline; nothing is sent)`);
  let ok = 0;
  for (const c of cases) {
    const file = path.join(dir, `${c.id}.wav`);
    if (!existsSync(file)) {
      console.log(`${c.id} MISSING  — record: "${c.text}"`);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(file));
    const w = describeWav(bytes);
    const problems = [
      sniffAudio(bytes) !== "audio/wav" || !w ? "not a 16-bit PCM WAV" : null,
      w && w.seconds > MAX_AUDIO_SECONDS ? `longer than ${MAX_AUDIO_SECONDS} s` : null,
      w && w.seconds < 0.5 ? "shorter than 0.5 s" : null,
      w && w.peakDbfs < -40 ? "almost silent" : null,
      w && w.peakDbfs > -0.5 ? "clipped (too loud)" : null,
    ].filter(Boolean);
    if (problems.length === 0) ok++;
    console.log(`${c.id} ${problems.length ? "PROBLEM" : "ok     "}  ${w ? `${w.seconds.toFixed(1)} s, ${w.sampleRate} Hz, ${w.channels} ch, peak ${w.peakDbfs} dBFS, avg ${w.rmsDbfs} dBFS` : ""}${problems.length ? `  — ${problems.join(", ")}` : ""}`);
  }
  console.log(`${ok}/${cases.length} clips ready.`);
}

main().catch((e) => {
  console.error("voice-eval failed:", (e as Error).message);
  process.exit(1);
});
