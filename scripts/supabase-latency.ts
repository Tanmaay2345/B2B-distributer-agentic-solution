/**
 * Measures database round trips and time per operation against the Supabase project in .env.local
 * (OPEN-Q54), on the SYNTHETIC TEST organisation B only:
 *
 *   npm run supabase:latency -- --allow-write [--rounds 3] [--pooler <host>]
 *
 * Operations, through the real service on PostgresRepository: open a document (view), a typed command →
 * proposal, reject it, and a change that is applied and then put back (Dettol Soap 75g 1 → 2 → 1, so the
 * synthetic data ends as it started). Counts every SQL statement sent. `--pooler <host>` connects through
 * Supabase's connection pooler at that host instead of the direct database host (same credentials,
 * user `postgres.<project ref>`); nothing is written to .env.local. Never prints a secret.
 */
import postgres from "postgres";
import { LocalDocumentStorage } from "@/server/adapters/local";
import { PostgresRepository } from "@/server/adapters/postgres";
import { supabaseConfig } from "@/server/container";
import { SyntheticExtractor } from "@/server/extractors/synthetic";
import { BatchService } from "@/server/service";
import { RuleBasedInterpreter } from "@/server/voice/offline";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main(): Promise<number> {
  if (!process.argv.includes("--allow-write")) {
    console.error("Creates and decides proposals on the SYNTHETIC TEST organisation B's document. Re-run with --allow-write.");
    return 2;
  }
  const rounds = Number(arg("--rounds") ?? 3);
  const config = supabaseConfig();
  const ref = new URL(config.url).host.split(".")[0];
  let url = config.databaseUrl;
  const pooler = arg("--pooler");
  if (pooler) {
    const u = new URL(url);
    u.hostname = pooler;
    u.port = "5432"; // session mode
    if (!u.username.includes(".")) u.username = `${u.username}.${ref}`;
    url = u.toString();
  }
  let queries = 0;
  const sql = postgres(url, { max: 5, prepare: false, idle_timeout: 20, connect_timeout: 15, onnotice: () => {}, debug: () => void queries++ });
  const repo = new PostgresRepository(sql);
  try {
    const t0 = performance.now();
    await sql`select 1`;
    const connectMs = performance.now() - t0;
    const pings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      await sql`select 1`;
      pings.push(performance.now() - t);
    }
    const actor = await repo.syntheticMember("kirana-synthetic-b@example.com");
    if (!actor) throw new Error("synthetic user B not found (npm run supabase:synthetic-accounts)");
    const [b] = await sql`select id from batches where org_id = ${actor.orgId}::uuid and status = 'in_review' order by created_at desc limit 1`;
    if (!b) throw new Error("org B has no document in review");
    const id = String(b.id);
    const svc = new BatchService({ repo, storage: new LocalDocumentStorage("/nonexistent"), extractor: new SyntheticExtractor(), interpreter: new RuleBasedInterpreter() }).forActor(actor);

    const results: Record<string, { ms: number[]; q: number[] }> = {};
    const step = async <T>(label: string, f: () => Promise<T>): Promise<T> => {
      queries = 0;
      const t = performance.now();
      const r = await f();
      const entry = (results[label] ??= { ms: [], q: [] });
      entry.ms.push(performance.now() - t);
      entry.q.push(queries);
      return r;
    };
    const proposalOf = (o: Awaited<ReturnType<typeof svc.interpretCommand>>) => {
      if (o.status !== "proposal_created") throw new Error(`expected a proposal, got ${o.status}`);
      return o.proposal;
    };
    for (let i = 0; i < rounds; i++) {
      await step("open document (view)", () => svc.view(id));
      const p = proposalOf(await step("typed command → proposal", () => svc.interpretCommand(id, { text: "Change Dettol quantity to 2 for Raju General Store" })));
      await step("reject proposal", () => svc.rejectProposal(id, p.id));
      const up = proposalOf(await step("typed command → proposal", () => svc.interpretCommand(id, { text: "Change Dettol quantity to 2 for Raju General Store" })));
      await step("confirm proposal (write)", () => svc.confirmProposal(id, up.id, { confirmedValue: "2" }));
      const back = proposalOf(await step("typed command → proposal", () => svc.interpretCommand(id, { text: "Change Dettol quantity to 1 for Raju General Store" })));
      await step("confirm proposal (write)", () => svc.confirmProposal(id, back.id, { confirmedValue: "1" }));
    }
    const [dettol] = await sql`select r->'quantity'->>'value' as q from batches, jsonb_array_elements(review->'rows') r where id = ${id}::uuid and r->'productName'->>'value' = 'Dettol Soap 75g'`;
    console.log(`connection: ${pooler ? `pooler ${pooler}:5432 (session mode)` : "direct database host"} · project ${ref}`);
    console.log(`  first connection + query ${Math.round(connectMs)} ms; then select 1 median ${Math.round(median(pings))} ms (n=10)`);
    for (const [label, r] of Object.entries(results)) console.log(`  ${label}: ${Math.round(median(r.ms))} ms median, ${median(r.q)} statements (n=${r.ms.length})`);
    console.log(`  Dettol Soap 75g back to ${dettol?.q} (synthetic data unchanged overall)`);
    return 0;
  } finally {
    await repo.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("supabase:latency failed:", (e as Error).message.split("\n")[0].slice(0, 200));
    process.exit(1);
  },
);
