/**
 * Voice milestone, step 2 — offline, no paid call. Runs one transcript through the app's own command
 * pipeline on synthetic slip s02 in a throwaway local store (src/eval/voice-command-check.ts).
 *
 *   node --conditions=react-server --import tsx scripts/voice-command-check.ts --text "Change Colgate quantity to 30 for Raju General Store."
 *   node --conditions=react-server --import tsx scripts/voice-command-check.ts --from eval/results/voice/real/<file>.json --case v01
 *   … add --confirm-value 30 to confirm the proposal with that exact number (as the employee would type it)
 *   … add --correct-value 30 --confirm-value 30 to correct a misheard number first (the "correct it here" box)
 *
 * --from reads the transcript Gnani returned in a voice-eval run (step 1). Nothing is sent anywhere;
 * no key is read; orders are never approved. Exit 0 = the check ran (see the outcome), 2 = refused.
 */
import { readFileSync } from "node:fs";
import { runVoiceCommandCheck } from "@/eval/voice-command-check";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  let transcript = arg("text");
  const from = arg("from");
  if (!transcript && from) {
    const results = (JSON.parse(readFileSync(from, "utf8")) as { results?: { id: string; mode?: string; transcript?: string }[] }).results ?? [];
    const pick = results.find((r) => r.transcript && (!arg("case") || r.id === arg("case")) && (!arg("mode") || r.mode === arg("mode")));
    if (!pick) {
      console.error(`No transcript${arg("case") ? ` for case ${arg("case")}` : ""} in ${from}.`);
      return 2;
    }
    transcript = pick.transcript!;
    console.log(`Transcript from ${from} (case ${pick.id}, ${pick.mode ?? "?"}): "${transcript}"`);
  }
  if (!transcript?.trim()) {
    console.error('Give the transcript with --text "…" or --from <voice-eval results file> [--case v01].');
    return 2;
  }
  const r = await runVoiceCommandCheck({ transcript, confirmValue: arg("confirm-value") ?? null, correctValue: arg("correct-value") ?? null });
  console.log(`Heard: "${r.transcript}"`);
  console.log(`Outcome: ${r.outcome} — ${r.understood}`);
  if (r.proposal?.valueCheck) {
    const v = r.proposal.valueCheck;
    console.log(`Number to confirm: ${v.field} ${v.before ?? "—"} → ${v.value}${v.mustRetype ? " (may be misheard: must be typed)" : ""}`);
  }
  if (r.clarification) console.log(`Choices offered: ${r.clarification.candidates.join(", ") || "none (not found)"}`);
  if (r.corrected) console.log(`Corrected by the employee: ${r.corrected.from} → ${r.corrected.to} (the misheard proposal was superseded)`);
  if (r.applied) console.log(`Applied after confirming ${r.applied.confirmedValue ?? "(no number needed)"}: ${r.applied.status}`);
  if (r.refused) console.log(`Refused by the server: ${r.refused.code} — ${r.refused.message}`);
  if (r.proposal && !r.applied && !r.refused) console.log("Not applied (no --confirm-value given).");
  console.log(`Batch status: ${r.batchStatus} · draft orders created: ${r.ordersCreated}`);
  console.log(`Audit: ${r.audit.join(" → ")}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
