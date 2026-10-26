/**
 * Live workflow test against the Supabase project in .env.local (DESIGN.md §J.0.21), with SYNTHETIC data only:
 *
 *   npm run supabase:synthetic-accounts -- --allow-write   (once)
 *   npm run supabase:workflow -- --allow-write
 *
 * Runs the app's real route handlers in this process with the real Supabase backend from the container
 * (PostgresRepository on DATABASE_URL, Supabase Storage, Supabase Auth session check): every request carries
 * a real access token of a synthetic user. The only substitution is speech-to-text: the recordings in
 * eval/private/voice-codemix are answered with the transcript Gnani already returned for exactly that file
 * (src/eval/replay-speech.ts) — no Gnani request, no Gemini (rules interpreter, synthetic slip reader).
 * Every check reads the database back with SQL. Prints values and timings; never prints a secret.
 *
 * Safety: refuses unless every organisation is a synthetic test organisation; only the synthetic
 * organisations' own documents are created or changed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";
import { ReplaySpeechToText, sha256, storedCodemixTranscripts } from "@/eval/replay-speech";
import { SYNTHETIC_DIR } from "@/eval/synthetic";
import { getActor } from "@/server/auth";
import { getAuthContext, getService, supabaseConfig } from "@/server/container";
import { RuleBasedInterpreter } from "@/server/voice/offline";
import type { SpeechToText } from "@/server/voice/ports";

const SYNTHETIC_PREFIX = "SYNTHETIC TEST";
const timings: Record<string, number[]> = {};
let failures = 0;
const check = (ok: boolean, label: string, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (n: number) => Math.round(n * 10) / 10;

type Json = { ok: boolean; data?: any; error?: { code: string; message: string } };

async function main(): Promise<number> {
  if (!process.argv.includes("--allow-write")) {
    console.error("Writes synthetic documents, proposals and draft orders to the Supabase project. Re-run with --allow-write.");
    return 2;
  }
  if (process.env.PERSISTENCE !== "supabase" || process.env.AUTH_MODE !== "supabase") {
    console.error("PERSISTENCE and AUTH_MODE must both be \"supabase\".");
    return 2;
  }
  // No paid provider can be reached from this run.
  for (const k of ["GNANI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[k];
  process.env.SPEECH_PROVIDER = "disabled";
  process.env.COMMAND_INTERPRETER = "rules";
  process.env.EXTRACTION_PROVIDER = "synthetic";

  const config = supabaseConfig();
  const ref = new URL(config.url).host.split(".")[0];
  if (process.env.SUPABASE_TEST_PROJECT_REF !== ref) {
    console.error("The synthetic accounts were set up for a different project. Run supabase:synthetic-accounts first.");
    return 2;
  }
  const db = postgres(config.databaseUrl, { max: 2, prepare: false, connect_timeout: 10, onnotice: () => {} });
  try {
    const [real] = await db`select count(*)::int as n from organizations where name not like ${SYNTHETIC_PREFIX + "%"}`;
    if (real.n > 0) {
      console.error(`Refused: ${real.n} non-synthetic organisation(s) exist in this project.`);
      return 3;
    }
    const stored = storedCodemixTranscripts(process.cwd(), "en-IN");
    if (!stored || Object.keys(stored.byId).length < 4) {
      console.error("The recordings c01–c04 and the stored real run are needed (eval/private/voice-codemix, eval/results/voice/codemix/real).");
      return 2;
    }
    const replay = new ReplaySpeechToText(Object.fromEntries(Object.values(stored.byId).map((v) => [sha256(v.audio), v])));
    // The real Supabase-backed service; only the speech port is swapped for the replay (evaluation only).
    const service = getService();
    (service as unknown as { deps: { speech?: SpeechToText } }).deps.speech = replay;

    // ── Sign in as the two synthetic users (real Supabase Auth, publishable key) ──
    console.log(`Project ${ref} · ${new Date().toISOString()}`);
    console.log("1. Authentication");
    const signIn = async (key: "A" | "B") => {
      const client = createClient(config.url, config.publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const t0 = performance.now();
      const { data, error } = await client.auth.signInWithPassword({ email: process.env[`SUPABASE_TEST_USER_${key}_EMAIL`]!, password: process.env[`SUPABASE_TEST_USER_${key}_PASSWORD`]! });
      (timings["auth: sign in"] ??= []).push(performance.now() - t0);
      if (error || !data.session) throw new Error(`sign-in of synthetic user ${key} failed: ${error?.message}`);
      return { token: data.session.access_token, userId: data.user.id, client: createClient(config.url, config.publishableKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${data.session.access_token}` } } }) };
    };
    const A = await signIn("A");
    const B = await signIn("B");
    check(true, "both synthetic users signed in with a password through Supabase Auth");

    // ── Route helpers: the app's own handlers, called with the user's bearer token ──
    const routes = {
      batches: await import("@/app/api/batches/route"),
      batch: await import("@/app/api/batches/[id]/route"),
      cancel: await import("@/app/api/batches/[id]/cancel/route"),
      approve: await import("@/app/api/batches/[id]/confirm/route"),
      audit: await import("@/app/api/batches/[id]/audit/route"),
      commands: await import("@/app/api/batches/[id]/commands/route"),
      voice: await import("@/app/api/voice/transcriptions/route"),
      resolve: await import("@/app/api/batches/[id]/clarifications/[clarificationId]/resolve/route"),
      cancelQuestion: await import("@/app/api/batches/[id]/clarifications/[clarificationId]/cancel/route"),
      confirm: await import("@/app/api/batches/[id]/proposals/[proposalId]/confirm/route"),
      reject: await import("@/app/api/batches/[id]/proposals/[proposalId]/reject/route"),
      order: await import("@/app/api/orders/[orderId]/route"),
    };
    const req = (token: string | null, body?: unknown, form?: FormData) =>
      new Request("http://localhost/api", {
        method: body === undefined && !form ? "GET" : "POST",
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(form ? {} : body === undefined ? {} : { "content-type": "application/json" }) },
        body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
    const timed = async (label: string, run: () => Promise<Response>): Promise<Json & { status: number }> => {
      const t0 = performance.now();
      const res = await run();
      (timings[label] ??= []).push(performance.now() - t0);
      return { status: res.status, ...((await res.json()) as Json) };
    };
    const p = (o: Record<string, string>) => ({ params: Promise.resolve(o) });
    const view = (u: { token: string }, id: string) => timed("GET batch", () => routes.batch.GET(req(u.token), p({ id })));

    // ── Database read-back (SQL, not the app's answer) ──
    const persisted = async (batchId: string) => {
      const [b] = await db`select status, revision, review from batches where id = ${batchId}`;
      const review = b.review as { groups: { id: string; retailerName: { value: string }; deliveryOrInstructions: { value: string | null } }[]; rows: { id: string; groupId: string; productName: { value: string }; quantity: { value: unknown }; unit: { value: string } }[] };
      const retailer = (gid: string) => review.groups.find((g) => g.id === gid)?.retailerName.value ?? "unassigned";
      return {
        status: String(b.status),
        revision: Number(b.revision),
        rows: review.rows.map((r) => ({ id: r.id, retailer: retailer(r.groupId), product: r.productName.value, quantity: r.quantity.value, unit: r.unit.value })),
        delivery: Object.fromEntries(review.groups.map((g) => [g.retailerName.value, g.deliveryOrInstructions.value])),
      };
    };
    const line = (s: Awaited<ReturnType<typeof persisted>>, retailer: string, product: string) => s.rows.find((r) => r.retailer === retailer && r.product === product);
    const count = async (table: "proposals" | "audit_events" | "draft_orders" | "clarifications" | "transcriptions", batchId: string) => (await db.unsafe(`select count(*)::int as n from public.${table} where batch_id = $1`, [batchId]))[0].n as number;
    const auditOf = async (batchId: string) => (await db`select action, via, actor_user_id, target, after from audit_events where batch_id = ${batchId} order by seq`).map((e) => ({ action: String(e.action), via: String(e.via), actor: String(e.actor_user_id), target: e.target, after: e.after }));
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

    // ── Fresh copy of synthetic slip s02 for each organisation, through upload + read routes ──
    console.log("2. Upload and read synthetic slip s02 (real routes, Supabase Storage + Postgres)");
    const slip = new Uint8Array(readFileSync(path.join(SYNTHETIC_DIR, "images", "s02-three-stores.png")));
    /**
     * The "Read document" route claims the document and then reads it in Next.js `after()`, which only exists
     * inside a real Next request. Here the same two service steps run in order for the session's user.
     */
    const readDocument = async (u: { token: string }, id: string) => {
      const t0 = performance.now();
      const actor = await getActor(req(u.token), getAuthContext);
      const started = await service.forActor(actor).startReading(id, {});
      await started.finish();
      (timings["read document (claim + synthetic read + save)"] ??= []).push(performance.now() - t0);
    };
    const freshBatch = async (u: { token: string }, who: string) => {
      const list = await timed("GET batches", () => routes.batches.GET(req(u.token)));
      for (const b of list.data?.batches ?? list.data ?? []) {
        if (b.status === "populated") throw new Error(`organisation ${who} already has an approved copy of s02 from an earlier run (batch ${b.id}); see DESIGN.md §J.0.21 to reset.`);
        if (b.status === "cancelled") continue;
        const c = await timed("POST cancel", () => routes.cancel.POST(req(u.token, {}), p({ id: b.id })));
        if (!c.ok) {
          // e.g. left "extracting" by an interrupted run: read it, then cancel it.
          await readDocument(u, b.id).catch(() => undefined);
          const again = await timed("POST cancel", () => routes.cancel.POST(req(u.token, {}), p({ id: b.id })));
          if (!again.ok) throw new Error(`could not clear the earlier copy ${b.id} (${b.status}): ${again.error?.code}`);
        }
      }
      const form = new FormData();
      form.append("file", new Blob([slip], { type: "image/png" }), "s02-three-stores.png");
      const up = await timed("POST upload (Storage + DB)", () => routes.batches.POST(req(u.token, undefined, form)));
      if (!up.ok) throw new Error(`upload refused: ${up.error?.code} ${up.error?.message}`);
      const id = up.data.batchId as string;
      await readDocument(u, id);
      const v = await view(u, id);
      if (v.data?.batch?.status !== "in_review") throw new Error(`the synthetic read did not finish (${v.data?.batch?.status})`);
      return id;
    };
    const idA = await freshBatch(A, "A");
    const idB = await freshBatch(B, "B");
    const start = await persisted(idA);
    check(start.status === "in_review", `org A batch ${idA} in review`, `revision ${start.revision}`);
    const [storedFile] = await db`select o.name from storage.objects o join batches b on o.name = b.storage_key where b.id = ${idA} and o.bucket_id = 'documents'`;
    check(Boolean(storedFile), "the slip file is in the private Storage bucket", storedFile ? String(storedFile.name) : "not found");

    console.log("3. Reads (scenario A)");
    const vA = await view(A, idA);
    const raju = vA.data.batch.review.rows.filter((r: any) => vA.data.batch.review.groups.find((g: any) => g.id === r.groupId)?.retailerName.value === "Raju General Store");
    console.log(`     Raju General Store lines (API): ${raju.map((r: any) => `${r.productName.value} ${r.quantity.value} ${r.unit.value}`).join("; ")}`);
    check(same(line(start, "Raju General Store", "Colgate 100g"), { ...line(start, "Raju General Store", "Colgate 100g"), quantity: 24 }), "Colgate 100g for Raju General Store is 24 in the database", `unit ${line(start, "Raju General Store", "Colgate 100g")?.unit}`);
    check(raju.some((r: any) => r.productName.value === "Colgate 100g" && r.quantity.value === 24), "the API returns the same line with 24");

    // ── Voice: recording → transcription route → command route ──
    const speak = async (u: { token: string }, batchId: string, clip: string) => {
      const form = new FormData();
      form.append("audio", new Blob([stored.byId[clip].audio as BlobPart], { type: "audio/wav" }), `${clip}.wav`);
      form.append("batchId", batchId);
      const t = await timed("POST voice transcription", () => routes.voice.POST(req(u.token, undefined, form)));
      if (!t.ok) throw new Error(`transcription refused: ${t.error?.code}`);
      return timed("POST command (interpret+resolve+validate)", () => routes.commands.POST(req(u.token, { transcriptionId: t.data.transcription.id }), p({ id: batchId })));
    };
    const typed = (u: { token: string }, batchId: string, text: string) => timed("POST command (interpret+resolve+validate)", () => routes.commands.POST(req(u.token, { text }), p({ id: batchId })));
    const choose = (u: { token: string }, batchId: string, o: Json) => timed("POST resolve question", () => routes.resolve.POST(req(u.token, { candidateId: o.data.candidates[0].id }), p({ id: batchId, clarificationId: o.data.clarificationId })));

    console.log("4. Missing information (scenario C) — recordings c02, c04 and typed commands");
    const before = await persisted(idA);
    const c02 = await speak(A, idA, "c02");
    check(c02.data?.status === "unsupported" && /No quantity was heard/.test(c02.data.reason), `c02 "${stored.byId.c02.transcript}"`, c02.data?.reason);
    const c04 = await speak(A, idA, "c04");
    check(c04.data?.status === "unsupported" && /^Which product\?/.test(c04.data.reason), `c04 "${stored.byId.c04.transcript}"`, c04.data?.reason);
    const noProduct = await typed(A, idA, "Raju General Store ke liye quantity thirty kar do");
    check(noProduct.data?.status === "unsupported", "no product (typed)", noProduct.data?.reason);
    const noUnit = await typed(A, idA, "Raju General Store lai Vim Bar de 30 add kar do");
    check(noUnit.data?.status === "unsupported", "no unit (typed)", noUnit.data?.reason);
    check(same(await persisted(idA), before) && (await count("proposals", idA)) === 0, "database unchanged, no proposal stored");

    console.log("5. Cancellation and rejection (scenario B)");
    const c03 = await speak(A, idA, "c03");
    check(c03.data?.status === "clarification_required" && Boolean(c03.data.clarificationId), `c03 "${stored.byId.c03.transcript}" → asks`, c03.data?.message?.replace(/\n/g, " / "));
    await timed("POST cancel question", () => routes.cancelQuestion.POST(req(A.token, {}), p({ id: idA, clarificationId: c03.data.clarificationId })));
    const late = await choose(A, idA, c03);
    check(late.error?.code === "CLARIFICATION_CLOSED", "a cancelled question cannot be answered", late.error?.code);
    const [q] = await db`select status from clarifications where id = ${c03.data.clarificationId}`;
    check(q.status === "cancelled", "clarifications row status = cancelled");
    const c01a = await speak(A, idA, "c01");
    const proposalR = await choose(A, idA, c01a);
    check(proposalR.data?.status === "proposal_created", "c01 → Colgate 100g chosen → proposal", JSON.stringify(proposalR.data?.proposal?.valueCheck));
    check(same(await persisted(idA), before), "proposal created; database unchanged");
    await timed("POST reject proposal", () => routes.reject.POST(req(A.token, {}), p({ id: idA, proposalId: proposalR.data.proposal.id })));
    const afterReject = await timed("POST confirm proposal", () => routes.confirm.POST(req(A.token, { confirmedValue: "30" }), p({ id: idA, proposalId: proposalR.data.proposal.id })));
    check(afterReject.error?.code === "PROPOSAL_CLOSED", "a rejected proposal cannot be confirmed", afterReject.error?.code);
    check(same(await persisted(idA), before) && (await count("draft_orders", idA)) === 0, "database unchanged after rejection; no order");

    console.log("6. Quantity change 24 → 30 (scenario A) — recording c01");
    const c01 = await speak(A, idA, "c01");
    check(c01.data?.status === "clarification_required" && c01.data.candidates?.[0]?.label === "Colgate 100g", `c01 "${stored.byId.c01.transcript}" → "Did you mean Colgate 100g?"`);
    const proposal = await choose(A, idA, c01);
    const vc = proposal.data?.proposal?.valueCheck;
    check(vc?.before === "24" && vc?.value === "30" && vc?.mustRetype === true, "proposal shows 24 → 30 and the number must be typed", JSON.stringify(vc));
    const op = proposal.data.proposal.ops[0];
    check(op.op === "set_row_field" && op.rowId === line(before, "Raju General Store", "Colgate 100g")!.id, "resolved to Raju General Store's Colgate 100g row", op.rowId);
    const [pRow] = await db`select status, value_check, transcription_id from proposals where id = ${proposal.data.proposal.id}`;
    check(pRow.status === "pending" && Boolean(pRow.transcription_id), "proposals row pending, linked to the stored transcription");
    check(same(await persisted(idA), before), "database unchanged before confirmation");
    const bare = await timed("POST confirm proposal", () => routes.confirm.POST(req(A.token, {}), p({ id: idA, proposalId: proposal.data.proposal.id })));
    const wrong = await timed("POST confirm proposal", () => routes.confirm.POST(req(A.token, { confirmedValue: "34" }), p({ id: idA, proposalId: proposal.data.proposal.id })));
    check(bare.error?.code === "CONFIRMATION_REQUIRED" && wrong.error?.code === "CONFIRMATION_REQUIRED", "confirm without the number, or with 34, is refused");
    check(same(await persisted(idA), before), "still unchanged");
    const auditBefore = (await auditOf(idA)).length;
    const applied = await timed("POST confirm proposal (write)", () => routes.confirm.POST(req(A.token, { confirmedValue: "30" }), p({ id: idA, proposalId: proposal.data.proposal.id })));
    check(applied.data?.status === "applied", "confirmed with 30 → applied");
    const after = await persisted(idA);
    const changed = after.rows.filter((r) => !same(r, before.rows.find((x) => x.id === r.id)));
    check(changed.length === 1 && changed[0].product === "Colgate 100g" && changed[0].retailer === "Raju General Store" && changed[0].quantity === 30, "exactly one row changed: Raju General Store / Colgate 100g 24 → 30", `revision ${before.revision} → ${after.revision}`);
    const newAudit = (await auditOf(idA)).slice(auditBefore);
    const setRow = newAudit.find((e) => e.action === "set_row_field");
    check(Boolean(setRow) && setRow!.via === "voice" && setRow!.actor === A.userId, "audit: set_row_field via voice by synthetic user A", JSON.stringify(setRow?.after));
    const auditRead = await timed("GET audit", () => routes.audit.GET(req(A.token), p({ id: idA })));
    check(auditRead.ok, "the audit route returns the events to user A");

    console.log("7. Duplicate requests (scenario D)");
    const again = await timed("POST confirm proposal", () => routes.confirm.POST(req(A.token, { confirmedValue: "30" }), p({ id: idA, proposalId: proposal.data.proposal.id })));
    check(again.data?.alreadyDecided === true && (await persisted(idA)).revision === after.revision, "repeating the confirmation is a no-op (alreadyDecided, same revision)");
    check((await auditOf(idA)).filter((e) => e.action === "set_row_field").length === 1, "still one set_row_field audit row");

    console.log("8. Retailer and organisation isolation (scenario E)");
    const other = await typed(A, idA, "Change Colgate quantity to 31 for Annapurna Stores");
    check(other.data?.status === "clarification_required" && !other.data.clarificationId && same(await persisted(idA), after), "Colgate for Annapurna Stores: not applied to Raju's line, nothing to answer, database unchanged", other.data?.message);
    const bView = await view(B, idA);
    check(bView.status === 404, "user B cannot read org A's document through the API", `${bView.status} ${bView.error?.code}`);
    const bCmd = await typed(B, idA, "Change Colgate quantity to 99 for Raju General Store");
    const bConfirm = await timed("POST confirm proposal", () => routes.confirm.POST(req(B.token, { confirmedValue: "30" }), p({ id: idA, proposalId: proposal.data.proposal.id })));
    check(bCmd.status === 404 && bConfirm.status === 404 && same(await persisted(idA), after), "user B cannot command or confirm on org A's document; unchanged", `${bCmd.status}/${bConfirm.status}`);
    const anon = await timed("GET batch", () => routes.batch.GET(req(null), p({ id: idA })));
    check(anon.status === 401, "no session → 401", anon.error?.code);
    const forged = await timed("GET batch", () => routes.batch.GET(req(`${A.token.slice(0, -4)}AAAA`), p({ id: idA })));
    check(forged.status === 401, "tampered token → 401", forged.error?.code);
    // Row Level Security, directly through Supabase's API with each user's own token and the publishable key.
    const rlsA = await A.client.from("batches").select("id, org_id");
    const rlsB = await B.client.from("batches").select("id, org_id");
    const anonClient = createClient(config.url, config.publishableKey, { auth: { persistSession: false } });
    const rlsAnon = await anonClient.from("batches").select("id");
    check(!rlsA.error && rlsA.data!.some((b) => b.id === idA) && !rlsA.data!.some((b) => b.id === idB), "RLS: user A reads only org A's batches", `${rlsA.data?.length} row(s)`);
    check(!rlsB.error && !rlsB.data!.some((b) => b.id === idA), "RLS: user B cannot read org A's batches", `${rlsB.data?.length} row(s)`);
    check(Boolean(rlsAnon.error) || rlsAnon.data!.length === 0, "RLS: the publishable key alone reads nothing", rlsAnon.error?.code ?? `${rlsAnon.data?.length} rows`);
    const rlsWrite = await A.client.from("batches").update({ revision: 999 }).eq("id", idA).select("id");
    check(Boolean(rlsWrite.error) || rlsWrite.data!.length === 0, "a signed-in user cannot write through Supabase's API (writes only via the server)", rlsWrite.error?.code ?? "0 rows");
    const rlsAudit = await B.client.from("audit_events").select("id").eq("batch_id", idA);
    check(!rlsAudit.error && rlsAudit.data!.length === 0, "RLS: user B reads none of org A's audit events");
    check(same(await persisted(idA), after), "database unchanged by the isolation attempts");

    console.log("9. Delivery instruction (scenario G) — typed, via the existing update_retailer action");
    const dBefore = (await persisted(idA)).delivery;
    const delivery = await typed(A, idA, "Raju General Store ke liye kal delivery rakhna");
    check(delivery.data?.status === "proposal_created", "proposal", delivery.data?.proposal?.preview?.summary);
    check(same((await persisted(idA)).delivery, dBefore), "not saved before confirmation", JSON.stringify(dBefore));
    await timed("POST confirm proposal (write)", () => routes.confirm.POST(req(A.token, {}), p({ id: idA, proposalId: delivery.data.proposal.id })));
    const dAfter = (await persisted(idA)).delivery;
    check(dAfter["Raju General Store"] === "kal delivery rakhna" && dAfter["Annapurna Stores"] === dBefore["Annapurna Stores"] && dAfter["New Bharat Kirana"] === dBefore["New Bharat Kirana"], "saved for Raju General Store only", JSON.stringify(dAfter));
    check((await auditOf(idA)).some((e) => e.action === "set_group_field"), "audit: set_group_field");

    console.log("10. Retailer-specific draft orders (scenario F) — approval twice");
    const rev = (await persisted(idA)).revision;
    const stale = await timed("POST approve", () => routes.approve.POST(req(A.token, { revision: rev - 1 }), p({ id: idA })));
    check(!stale.ok && (await count("draft_orders", idA)) === 0, "approving an out-of-date view is refused; no orders", stale.error?.code);
    check((await count("draft_orders", idA)) === 0, "no order exists before approval");
    const approved = await timed("POST approve (write orders)", () => routes.approve.POST(req(A.token, { revision: rev }), p({ id: idA })));
    const approvedAgain = await timed("POST approve (write orders)", () => routes.approve.POST(req(A.token, { revision: rev }), p({ id: idA })));
    check(approved.ok && approvedAgain.ok, "approved; the repeated approval is accepted without creating anything");
    const orders = await db`select o.id, o.party_name, count(l.*)::int as lines, json_agg(json_build_object('item', l.item_name, 'qty', l.qnty, 'unit', l.unit) order by l.s_no) as items from draft_orders o join draft_order_lines l on l.order_id = o.id where o.batch_id = ${idA} group by o.id, o.party_name order by o.party_name`;
    for (const o of orders) console.log(`     order ${String(o.id).slice(0, 8)} ${o.party_name}: ${(o.items as any[]).map((i) => `${i.item} ${i.qty} ${i.unit}`).join("; ")}`);
    check(orders.length === 3 && new Set(orders.map((o) => o.party_name)).size === 3, "3 draft orders, one per retailer (not 6)");
    const rajuOrder = orders.find((o) => o.party_name === "Raju General Store");
    check((rajuOrder?.items as any[] | undefined)?.some((i) => i.item === "Colgate 100g" && Number(i.qty) === 30) ?? false, "Raju's order has Colgate 100g 30");
    check(orders.every((o) => o.party_name === "Raju General Store" || !(o.items as any[]).some((i) => i.item === "Colgate 100g")), "no Colgate line in the other retailers' orders");
    const orderView = await timed("GET order", () => routes.order.GET(req(A.token), p({ orderId: String(rajuOrder!.id) })));
    const orderAsB = await timed("GET order", () => routes.order.GET(req(B.token), p({ orderId: String(rajuOrder!.id) })));
    check(orderView.ok && orderAsB.status === 404, "user A reads the order; user B gets 404", `${orderAsB.status}`);
    const lateCmd = await typed(A, idA, "Change Dettol quantity to 9 for Raju General Store");
    check(!lateCmd.ok || lateCmd.data?.status !== "proposal_created", "commands are refused once the document is approved", lateCmd.error?.code ?? lateCmd.data?.status);

    console.log("11. Org B's own document is untouched");
    const bState = await persisted(idB);
    check(bState.status === "in_review" && line(bState, "Raju General Store", "Colgate 100g")?.quantity === 24 && (await count("draft_orders", idB)) === 0, "org B: Colgate 100g still 24, in review, no orders");

    console.log("12. Timings (ms; medians, n in brackets; database = Supabase Postgres in ap-south region over the internet)");
    const pings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      await db`select 1`;
      pings.push(performance.now() - t0);
    }
    const interp: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      await new RuleBasedInterpreter().interpret(stored.byId.c01.transcript, { retailers: ["Raju General Store", "Annapurna Stores", "New Bharat Kirana"], products: [] });
      interp.push(performance.now() - t0);
    }
    console.log(`     database round trip (select 1): ${round(median(pings))} [10]`);
    console.log(`     rule interpreter alone (c01 transcript): ${round(median(interp) * 1000) / 1000} [50]`);
    console.log(`     transcription (Gnani, recorded in the stored run, not re-measured): ${Object.values(stored.byId).map((s) => s.recordedLatencyMs).join(" / ")}`);
    for (const [k, v] of Object.entries(timings)) console.log(`     ${k}: ${round(median(v))} [${v.length}]`);
    console.log(`Replay calls: ${replay.calls} · Gnani requests: 0 · Gemini requests: 0`);
    console.log(`Synthetic records: org A batch ${idA}, org B batch ${idB}`);
  } finally {
    await db.end();
  }
  console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
  return failures ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("supabase:workflow failed:", (e as Error).message.split("\n")[0].slice(0, 300));
    process.exit(1);
  },
);
