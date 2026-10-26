/**
 * Voice milestone, step 2 (offline, no paid call): run ONE transcript through the application's own
 * services exactly as a spoken command would go — upload the synthetic slip, read it with the
 * synthetic reader, record the transcript as a transcription, interpret it (rules), and show the
 * outcome (proposal, clarification, answer or refusal). A proposal is applied only when the person
 * supplies the number to confirm (D-033), never automatically; orders are never approved here.
 * Everything happens in a throwaway local store (never Supabase, never the project's .data).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEV_ACTOR } from "@/server/auth";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { SyntheticExtractor } from "@/server/extractors/synthetic";
import { BatchService, type ActionOutcome } from "@/server/service";
import { MockSpeechToText, RuleBasedInterpreter } from "@/server/voice/offline";
import { textAsWav } from "@/lib/wav";
import { SYNTHETIC_DIR } from "./synthetic";

export interface VoiceCommandCheck {
  transcript: string;
  outcome: ActionOutcome["status"];
  /** Plain-language summary of what the server understood or asked. */
  understood: string;
  proposal: { summary: string; valueCheck: { field: string; value: string; before: string | null; mustRetype?: boolean } | null } | null;
  /** What the proposal would change, resolved against the stored document (row → product and retailer). */
  target: { op: string; product: string | null; retailer: string | null; field: string | null; value: string | null; unit: string | null } | null;
  clarification: { message: string; candidates: string[]; answerable: boolean } | null;
  /** The person picked one of the offered lines (`choose`), which led to this outcome. */
  chosen: { label: string; outcome: string } | null;
  applied: { confirmedValue: string | null; status: string } | null;
  /** The employee corrected the heard number before confirming (the "correct it here" box). */
  corrected: { from: string; to: string } | null;
  /** Refusal by the server (e.g. a confirmed number that does not match), as code + message. */
  refused: { code: string; message: string } | null;
  ordersCreated: number;
  batchStatus: string;
  audit: string[];
}

export async function runVoiceCommandCheck(opts: { transcript: string; confirmValue?: string | null; correctValue?: string | null; choose?: string | null; slip?: string; dataDir?: string }): Promise<VoiceCommandCheck> {
  const dir = opts.dataDir ?? (await mkdtemp(path.join(tmpdir(), "voice-command-check-")));
  try {
    const service = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "documents")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: new SyntheticExtractor(),
      // The transcript stands in for the speech provider's answer (no audio is processed or sent).
      speech: new MockSpeechToText({ "*": opts.transcript }),
      interpreter: new RuleBasedInterpreter(),
    }).forActor(DEV_ACTOR);

    const slip = opts.slip ?? "s02-three-stores";
    const bytes = new Uint8Array(await readFile(path.join(SYNTHETIC_DIR, "images", `${slip}.png`)));
    const batch = await service.upload({ bytes, originalName: `${slip}.png` });
    await service.runExtraction(batch.id);

    const transcription = await service.transcribe({ audio: textAsWav("voice-command-check"), requestId: `vcc-${Date.now()}`, batchId: batch.id });
    const first = await service.interpretCommand(batch.id, { transcriptionId: transcription.id, requestId: `vcc-cmd-${Date.now()}` });
    // The person picks an offered line (only if one with exactly that label was offered).
    let outcome = first;
    let chosen: VoiceCommandCheck["chosen"] = null;
    if (opts.choose && first.status === "clarification_required" && first.clarificationId) {
      const pick = first.candidates.find((c) => c.label === opts.choose);
      if (pick) {
        outcome = await service.resolveClarification(batch.id, first.clarificationId, pick.id);
        chosen = { label: pick.label, outcome: outcome.status };
      }
    }

    const result: VoiceCommandCheck = {
      transcript: transcription.transcript,
      outcome: outcome.status,
      understood: describe(outcome),
      proposal: null,
      target: null,
      clarification: null,
      chosen,
      applied: null,
      corrected: null,
      refused: null,
      ordersCreated: 0,
      batchStatus: "",
      audit: [],
    };
    if (outcome.status === "proposal_created") {
      let p = outcome.proposal;
      result.proposal = { summary: p.preview.summary, valueCheck: p.valueCheck ?? null };
      result.target = await targetOf(service, batch.id, p.ops[0] as Record<string, unknown>);
      if (opts.correctValue && p.valueCheck) {
        // The employee types the number they meant; the old proposal is superseded, the new one still needs confirming.
        try {
          const next = await service.correctProposal(batch.id, p.id, opts.correctValue);
          if (next.status === "proposal_created") {
            result.corrected = { from: p.valueCheck.value, to: next.proposal.valueCheck?.value ?? opts.correctValue };
            p = next.proposal;
          } else result.refused = { code: next.status, message: "message" in next && typeof next.message === "string" ? next.message : next.status };
        } catch (e) {
          const err = e as { code?: string; message: string };
          result.refused = { code: err.code ?? "ERROR", message: err.message };
        }
      }
      if (!result.refused && opts.confirmValue !== undefined && opts.confirmValue !== null) {
        try {
          const decision = await service.confirmProposal(batch.id, p.id, p.valueCheck ? { confirmedValue: opts.confirmValue } : {});
          result.applied = { confirmedValue: p.valueCheck ? opts.confirmValue : null, status: decision.status };
        } catch (e) {
          const err = e as { code?: string; message: string };
          result.refused = { code: err.code ?? "ERROR", message: err.message };
        }
      }
    }
    if (first.status === "clarification_required") {
      result.clarification = { message: first.message, candidates: first.candidates.map((c) => c.label), answerable: Boolean(first.clarificationId) };
    }
    const view = await service.view(batch.id);
    result.ordersCreated = view.orders.length;
    result.batchStatus = view.batch.status;
    result.audit = (await service.audit(batch.id)).map((e) => `${e.action} (${e.actor.via})`);
    return result;
  } finally {
    if (!opts.dataDir) await rm(dir, { recursive: true, force: true });
  }
}

/** Resolves the first proposed operation to product / retailer names using the stored document. */
async function targetOf(service: ReturnType<BatchService["forActor"]>, batchId: string, op: Record<string, unknown>): Promise<VoiceCommandCheck["target"]> {
  const review = (await service.view(batchId)).batch.review;
  if (!review || !op) return null;
  const groupName = (id: unknown) => review.groups.find((g) => g.id === id)?.retailerName.value ?? null;
  if (op.op === "set_row_field") {
    const row = review.rows.find((r) => r.id === op.rowId);
    return { op: "set_row_field", product: row?.productName.value ?? null, retailer: row ? groupName(row.groupId) : null, field: String(op.field), value: op.value === null ? null : String(op.value), unit: null };
  }
  if (op.op === "add_row") {
    const v = (op.values ?? {}) as { productName?: string; quantity?: string; unit?: string };
    return { op: "add_row", product: v.productName ?? null, retailer: groupName(op.groupId), field: null, value: v.quantity ?? null, unit: v.unit ?? null };
  }
  return { op: String(op.op), product: null, retailer: null, field: null, value: null, unit: null };
}

function describe(o: ActionOutcome): string {
  switch (o.status) {
    case "proposal_created":
      return `Proposal (nothing applied yet): ${o.proposal.preview.summary}`;
    case "clarification_required":
      return `Asks back: ${o.message}`;
    default:
      return "message" in o && typeof o.message === "string" ? o.message : "reason" in o && typeof o.reason === "string" ? o.reason : o.status;
  }
}
