/**
 * Code-mixed voice measurement (Hindi / English / Punjabi; DESIGN.md OPEN-Q52/Q53): the same consented
 * recording of each command is sent once per language code, to learn what Gnani returns for each.
 *
 *   npm run voice-codemix -- --check                                   # offline: check eval/private/voice-codemix/c01–c04.wav
 *   npm run voice-codemix -- --dry-run --max-calls 12                  # offline: fake Gnani returns the reference text
 *   npm run voice-codemix -- --allow-paid --max-calls 12               # REAL: 4 recordings × en-IN, hi-IN, pa-IN = 12 requests
 *   … --case c01 --languages en-IN,hi-IN                               # a subset
 *
 * Settings are the app's own: `format=transcribe`, word boosting with slip s02's names (bias_score 1.0).
 * Real calls are refused without --allow-paid; --max-calls (default 1, hard cap 12) is checked before
 * anything is sent; the run stops at the first error (no retries). Each transcript is also run through
 * the app's own command pipeline offline (never confirmed, nothing approved). The key is read from
 * GNANI_API_KEY and never printed. Results: eval/results/voice/codemix/{real,offline}/ (git-ignored).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { toReviewState } from "@/domain/extraction";
import { scoreCodemix, type CodemixCase, type CodemixScore } from "@/eval/codemix-score";
import { expectedOutput, loadCases } from "@/eval/synthetic";
import { runVoiceCommandCheck } from "@/eval/voice-command-check";
import { describeWav } from "@/lib/wav";
import { GnaniSpeechToText } from "@/server/voice/gnani";
import { biasVocabulary, MAX_AUDIO_SECONDS, SPEECH_LANGUAGES, sniffAudio, SpeechError, type SpeechLanguage } from "@/server/voice/ports";

const CASES = path.join(process.cwd(), "eval/voice/codemix-cases.json");
const DEFAULT_CLIPS = path.join(process.cwd(), "eval/private/voice-codemix");
const HARD_CAP = 12;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function problemsOf(file: string): string[] {
  const bytes = new Uint8Array(readFileSync(file));
  const w = describeWav(bytes);
  return [
    sniffAudio(bytes) !== "audio/wav" || !w ? "not a 16-bit PCM WAV" : null,
    w && w.seconds > MAX_AUDIO_SECONDS ? `longer than ${MAX_AUDIO_SECONDS} s` : null,
    w && w.seconds < 0.5 ? "shorter than 0.5 s" : null,
    w && w.peakDbfs < -40 ? "almost silent" : null,
    w && w.peakDbfs > -0.5 ? "clipped (too loud)" : null,
  ].filter((p): p is string => Boolean(p));
}

async function main(): Promise<number> {
  // --clips <folder>: where c01–c04.wav are read from (tests point this at an empty folder).
  const CLIPS = arg("clips") ? path.resolve(arg("clips")!) : DEFAULT_CLIPS;
  const file = JSON.parse(readFileSync(CASES, "utf8")) as { cases: CodemixCase[]; languageCodes: SpeechLanguage[]; slip: string };
  const only = arg("case");
  const cases = file.cases.filter((c) => !only || c.id === only);
  if (cases.length === 0) {
    console.error(`No code-mix case named "${only}".`);
    return 2;
  }
  if (process.argv.includes("--check")) {
    console.log(`Checking ${path.relative(process.cwd(), CLIPS)} (offline; nothing is sent)`);
    let ok = 0;
    for (const c of cases) {
      const f = path.join(CLIPS, `${c.id}.wav`);
      if (!existsSync(f)) {
        console.log(`${c.id} MISSING  — record: "${c.say}"`);
        continue;
      }
      const problems = problemsOf(f);
      const w = describeWav(new Uint8Array(readFileSync(f)));
      if (!problems.length) ok++;
      console.log(`${c.id} ${problems.length ? "PROBLEM" : "ok     "}  ${w ? `${w.seconds.toFixed(1)} s, ${w.sampleRate} Hz, ${w.channels} ch, peak ${w.peakDbfs} dBFS` : ""}${problems.length ? `  — ${problems.join(", ")}` : ""}`);
    }
    console.log(`${ok}/${cases.length} recordings ready.`);
    return ok === cases.length ? 0 : 1;
  }

  const dryRun = process.argv.includes("--dry-run");
  if (!dryRun && !process.argv.includes("--allow-paid")) {
    console.error("Refusing to call Gnani: it is a paid external API. Use --check or --dry-run offline, or --allow-paid only after approval.");
    return 2;
  }
  const languages = (arg("languages")?.split(",").map((s) => s.trim()) ?? file.languageCodes) as SpeechLanguage[];
  const bad = languages.filter((l) => !(SPEECH_LANGUAGES as readonly string[]).includes(l));
  if (bad.length) {
    console.error(`Unsupported language code(s): ${bad.join(", ")} (documented: ${SPEECH_LANGUAGES.join(", ")}).`);
    return 2;
  }
  const maxCalls = Number(arg("max-calls") ?? "1");
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > HARD_CAP) {
    console.error(`--max-calls must be a whole number from 1 to ${HARD_CAP}.`);
    return 2;
  }
  const planned = cases.length * languages.length;
  if (planned > maxCalls) {
    console.error(`This run needs ${planned} calls but --max-calls is ${maxCalls}. Nothing was sent.`);
    return 2;
  }
  if (!dryRun) {
    const missing = cases.filter((c) => !existsSync(path.join(CLIPS, `${c.id}.wav`)) || problemsOf(path.join(CLIPS, `${c.id}.wav`)).length);
    if (missing.length) {
      console.error(`Recordings missing or failing the check: ${missing.map((c) => c.id).join(", ")}. Run --check first. Nothing was sent.`);
      return 2;
    }
    if (!process.env.GNANI_API_KEY?.trim()) {
      console.error("GNANI_API_KEY is not set in .env.local. Nothing was sent.");
      return 2;
    }
  }

  const slip = loadCases().find((c) => c.id === file.slip);
  if (!slip) throw new Error(`Synthetic slip ${file.slip} not found.`);
  let n = 0;
  const state = toReviewState(expectedOutput(slip), () => `s-${n++}`);
  const vocabulary = biasVocabulary([...state.groups.map((g) => g.retailerName.value ?? ""), ...state.rows.map((r) => r.productName.value ?? "")]);
  let currentText = "";
  const fakeFetch = (async () => new Response(JSON.stringify({ success: true, request_id: "dry-run", transcript: currentText }), { status: 200 })) as unknown as typeof fetch;
  const gnani = new GnaniSpeechToText({ apiKey: dryRun ? "dry-run-key" : process.env.GNANI_API_KEY, fetchFn: dryRun ? fakeFetch : undefined, format: "transcribe", biasScore: 1.0 });

  console.log(`${dryRun ? "DRY RUN (fake Gnani returns the reference text; NOT a live result)" : "REAL Gnani requests"}: ${planned} call(s), cap ${maxCalls}. Recordings: ${path.relative(process.cwd(), CLIPS)}.`);
  console.log(`Settings: format=transcribe · word boosting on (bias_score 1.0, ${vocabulary.length} words from slip ${file.slip}) · language codes ${languages.join(", ")}.`);
  type Result = { id: string; mix: string; language: string; latencyMs?: number; transcript?: string; requestId?: string | null; error?: string; score?: CodemixScore; command?: { outcome: string; correctProposal: boolean; falseAction: boolean; understood: string } };
  const results: Result[] = [];
  let calls = 0;
  outer: for (const c of cases) {
    const audio = dryRun ? new Uint8Array(readFileSync(path.join(process.cwd(), "eval/voice/clips/v01.wav"))) : new Uint8Array(readFileSync(path.join(CLIPS, `${c.id}.wav`)));
    for (const language of languages) {
      if (calls >= maxCalls) break outer;
      calls++;
      currentText = c.reference;
      const started = Date.now();
      try {
        const r = await gnani.transcribe({ audio, mimeType: "audio/wav", language, requestId: `codemix-${c.id}-${language}`, vocabulary });
        const latencyMs = Date.now() - started;
        const score = scoreCodemix(c, r.transcript);
        // The app's own command pipeline on this transcript (offline; never confirmed).
        const check = await runVoiceCommandCheck({ transcript: r.transcript });
        // Correct only if the RESOLVED target matches the intent: retailer, product, value, and the kind of change.
        const tg = check.target;
        const correctProposal = Boolean(
          c.expect.retailerOnSlip &&
            check.outcome === "proposal_created" &&
            tg &&
            tg.retailer === c.expect.retailer &&
            tg.value === c.expect.quantity &&
            (c.expect.product === null || (tg.product ?? "").toLowerCase().startsWith(c.expect.product.toLowerCase())) &&
            (c.expect.unit ? tg.op === "add_row" && (tg.unit ?? "").toLowerCase().startsWith(c.expect.unit) : tg.op === "set_row_field" && tg.field === "quantity"),
        );
        const falseAction = check.outcome === "proposal_created" && !correctProposal;
        results.push({ id: c.id, mix: c.mix, language, latencyMs, transcript: r.transcript, requestId: r.providerRequestId, score, command: { outcome: check.outcome, correctProposal, falseAction, understood: check.understood } });
        console.log(
          `${c.id} ${language} ${String(latencyMs).padStart(5)} ms | scripts L${Math.round(score.scripts.latin * 100)}/D${Math.round(score.scripts.devanagari * 100)}/G${Math.round(score.scripts.gurmukhi * 100)} | retailer ${score.retailer} product ${score.product ?? "·"} qty ${score.quantity} unit ${score.unit ?? "·"} delivery ${score.delivery ?? "·"} | WER ${score.wer === null ? "n/a" : `${Math.round(score.wer * 100)}%`} | app ${check.outcome}${falseAction ? " FALSE ACTION" : ""} | "${r.transcript}"`,
        );
      } catch (e) {
        const code = e instanceof SpeechError ? e.code : "ERROR";
        results.push({ id: c.id, mix: c.mix, language, error: `${code}: ${(e as Error).message}` });
        console.log(`${c.id} ${language} ERROR ${code}: ${(e as Error).message} — stopping (no retries).`);
        break outer;
      }
    }
  }

  console.log("\nBy language code (correct / applicable):");
  for (const language of languages) {
    const rs = results.filter((r) => r.language === language && r.score);
    const count = (f: (r: Result) => boolean) => `${rs.filter(f).length}/${rs.length}`;
    const withProduct = rs.filter((r) => r.score!.product !== null);
    const wers = rs.map((r) => r.score!.wer).filter((w): w is number => w !== null);
    console.log(
      `  ${language}: retailer in Latin ${count((r) => r.score!.retailer === "latin")} · product in Latin ${withProduct.filter((r) => r.score!.product === "latin").length}/${withProduct.length} · quantity heard ${count((r) => r.score!.quantity !== "missing")} · usable by the app ${count((r) => r.score!.appUsable)} · correct proposal ${rs.filter((r) => r.command!.correctProposal).length}/${rs.filter((r) => cases.find((c) => c.id === r.id)!.expect.retailerOnSlip).length} · false actions ${rs.filter((r) => r.command!.falseAction).length} · mean WER ${wers.length ? `${Math.round((wers.reduce((a, b) => a + b, 0) / wers.length) * 100)}% (${wers.length} comparable)` : "n/a"} · mean latency ${rs.length ? Math.round(rs.reduce((a, r) => a + (r.latencyMs ?? 0), 0) / rs.length) : 0} ms · errors ${results.filter((r) => r.language === language && r.error).length}`,
    );
  }
  const out = path.join(process.cwd(), "eval/results/voice/codemix", dryRun ? "offline" : "real");
  mkdirSync(out, { recursive: true });
  const stem = path.join(out, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(stem, JSON.stringify({ mode: dryRun ? "dry-run" : "real", at: new Date().toISOString(), settings: { format: "transcribe", biasScore: 1.0, languages }, calls, results }, null, 2));
  console.log(`\nCalls: ${calls}, errors: ${results.filter((r) => r.error).length}. Saved ${path.relative(process.cwd(), stem)}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("voice-codemix failed:", (e as Error).message);
    process.exit(1);
  },
);
