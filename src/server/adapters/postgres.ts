import postgres from "postgres";
import { SYNTHETIC_ORG_PREFIX } from "../synthetic-session";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import { isActiveTask, type AgentTask } from "@/domain/agent";
import type { ExtractionRecord } from "@/domain/extraction";
import { claimed, completed, nextSteps, type DocumentJob, type JobStep, type RunnerTick, type StepCompletion } from "@/domain/jobs";
import type { Catalogue, LiveDraft, LivePlan } from "@/domain/live-drafts";
import type { AuditEvent, Batch, EditLogEntry, OrderDraft, OrderLine } from "@/domain/types";
import type { BatchRepository, BatchVersion, BatchWriteExtras } from "../ports";
import { decideDemoPass, decideProviderCall, decideReservation, usageDays, type DemoPassDecision, type DemoPassRequest, type ProviderUsage, type ReadingAttempt, type ReservationDecision, type ReservationOutcome, type ReservationRequest, type UsageDay, type VoiceKind, type VoiceReservationRequest } from "@/domain/reading-quota";
import type { ProviderCallRequest, ProviderTokens } from "../ports";

/** Advisory lock id for reading reservations (any fixed number: only this code takes it). */
const READING_QUOTA_LOCK = 8_400_001;
const VOICE_QUOTA_LOCK = 8_400_002;

/**
 * Supabase PostgreSQL persistence (D-042, schema: supabase/migrations). Same contract as
 * the local JSON store, with the atomic steps done in real transactions:
 *   - saveBatch: the batch update is conditional on its stored revision/status/updatedAt
 *     and is written together with its edits, audit events, orders, approval, extraction
 *     and proposal — or not at all;
 *   - unique constraints back the retry protections (one active copy of a file per
 *     organisation, one approval per document, one draft per retailer, one proposal per
 *     requestId), so even racing duplicates cannot both be stored.
 * Runs on the server only, with DATABASE_URL (never sent to the browser).
 */

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;
type Q = Sql | Tx;
type Row = Record<string, unknown>;

/** Returned from inside a transaction to roll it back and report "not saved". */
class Refused extends Error {}

const iso = (v: unknown): string => (v instanceof Date ? v : new Date(String(v))).toISOString();
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));
const num = (v: unknown): number | null => (v == null ? null : Number(v));
const UNIQUE_VIOLATION = "23505";

/**
 * Prepared statements save a round trip per query once a statement has run on a connection (OPEN-Q54:
 * without them postgres.js first asks the server to describe every parameterised query — two round trips,
 * ≈300 ms each to Supabase from here). They cannot be used behind Supabase's transaction pooler (port 6543),
 * so they are off there; direct connections and the session pooler (5432) keep them.
 */
export function usePreparedStatements(url: string): boolean {
  try {
    return new URL(url).port !== "6543";
  } catch {
    return false; // unparseable URL: the safe choice
  }
}

export interface MembershipDirectory {
  /** The organisation (distributor account) a user belongs to, or null if none. */
  orgForUser(userId: string): Promise<string | null>;
}

export class PostgresRepository implements BatchRepository, MembershipDirectory {
  constructor(private sql: Sql) {}

  static connect(url: string, options: { max?: number } = {}): PostgresRepository {
    return new PostgresRepository(postgres(url, { max: options.max ?? 5, prepare: usePreparedStatements(url), idle_timeout: 20, connect_timeout: 10, onnotice: () => {} }));
  }

  close(): Promise<void> {
    return this.sql.end({ timeout: 5 });
  }

  private json(q: Q, v: unknown) {
    return v === undefined || v === null ? null : q.json(v as postgres.JSONValue);
  }

  // -------------------------------------------------------------------------
  // Membership

  async orgForUser(userId: string): Promise<string | null> {
    const rows = await this.sql`select org_id from memberships where user_id = ${userId}::uuid limit 1`;
    return rows.length ? String(rows[0].org_id) : null;
  }

  /** Local test session (D-053): only a member of an organisation named "SYNTHETIC TEST …". */
  async syntheticMember(email: string): Promise<{ userId: string; orgId: string } | null> {
    const rows = await this.sql`
      select m.user_id, m.org_id from auth.users u
      join memberships m on m.user_id = u.id
      join organizations o on o.id = m.org_id
      where u.email = ${email} and o.name like ${SYNTHETIC_ORG_PREFIX + " %"}
      limit 1`;
    return rows.length ? { userId: String(rows[0].user_id), orgId: String(rows[0].org_id) } : null;
  }

  // -------------------------------------------------------------------------
  // Batches

  /**
   * Batches with their edit log and approval in ONE statement (OPEN-Q54: each round trip to Supabase
   * costs ≈150 ms or more, so the three separate reads per load were the largest cost of every operation).
   */
  private selectBatches(where: postgres.PendingQuery<Row[]>, tail: postgres.PendingQuery<Row[]> = this.sql``, edits = true) {
    return this.sql<Row[]>`
      select b.*,
        ${edits ? this.sql`coalesce((select json_agg(e order by e.seq) from batch_edits e where e.batch_id = b.id), '[]'::json)` : this.sql`'[]'::json`} as edits_json,
        (select row_to_json(a) from approvals a where a.batch_id = b.id) as approval_json
      from batches b where ${where} ${tail}`;
  }

  private toBatch(r: Row): Batch {
    const edits = (r.edits_json as Row[]).map((e) => {
      const entry: EditLogEntry = { at: iso(e.at), revision: Number(e.revision), summary: String(e.summary) };
      if (e.action != null) entry.action = String(e.action);
      if (e.kind != null) entry.kind = e.kind as EditLogEntry["kind"];
      if (e.change != null) entry.change = e.change as EditLogEntry["change"];
      if (e.structural != null) entry.structural = e.structural as EditLogEntry["structural"];
      return entry;
    });
    const a = r.approval_json as Row | null;
    const batch: Batch = {
      id: String(r.id),
      orgId: String(r.org_id),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
      status: r.status as Batch["status"],
      document: {
        storageKey: String(r.storage_key),
        originalName: String(r.original_name),
        mimeType: r.mime_type as Batch["document"]["mimeType"],
        sizeBytes: Number(r.size_bytes),
        sha256: String(r.sha256),
      },
      extraction: (r.extraction as Batch["extraction"]) ?? null,
      review: (r.review as Batch["review"]) ?? null,
      revision: Number(r.revision),
      edits,
      population: a ? { revision: Number(a.revision), populatedAt: iso(a.approved_at), orderIds: (a.order_ids as string[]).map(String) } : null,
    };
    if (r.created_by != null) batch.createdBy = String(r.created_by);
    return batch;
  }

  async getBatch(id: string): Promise<Batch | null> {
    const rows = await this.selectBatches(this.sql`b.id = ${id}::uuid`).catch(invalidIdAsEmpty);
    return rows.length ? this.toBatch(rows[0]) : null;
  }

  async listBatches(orgId: string, options: { edits?: boolean } = {}): Promise<Batch[]> {
    const rows = await this.selectBatches(this.sql`b.org_id = ${orgId}::uuid`, this.sql`order by b.created_at desc`, options.edits !== false);
    return rows.map((r) => this.toBatch(r));
  }

  async findActiveBySha256(sha256: string, orgId: string): Promise<Batch | null> {
    const rows = await this.selectBatches(this.sql`b.org_id = ${orgId}::uuid and b.sha256 = ${sha256} and b.status <> 'cancelled'`, this.sql`limit 1`);
    return rows.length ? this.toBatch(rows[0]) : null;
  }

  async saveBatch(batch: Batch, expected: BatchVersion | null, extras: BatchWriteExtras = {}): Promise<boolean> {
    if (!batch.orgId) throw new Error("A batch must have an organisation before it is stored.");
    try {
      return await this.sql.begin(async (tx) => {
        const d = batch.document;
        if (expected === null) {
          // Any unique conflict (same id, or the same file already active in this organisation) = not saved.
          const inserted = await tx`
            insert into batches (id, org_id, created_by, created_at, updated_at, status, revision, storage_key, original_name, mime_type, size_bytes, sha256, extraction, review)
            values (${batch.id}::uuid, ${batch.orgId!}::uuid, ${batch.createdBy ?? null}::uuid, ${batch.createdAt}, ${batch.updatedAt}, ${batch.status}, ${batch.revision},
                    ${d.storageKey}, ${d.originalName}, ${d.mimeType}, ${d.sizeBytes}, ${d.sha256}, ${this.json(tx, batch.extraction)}, ${this.json(tx, batch.review)})
            on conflict do nothing
            returning id`;
          if (!inserted.length) throw new Refused();
        } else {
          const updated = await tx`
            update batches set
              status = ${batch.status}, revision = ${batch.revision}, updated_at = ${batch.updatedAt},
              extraction = ${this.json(tx, batch.extraction)}, review = ${this.json(tx, batch.review)}
            where id = ${batch.id}::uuid and revision = ${expected.revision} and status = ${expected.status} and updated_at = ${expected.updatedAt}
            returning id`;
          if (!updated.length) throw new Refused();
        }

        await this.appendEdits(tx, batch);
        if (batch.population) await this.recordApproval(tx, batch);
        for (const o of extras.orders ?? []) await this.insertOrder(tx, o);
        if (extras.extraction) await this.insertExtraction(tx, extras.extraction);
        if (extras.liveDrafts) await this.writeLivePlan(tx, extras.liveDrafts);
        if (extras.proposal) {
          const ok = await this.writeProposal(tx, extras.proposal, extras.proposalExpectedStatus);
          if (!ok) throw new Refused();
        }
        await this.insertEvents(tx, extras.events ?? []);
        return true;
      });
    } catch (e) {
      if (e instanceof Refused) return false;
      if (isUniqueViolation(e)) return false; // a racing duplicate won (approval, order, request id)
      throw e;
    }
  }

  /** batch.edits is append-only: store the entries not stored yet, refuse anything else. */
  private async appendEdits(tx: Tx, batch: Batch) {
    const [{ n }] = await tx`select count(*)::int as n from batch_edits where batch_id = ${batch.id}::uuid`;
    const stored = Number(n);
    if (batch.edits.length < stored) throw new Error(`Edit log of batch ${batch.id} would shrink (${stored} → ${batch.edits.length}); it is append-only.`);
    for (let seq = stored; seq < batch.edits.length; seq++) {
      const e = batch.edits[seq];
      await tx`
        insert into batch_edits (batch_id, seq, org_id, at, revision, kind, action, summary, change, structural)
        values (${batch.id}::uuid, ${seq}, ${batch.orgId!}::uuid, ${e.at}, ${e.revision}, ${e.kind ?? null}, ${e.action ?? null}, ${e.summary},
                ${this.json(tx, e.change)}, ${this.json(tx, e.structural)})`;
    }
  }

  private async recordApproval(tx: Tx, batch: Batch) {
    const p = batch.population!;
    const existing = await tx`select revision from approvals where batch_id = ${batch.id}::uuid`;
    if (existing.length) {
      if (Number(existing[0].revision) !== p.revision) throw new Refused(); // a document is approved once
      return;
    }
    await tx`
      insert into approvals (batch_id, org_id, revision, approved_at, order_ids)
      values (${batch.id}::uuid, ${batch.orgId!}::uuid, ${p.revision}, ${p.populatedAt}, ${p.orderIds}::uuid[])`;
  }

  // -------------------------------------------------------------------------
  // Orders

  private async insertOrder(tx: Tx, o: OrderDraft) {
    const h = o.header;
    await tx`
      insert into draft_orders (id, org_id, batch_id, batch_revision, retailer_group_id, created_at, status, legacy_status, id_code, party_name, voucher_date, bill_no, narration, source, header_corrections)
      values (${o.id}::uuid, ${o.orgId!}::uuid, ${o.batchId}::uuid, ${o.batchRevision}, ${o.retailerGroupId}, ${o.createdAt}, ${o.status}, ${o.legacyStatus},
              ${h.idCode}, ${h.partyName}, ${h.voucherDate}::date, ${h.billNo}, ${h.narration}, ${tx.json(o.source as unknown as postgres.JSONValue)}, ${tx.json(o.headerCorrections as postgres.JSONValue)})`;
    for (const l of o.lines) {
      await tx`
        insert into draft_order_lines (order_id, s_no, org_id, source_row_id, i_code, item_name, qnty, unit, rate, sc_pct, dsc_pct, slip_discount_text, provenance, corrections)
        values (${o.id}::uuid, ${l.sNo}, ${o.orgId!}::uuid, ${l.sourceRowId}, ${l.iCode}, ${l.itemName}, ${l.qnty}, ${l.unit}, ${l.rate}, ${l.scPct}, ${l.dscPct},
                ${l.slipDiscountText}, ${tx.json(l.provenance as postgres.JSONValue)}, ${tx.json(l.corrections as postgres.JSONValue)})`;
    }
  }

  // -------------------------------------------------------------------------
  // Drafts saved at validation (D-120): the Persistence Service's writes, inside the document's own transaction.

  private async writeLivePlan(tx: Tx, plan: LivePlan) {
    const at = plan.drafts[0]?.createdAt ?? new Date().toISOString();
    // Records first: created once per (organisation, name) — a repeated save reuses them.
    for (const r of plan.retailers) {
      await tx`
        insert into retailers (id, org_id, name, name_key, status, first_batch_id, created_at, updated_at)
        values (${r.id}::uuid, ${plan.orgId}::uuid, ${r.name}, ${r.nameKey}, 'unconfirmed', ${plan.batchId}::uuid, ${at}, ${at})
        on conflict (org_id, name_key) do update set updated_at = excluded.updated_at`;
    }
    for (const p of plan.products) {
      await tx`
        insert into products (id, org_id, name, name_key, unit, status, first_batch_id, created_at, updated_at)
        values (${p.id}::uuid, ${plan.orgId}::uuid, ${p.name}, ${p.nameKey}, ${p.unit ?? null}, 'unconfirmed', ${plan.batchId}::uuid, ${at}, ${at})
        on conflict (org_id, name_key) do update set updated_at = excluded.updated_at`;
    }
    const ids = plan.drafts.map((d) => d.id);
    // Drafts of this document that are no longer in its review (a section removed, the document cancelled) go, unless approved.
    await tx`delete from draft_orders where batch_id = ${plan.batchId}::uuid and review_state <> 'approved' and not (id = any(${ids}::uuid[]))`;
    for (const d of plan.drafts) {
      const h = d.header;
      const written = await tx`
        insert into draft_orders (id, org_id, batch_id, batch_revision, retailer_group_id, created_at, status, legacy_status, id_code, party_name, voucher_date, bill_no, narration,
                                  source, header_corrections, retailer_id, review_state, based_on_revision)
        values (${d.id}::uuid, ${plan.orgId}::uuid, ${d.batchId}::uuid, ${d.batchRevision}, ${d.retailerGroupId}, ${d.createdAt}, 'draft', 'not_entered', null, ${h.partyName},
                ${h.voucherDate}::date, ${h.billNo}, ${h.narration}, ${tx.json(d.source as unknown as postgres.JSONValue)}, ${tx.json(d.headerCorrections as postgres.JSONValue)},
                ${d.retailerId}, ${d.reviewState}, ${d.basedOnRevision})
        on conflict (id) do update set
          batch_revision = excluded.batch_revision, party_name = excluded.party_name, voucher_date = excluded.voucher_date, narration = excluded.narration,
          source = excluded.source, header_corrections = excluded.header_corrections, retailer_id = excluded.retailer_id,
          review_state = excluded.review_state, based_on_revision = excluded.based_on_revision
        where draft_orders.review_state <> 'approved'
        returning id`;
      if (!written.length) continue; // already approved: kept exactly as approved
      await tx`delete from draft_order_lines where order_id = ${d.id}::uuid`;
      for (const l of d.lines) {
        await tx`
          insert into draft_order_lines (order_id, s_no, org_id, source_row_id, i_code, item_name, qnty, unit, rate, sc_pct, dsc_pct, slip_discount_text, provenance, corrections, product_id, match_state)
          values (${d.id}::uuid, ${l.sNo}, ${plan.orgId}::uuid, ${l.sourceRowId}, null, ${l.itemName}, ${l.qnty}, ${l.unit}, ${l.rate}, ${l.scPct}, ${l.dscPct}, ${l.slipDiscountText},
                  ${tx.json(l.provenance as postgres.JSONValue)}, ${tx.json(l.corrections as postgres.JSONValue)}, ${l.productId}, ${l.matchState})`;
      }
    }
    if (plan.approve) {
      const retailerIds = plan.drafts.map((d) => d.retailerId).filter((x): x is string => Boolean(x));
      const productIds = plan.drafts.flatMap((d) => d.lines.map((l) => l.productId)).filter((x): x is string => Boolean(x));
      await tx`update retailers set status = 'active', updated_at = ${at} where org_id = ${plan.orgId}::uuid and id = any(${retailerIds}::uuid[]) and status = 'unconfirmed'`;
      await tx`update products set status = 'active', updated_at = ${at} where org_id = ${plan.orgId}::uuid and id = any(${productIds}::uuid[]) and status = 'unconfirmed'`;
    }
  }

  async getCatalogue(orgId: string): Promise<Catalogue> {
    const [retailers, products, ra, pa] = await Promise.all([
      this.sql`select id, name, name_key, status from retailers where org_id = ${orgId}::uuid`,
      this.sql`select id, name, name_key, status, unit from products where org_id = ${orgId}::uuid`,
      this.sql`select alias_key, retailer_id from retailer_aliases where org_id = ${orgId}::uuid`,
      this.sql`select alias_key, product_id from product_aliases where org_id = ${orgId}::uuid`,
    ]).catch((e) => {
      if (invalidIdAsEmpty(e)) return [[], [], [], []] as Row[][];
      throw e;
    });
    return {
      retailers: retailers.map((r) => ({ id: String(r.id), name: String(r.name), nameKey: String(r.name_key), status: r.status as "unconfirmed" | "active" })),
      products: products.map((r) => ({ id: String(r.id), name: String(r.name), nameKey: String(r.name_key), status: r.status as "unconfirmed" | "active", unit: (r.unit as string | null) ?? null })),
      retailerAliases: Object.fromEntries(ra.map((r) => [String(r.alias_key), String(r.retailer_id)])),
      productAliases: Object.fromEntries(pa.map((r) => [String(r.alias_key), String(r.product_id)])),
    };
  }

  async listRetailerRecords(orgId: string) {
    const rows = await this.sql`select id, name, name_key, status, created_at, updated_at from retailers where org_id = ${orgId}::uuid order by updated_at desc`.catch(invalidIdAsEmpty);
    return rows.map((r) => ({ id: String(r.id), name: String(r.name), nameKey: String(r.name_key), status: r.status as "unconfirmed" | "active", createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) }));
  }

  async listLiveDrafts(orgId: string, filter: { batchId?: string } = {}): Promise<LiveDraft[]> {
    const rows = await this.sql`
      select *, voucher_date::text as voucher_date_text from draft_orders
      where org_id = ${orgId}::uuid and review_state is not null ${filter.batchId ? this.sql`and batch_id = ${filter.batchId}::uuid` : this.sql``}
      order by created_at desc, retailer_group_id`.catch(invalidIdAsEmpty);
    if (!rows.length) return [];
    const ids = rows.map((r) => String(r.id));
    const lines = await this.sql`select * from draft_order_lines where order_id = any(${ids}::uuid[]) order by order_id, s_no`;
    return rows.map((r) => ({
      id: String(r.id),
      orgId: String(r.org_id),
      batchId: String(r.batch_id),
      batchRevision: Number(r.batch_revision),
      basedOnRevision: r.based_on_revision == null ? Number(r.batch_revision) : Number(r.based_on_revision),
      retailerGroupId: String(r.retailer_group_id),
      createdAt: iso(r.created_at),
      source: r.source as LiveDraft["source"],
      status: "draft" as const,
      legacyStatus: "not_entered" as const,
      reviewState: r.review_state as LiveDraft["reviewState"],
      retailerId: (r.retailer_id as string | null) ?? null,
      header: { idCode: null, partyName: (r.party_name as string | null) ?? null, voucherDate: String(r.voucher_date_text), billNo: (r.bill_no as string | null) ?? null, narration: (r.narration as string | null) ?? null },
      headerCorrections: r.header_corrections as LiveDraft["headerCorrections"],
      lines: lines
        .filter((l) => String(l.order_id) === String(r.id))
        .map((l) => ({
          sNo: Number(l.s_no),
          sourceRowId: String(l.source_row_id),
          iCode: null,
          itemName: (l.item_name as string | null) ?? null,
          qnty: l.qnty == null ? null : Number(l.qnty),
          unit: (l.unit as string | null) ?? null,
          rate: num(l.rate),
          scPct: num(l.sc_pct),
          dscPct: num(l.dsc_pct),
          slipDiscountText: (l.slip_discount_text as string | null) ?? null,
          provenance: l.provenance as LiveDraft["lines"][number]["provenance"],
          corrections: l.corrections as LiveDraft["lines"][number]["corrections"],
          productId: (l.product_id as string | null) ?? null,
          matchState: l.match_state as LiveDraft["lines"][number]["matchState"],
        })),
    }));
  }

  private async hydrateOrders(rows: Row[]): Promise<OrderDraft[]> {
    if (!rows.length) return [];
    const ids = rows.map((r) => String(r.id));
    const lines = await this.sql`select * from draft_order_lines where order_id = any(${ids}::uuid[]) order by order_id, s_no`;
    const linesOf = new Map<string, OrderLine[]>();
    for (const l of lines) {
      const list = linesOf.get(String(l.order_id)) ?? [];
      list.push({
        sNo: Number(l.s_no),
        sourceRowId: String(l.source_row_id),
        iCode: (l.i_code as string | null) ?? null,
        itemName: String(l.item_name),
        qnty: Number(l.qnty),
        unit: String(l.unit),
        rate: num(l.rate),
        scPct: num(l.sc_pct),
        dscPct: num(l.dsc_pct),
        slipDiscountText: (l.slip_discount_text as string | null) ?? null,
        provenance: l.provenance as OrderLine["provenance"],
        corrections: l.corrections as OrderLine["corrections"],
      });
      linesOf.set(String(l.order_id), list);
    }
    return rows.map((r) => ({
      id: String(r.id),
      orgId: String(r.org_id),
      batchId: String(r.batch_id),
      batchRevision: Number(r.batch_revision),
      retailerGroupId: String(r.retailer_group_id),
      createdAt: iso(r.created_at),
      source: r.source as OrderDraft["source"],
      status: "draft",
      legacyStatus: "not_entered",
      header: {
        idCode: (r.id_code as string | null) ?? null,
        partyName: String(r.party_name),
        voucherDate: String(r.voucher_date_text),
        billNo: (r.bill_no as string | null) ?? null,
        narration: (r.narration as string | null) ?? null,
      },
      headerCorrections: r.header_corrections as OrderDraft["headerCorrections"],
      lines: linesOf.get(String(r.id)) ?? [],
    }));
  }

  async getOrders(ids: string[]): Promise<OrderDraft[]> {
    if (!ids.length) return [];
    const rows = await this.sql`select *, voucher_date::text as voucher_date_text from draft_orders where id = any(${ids}::uuid[])`.catch(invalidIdAsEmpty);
    const byId = new Map((await this.hydrateOrders(rows)).map((o) => [o.id, o]));
    return ids.map((id) => byId.get(id)).filter((o): o is OrderDraft => Boolean(o));
  }

  async getOrder(id: string): Promise<OrderDraft | null> {
    return (await this.getOrders([id]))[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Extractions

  private async insertExtraction(tx: Tx, x: ExtractionRecord) {
    await tx`
      insert into extractions (id, batch_id, org_id, provider, model, demo, created_at, output)
      values (${x.id}::uuid, ${x.batchId}::uuid, ${x.orgId}::uuid, ${x.provider}, ${x.model}, ${x.demo}, ${x.createdAt}, ${tx.json(x.output as unknown as postgres.JSONValue)})`;
  }

  async getExtraction(batchId: string): Promise<ExtractionRecord | null> {
    const rows = await this.sql`select * from extractions where batch_id = ${batchId}::uuid order by created_at desc limit 1`.catch(invalidIdAsEmpty);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      id: String(r.id),
      batchId: String(r.batch_id),
      orgId: String(r.org_id),
      provider: String(r.provider),
      model: (r.model as string | null) ?? null,
      demo: Boolean(r.demo),
      createdAt: iso(r.created_at),
      output: r.output as ExtractionRecord["output"],
    };
  }

  // -------------------------------------------------------------------------
  // Audit events (append-only)

  private async insertEvents(q: Q, events: AuditEvent[]) {
    for (const e of events) {
      await q`
        insert into audit_events (id, org_id, batch_id, at, actor_user_id, via, action, entity_type, entity_id, target, before, after, summary, revision, request_id, request_fingerprint, proposal_id)
        values (${e.id}::uuid, ${e.orgId}::uuid, ${taskLevel(e) ? null : e.batchId}::uuid, ${e.at}, ${e.actor.userId}, ${e.actor.via}, ${e.action}, ${e.entity.type}, ${e.entity.id}::uuid,
                ${this.json(q, e.target)}, ${this.json(q, e.before)}, ${this.json(q, e.after)}, ${e.summary}, ${e.revision}, ${e.requestId}, ${e.requestFingerprint ?? null}, ${e.proposalId}::uuid)`;
    }
  }

  private toEvent(r: Row): AuditEvent {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      at: iso(r.at),
      actor: { userId: String(r.actor_user_id), via: r.via as AuditEvent["actor"]["via"] },
      action: String(r.action),
      entity: { type: r.entity_type as AuditEvent["entity"]["type"], id: String(r.entity_id) },
      // Task-level agent events are stored without a document; in the app their batchId is the task id.
      batchId: String(r.batch_id ?? r.entity_id),
      target: (r.target as AuditEvent["target"]) ?? null,
      before: r.before ?? null,
      after: r.after ?? null,
      summary: String(r.summary),
      revision: num(r.revision),
      requestId: (r.request_id as string | null) ?? null,
      requestFingerprint: (r.request_fingerprint as string | null) ?? null,
      proposalId: r.proposal_id == null ? null : String(r.proposal_id),
    };
  }

  async countPaidUsageSince(orgId: string, since: string): Promise<{ readings: number; transcriptions: number }> {
    const [row] = await this.sql`
      select
        (select count(*) from batch_edits where org_id = ${orgId}::uuid and action = 'extraction_completed' and at >= ${since}::timestamptz)
        + (select count(*) from audit_events where org_id = ${orgId}::uuid and action = 'extraction_failed' and at >= ${since}::timestamptz)
        + (select count(*) from batches where org_id = ${orgId}::uuid and status = 'extracting') as readings,
        (select count(*) from transcriptions where org_id = ${orgId}::uuid and created_at >= ${since}::timestamptz) as transcriptions`;
    return { readings: Number(row.readings), transcriptions: Number(row.transcriptions) };
  }

  private async readingAttempts(sql: postgres.Sql | postgres.TransactionSql, now: Date): Promise<ReadingAttempt[]> {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const rows = await (sql as postgres.Sql)`
      select org_id, batch_id, client_key, network_key, status, reserved_at, lease_until from reading_reservations
      where reserved_at >= ${since}::timestamptz and status <> 'released'`;
    return rows.map((r) => ({
      orgId: String(r.org_id),
      batchId: String(r.batch_id),
      clientKey: String(r.client_key),
      networkKey: r.network_key === null ? null : String(r.network_key),
      status: r.status as ReadingAttempt["status"],
      reservedAt: new Date(r.reserved_at as string).toISOString(),
      leaseUntil: new Date(r.lease_until as string).toISOString(),
    }));
  }

  private async providerUsage(sql: postgres.Sql | postgres.TransactionSql, now: Date): Promise<ProviderUsage> {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const rows = await (sql as postgres.Sql)`select called_at, total_tokens from reading_provider_calls where called_at >= ${since}::timestamptz`;
    return { calls: rows.map((r) => new Date(r.called_at as string).getTime()), tokens: rows.reduce((n, r) => n + Number(r.total_tokens ?? 0), 0) };
  }

  /** D-085: under the same lock as reservations, so the cap on real requests cannot be raced. */
  async reserveProviderCall(call: ProviderCallRequest): Promise<ReservationDecision> {
    return (await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${READING_QUOTA_LOCK}::bigint)`;
      const decision = decideProviderCall(await this.providerUsage(tx, call.now), call.limits, call.now);
      if (decision.ok) await tx`insert into reading_provider_calls (id, reservation_id, attempt, called_at) values (${call.id}::uuid, ${call.reservationId}::uuid, ${call.attempt}, ${call.now.toISOString()}::timestamptz)`;
      return decision;
    })) as ReservationDecision;
  }

  async recordProviderUsage(callId: string, usage: ProviderTokens): Promise<void> {
    await this.sql`update reading_provider_calls set input_tokens = ${usage.inputTokens}, output_tokens = ${usage.outputTokens}, total_tokens = ${usage.totalTokens} where id = ${callId}::uuid`;
  }

  async recordReadingBlock(b: { day: string; scope: string; window: string; demo: boolean }): Promise<void> {
    await this.sql`
      insert into reading_blocks (day, scope, window_name, demo, blocked) values (${b.day}::date, ${b.scope}, ${b.window}, ${b.demo}, 1)
      on conflict (day, scope, window_name, demo) do update set blocked = reading_blocks.blocked + 1`;
  }

  async issueDemoPass(request: DemoPassRequest): Promise<DemoPassDecision> {
    const since = new Date(request.now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    return (await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${READING_QUOTA_LOCK}::bigint)`;
      const rows = await tx`select network_key, issued_at, nonce from demo_passes where issued_at >= ${since}::timestamptz or nonce = ${request.nonce}`;
      const decision = decideDemoPass(rows.map((r) => ({ networkKey: String(r.network_key), issuedAt: new Date(r.issued_at as string).toISOString(), nonce: String(r.nonce) })), request);
      if (decision.ok) {
        await tx`insert into demo_passes (id, nonce, network_key, issued_at, expires_at) values (${request.id}::uuid, ${request.nonce}, ${request.networkKey}, ${request.now.toISOString()}::timestamptz, ${request.expiresAt}::timestamptz)`;
      }
      return decision;
    })) as DemoPassDecision;
  }

  async readingUsage(since: string): Promise<UsageDay[]> {
    const day = (d: unknown) => new Date(d as string).toISOString().slice(0, 10);
    const [attempts, calls, blocks, passes, voice, voiceCalls] = await Promise.all([
      this.sql`select (reserved_at at time zone 'utc')::date as d, demo, status, count(*)::int as n from reading_reservations where reserved_at >= ${since}::timestamptz group by 1, 2, 3`,
      this.sql`select (called_at at time zone 'utc')::date as d, count(*)::int as n, coalesce(sum(total_tokens), 0)::bigint as t from reading_provider_calls where called_at >= ${since}::timestamptz group by 1`,
      this.sql`select day as d, scope, window_name, demo, blocked from reading_blocks where day >= ${since}::date`,
      this.sql`select (issued_at at time zone 'utc')::date as d, count(*)::int as n from demo_passes where issued_at >= ${since}::timestamptz group by 1`,
      this.sql`select (reserved_at at time zone 'utc')::date as d, kind, status, demo, count(*)::int as n from voice_reservations where reserved_at >= ${since}::timestamptz group by 1, 2, 3, 4`,
      this.sql`select (called_at at time zone 'utc')::date as d, kind, count(*)::int as n from voice_provider_calls where called_at >= ${since}::timestamptz group by 1, 2`,
    ]);
    return usageDays({
      attempts: attempts.map((r) => ({ day: day(r.d), demo: Boolean(r.demo), status: r.status as ReservationOutcome, count: Number(r.n) })),
      calls: calls.map((r) => ({ day: day(r.d), count: Number(r.n), tokens: Number(r.t) })),
      blocks: blocks.map((r) => ({ day: day(r.d), scope: String(r.scope), window: String(r.window_name), demo: Boolean(r.demo), count: Number(r.blocked) })),
      passes: passes.map((r) => ({ day: day(r.d), count: Number(r.n) })),
      voice: voice.map((r) => ({ day: day(r.d), kind: r.kind as VoiceKind, status: r.status as ReservationOutcome, demo: Boolean(r.demo), count: Number(r.n) })),
      voiceCalls: voiceCalls.map((r) => ({ day: day(r.d), kind: r.kind as VoiceKind, count: Number(r.n) })),
    });
  }

  /** D-086: what Gnani has been sent in the last day, for one kind of request. */
  private async voiceUsage(tx: postgres.TransactionSql, kind: VoiceKind, now: Date): Promise<ProviderUsage> {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const rows = await tx`select called_at from voice_provider_calls where kind = ${kind} and called_at >= ${since}::timestamptz`;
    return { calls: rows.map((r) => new Date(r.called_at as string).getTime()), tokens: 0 };
  }

  async reserveVoice(request: VoiceReservationRequest): Promise<ReservationDecision> {
    const at = request.now.toISOString();
    const since = new Date(request.now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    return (await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${VOICE_QUOTA_LOCK}::bigint)`;
      await tx`update voice_reservations set status = 'expired', settled_at = ${at}::timestamptz where status = 'reserved' and lease_until <= ${at}::timestamptz`;
      const rows = await tx`select org_id, dedupe_key, client_key, network_key, status, reserved_at, lease_until from voice_reservations where kind = ${request.kind} and reserved_at >= ${since}::timestamptz and status <> 'released'`;
      const attempts: ReadingAttempt[] = rows.map((r) => ({ orgId: String(r.org_id), batchId: String(r.dedupe_key), clientKey: String(r.client_key), networkKey: r.network_key === null ? null : String(r.network_key), status: r.status as ReadingAttempt["status"], reservedAt: new Date(r.reserved_at as string).toISOString(), leaseUntil: new Date(r.lease_until as string).toISOString() }));
      const decision = decideReservation(attempts, await this.voiceUsage(tx, request.kind, request.now), request);
      if (decision.ok) {
        const lease = new Date(request.now.getTime() + request.leaseMs).toISOString();
        await tx`
          insert into voice_reservations (id, org_id, user_id, client_key, network_key, demo, kind, dedupe_key, status, reserved_at, lease_until)
          values (${request.id}::uuid, ${request.orgId}::uuid, ${request.userId}, ${request.clientKey}, ${request.networkKey}, ${request.demo}, ${request.kind}, ${request.batchId}, 'reserved', ${at}::timestamptz, ${lease}::timestamptz)`;
      }
      return decision;
    })) as ReservationDecision;
  }

  async reserveVoiceCall(call: Omit<ProviderCallRequest, "attempt"> & { kind: VoiceKind }): Promise<ReservationDecision> {
    return (await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${VOICE_QUOTA_LOCK}::bigint)`;
      const decision = decideProviderCall(await this.voiceUsage(tx, call.kind, call.now), call.limits, call.now);
      if (decision.ok) await tx`insert into voice_provider_calls (id, reservation_id, kind, called_at) values (${call.id}::uuid, ${call.reservationId}::uuid, ${call.kind}, ${call.now.toISOString()}::timestamptz)`;
      return decision;
    })) as ReservationDecision;
  }

  async settleVoice(id: string, outcome: ReservationOutcome, at: string): Promise<void> {
    await this.sql`update voice_reservations set status = ${outcome}, settled_at = ${at}::timestamptz where id = ${id}::uuid and status in ('reserved', 'expired')`;
  }

  /** D-084. The transaction-scoped lock serialises every reservation on the database, across all server instances. */
  async reserveReading(request: ReservationRequest): Promise<ReservationDecision> {
    const at = request.now.toISOString();
    return (await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${READING_QUOTA_LOCK}::bigint)`;
      // A lease that ran out means the server died mid-read: the attempt stays counted, but no longer holds its document.
      await tx`update reading_reservations set status = 'expired', settled_at = ${at}::timestamptz where status = 'reserved' and lease_until <= ${at}::timestamptz`;
      const decision = decideReservation(await this.readingAttempts(tx, request.now), await this.providerUsage(tx, request.now), request);
      if (decision.ok) {
        const lease = new Date(request.now.getTime() + request.leaseMs).toISOString();
        await tx`
          insert into reading_reservations (id, org_id, batch_id, user_id, client_key, network_key, demo, status, reserved_at, lease_until)
          values (${request.id}::uuid, ${request.orgId}::uuid, ${request.batchId}::uuid, ${request.userId}, ${request.clientKey}, ${request.networkKey}, ${request.demo}, 'reserved', ${at}::timestamptz, ${lease}::timestamptz)`;
      }
      return decision;
    })) as ReservationDecision;
  }

  async readingCapacity(request: Omit<ReservationRequest, "batchId" | "id" | "userId">): Promise<ReservationDecision> {
    return decideReservation(await this.readingAttempts(this.sql, request.now), await this.providerUsage(this.sql, request.now), { ...request, id: "", userId: "", batchId: null });
  }

  async settleReading(id: string, outcome: ReservationOutcome, at: string): Promise<void> {
    await this.sql`update reading_reservations set status = ${outcome}, settled_at = ${at}::timestamptz where id = ${id}::uuid and status in ('reserved', 'expired')`;
  }

  async listAuditEvents(filter: { batchId?: string; entityId?: string }): Promise<AuditEvent[]> {
    const rows = await this.sql`
      select * from audit_events
      where (${filter.batchId ?? null}::uuid is null or coalesce(batch_id, entity_id) = ${filter.batchId ?? null}::uuid)
        and (${filter.entityId ?? null}::uuid is null or entity_id = ${filter.entityId ?? null}::uuid)
      order by seq`.catch(invalidIdAsEmpty);
    return rows.map((r) => this.toEvent(r));
  }

  async findAuditEventByRequestId(batchId: string, requestId: string): Promise<AuditEvent | null> {
    const rows = await this.sql`select * from audit_events where batch_id = ${batchId}::uuid and request_id = ${requestId} order by seq limit 1`.catch(invalidIdAsEmpty);
    return rows.length ? this.toEvent(rows[0]) : null;
  }

  async appendAuditEvents(events: AuditEvent[]): Promise<void> {
    await this.sql.begin((tx) => this.insertEvents(tx, events));
  }

  // -------------------------------------------------------------------------
  // Proposals

  /** Inserts/updates a proposal; with `expectedStatus` only if the stored one still has it. */
  private async writeProposal(q: Q, p: Proposal, expectedStatus?: Proposal["status"]): Promise<boolean> {
    if (expectedStatus !== undefined) {
      const updated = await q`
        update proposals set status = ${p.status}, applied_revision = ${p.appliedRevision}, decided_at = ${p.decidedAt}, decided_by = ${p.decidedBy}::uuid
        where id = ${p.id}::uuid and status = ${expectedStatus}
        returning id`;
      return updated.length > 0;
    }
    await q`
      insert into proposals (id, org_id, batch_id, created_by, created_at, expires_at, via, status, base_revision, action, ops, preview, requires_confirmation, reasons,
                             transcription_id, transcript, request_id, request_fingerprint, applied_revision, decided_at, decided_by, value_check)
      values (${p.id}::uuid, ${p.orgId}::uuid, ${p.batchId}::uuid, ${p.createdBy}::uuid, ${p.createdAt}, ${p.expiresAt}, ${p.via}, ${p.status}, ${p.baseRevision},
              ${q.json(p.action as unknown as postgres.JSONValue)}, ${q.json(p.ops as unknown as postgres.JSONValue)}, ${q.json(p.preview as unknown as postgres.JSONValue)},
              ${p.requiresConfirmation}, ${q.json(p.reasons)}, ${p.transcriptionId}::uuid, ${p.transcript}, ${p.requestId}, ${p.requestFingerprint},
              ${p.appliedRevision}, ${p.decidedAt}, ${p.decidedBy}::uuid, ${this.json(q, p.valueCheck)})
      on conflict (id) do update set
        status = excluded.status, applied_revision = excluded.applied_revision, decided_at = excluded.decided_at, decided_by = excluded.decided_by`;
    return true;
  }

  private toProposal(r: Row): Proposal {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      batchId: String(r.batch_id),
      createdBy: String(r.created_by),
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
      via: r.via as Proposal["via"],
      status: r.status as Proposal["status"],
      baseRevision: Number(r.base_revision),
      action: r.action as Proposal["action"],
      ops: r.ops as Proposal["ops"],
      preview: r.preview as Proposal["preview"],
      requiresConfirmation: Boolean(r.requires_confirmation),
      reasons: r.reasons as string[],
      valueCheck: (r.value_check as Proposal["valueCheck"]) ?? null,
      transcriptionId: r.transcription_id == null ? null : String(r.transcription_id),
      transcript: (r.transcript as string | null) ?? null,
      requestId: (r.request_id as string | null) ?? null,
      requestFingerprint: (r.request_fingerprint as string | null) ?? null,
      appliedRevision: num(r.applied_revision),
      decidedAt: isoOrNull(r.decided_at),
      decidedBy: r.decided_by == null ? null : String(r.decided_by),
    };
  }

  async getProposal(id: string): Promise<Proposal | null> {
    const rows = await this.sql`select * from proposals where id = ${id}::uuid`.catch(invalidIdAsEmpty);
    return rows.length ? this.toProposal(rows[0]) : null;
  }

  async listProposals(batchId: string): Promise<Proposal[]> {
    const rows = await this.sql`select * from proposals where batch_id = ${batchId}::uuid order by created_at, id`.catch(invalidIdAsEmpty);
    return rows.map((r) => this.toProposal(r));
  }

  async findProposalByRequestId(batchId: string, requestId: string): Promise<Proposal | null> {
    const rows = await this.sql`select * from proposals where batch_id = ${batchId}::uuid and request_id = ${requestId}`.catch(invalidIdAsEmpty);
    return rows.length ? this.toProposal(rows[0]) : null;
  }

  async saveProposal(proposal: Proposal, expectedStatus?: Proposal["status"], events: AuditEvent[] = []): Promise<boolean> {
    try {
      return await this.sql.begin(async (tx) => {
        if (!(await this.writeProposal(tx, proposal, expectedStatus))) throw new Refused();
        await this.insertEvents(tx, events);
        return true;
      });
    } catch (e) {
      if (e instanceof Refused || isUniqueViolation(e)) return false; // e.g. a racing retry already stored this requestId
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  // Clarifications

  private toClarification(r: Row): Clarification {
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      batchId: String(r.batch_id),
      createdBy: String(r.created_by),
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
      via: r.via as Clarification["via"],
      status: r.status as Clarification["status"],
      baseRevision: Number(r.base_revision),
      action: r.action as Clarification["action"],
      slot: r.slot as Clarification["slot"],
      query: String(r.query),
      candidates: r.candidates as Clarification["candidates"],
      message: String(r.message),
      understood: String(r.understood),
      transcript: (r.transcript as string | null) ?? null,
      transcriptionId: r.transcription_id == null ? null : String(r.transcription_id),
      resolution: (r.resolution as Clarification["resolution"]) ?? null,
      decidedAt: isoOrNull(r.decided_at),
    };
  }

  async getClarification(id: string): Promise<Clarification | null> {
    const rows = await this.sql`select * from clarifications where id = ${id}::uuid`.catch(invalidIdAsEmpty);
    return rows.length ? this.toClarification(rows[0]) : null;
  }

  async saveClarification(c: Clarification, expectedStatus?: Clarification["status"], events: AuditEvent[] = []): Promise<boolean> {
    try {
      return await this.sql.begin(async (tx) => {
        if (expectedStatus !== undefined) {
          const updated = await tx`
            update clarifications set status = ${c.status}, resolution = ${this.json(tx, c.resolution)}, decided_at = ${c.decidedAt}
            where id = ${c.id}::uuid and status = ${expectedStatus}
            returning id`;
          if (!updated.length) throw new Refused();
        } else {
          await tx`
            insert into clarifications (id, org_id, batch_id, created_by, created_at, expires_at, via, status, base_revision, action, slot, query, candidates, message, understood,
                                        transcript, transcription_id, resolution, decided_at)
            values (${c.id}::uuid, ${c.orgId}::uuid, ${c.batchId}::uuid, ${c.createdBy}::uuid, ${c.createdAt}, ${c.expiresAt}, ${c.via}, ${c.status}, ${c.baseRevision},
                    ${tx.json(c.action as unknown as postgres.JSONValue)}, ${c.slot}, ${c.query}, ${tx.json(c.candidates as unknown as postgres.JSONValue)}, ${c.message}, ${c.understood},
                    ${c.transcript}, ${c.transcriptionId}::uuid, ${this.json(tx, c.resolution)}, ${c.decidedAt})
            on conflict (id) do update set status = excluded.status, resolution = excluded.resolution, decided_at = excluded.decided_at`;
        }
        await this.insertEvents(tx, events);
        return true;
      });
    } catch (e) {
      if (e instanceof Refused) return false;
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  // Transcriptions and retention

  async getTranscription(id: string): Promise<Transcription | null> {
    const rows = await this.sql`select * from transcriptions where id = ${id}::uuid`.catch(invalidIdAsEmpty);
    return rows.length ? this.toTranscription(rows[0]) : null;
  }

  async findTranscriptionByRequestId(orgId: string, requestId: string): Promise<Transcription | null> {
    const rows = await this.sql`select * from transcriptions where org_id = ${orgId}::uuid and request_id = ${requestId}`.catch(invalidIdAsEmpty);
    return rows.length ? this.toTranscription(rows[0]) : null;
  }

  async saveTranscription(t: Transcription): Promise<void> {
    await this.sql`
      insert into transcriptions (id, org_id, created_by, created_at, provider, language, transcript, provider_request_id, request_id, audio_sha256)
      values (${t.id}::uuid, ${t.orgId}::uuid, ${t.createdBy}::uuid, ${t.createdAt}, ${t.provider}, ${t.language}, ${t.transcript}, ${t.providerRequestId}, ${t.requestId}, ${t.audioSha256})
      on conflict (id) do nothing`;
  }

  private toTranscription(r: Row): Transcription {
    return {
      id: String(r.id),
      audioSha256: String(r.audio_sha256),
      orgId: String(r.org_id),
      createdBy: String(r.created_by),
      createdAt: iso(r.created_at),
      provider: String(r.provider),
      language: String(r.language),
      transcript: String(r.transcript),
      providerRequestId: (r.provider_request_id as string | null) ?? null,
      requestId: (r.request_id as string | null) ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // Agent tasks (D-034): the task is a versioned JSONB document

  async getAgentTask(id: string): Promise<AgentTask | null> {
    const rows = await this.sql`select task from agent_tasks where id = ${id}::uuid`.catch(invalidIdAsEmpty);
    return rows.length ? (rows[0].task as AgentTask) : null;
  }

  async findAgentTaskByRequestId(orgId: string, userId: string, requestId: string): Promise<AgentTask | null> {
    const rows = await this.sql`
      select task from agent_tasks where org_id = ${orgId}::uuid and created_by = ${userId}::uuid and request_id = ${requestId}`.catch(invalidIdAsEmpty);
    return rows.length ? (rows[0].task as AgentTask) : null;
  }

  async listFollowingAgentTasks(scope: string, limit: number): Promise<AgentTask[]> {
    const rows = await this.sql`
      select task from agent_tasks
      where state = 'executing' and jsonb_typeof(task -> 'following') = 'object' and task -> 'following' ->> 'scope' = ${scope}
      order by updated_at asc limit ${limit}`;
    return rows.map((r) => r.task as AgentTask);
  }

  async listAgentTasks(orgId: string, userId: string): Promise<AgentTask[]> {
    const rows = await this.sql`
      select task from agent_tasks where org_id = ${orgId}::uuid and created_by = ${userId}::uuid order by created_at desc`.catch(invalidIdAsEmpty);
    return rows.map((r) => r.task as AgentTask);
  }

  /**
   * Serialises one user's task writes across server processes for the rest of the transaction,
   * then returns that user's tasks. "Active" depends on lease expiry (isActiveTask at `now`),
   * which an index cannot express, so it is checked here under the lock (P1).
   */
  private async lockOwner(tx: Tx, orgId: string, userId: string): Promise<{ task: AgentTask; requestId: string | null }[]> {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`agent_task:${orgId}:${userId}`}, 0))`;
    const rows = await tx`select task, request_id from agent_tasks where org_id = ${orgId}::uuid and created_by = ${userId}::uuid`;
    return rows.map((r) => ({ task: r.task as AgentTask, requestId: (r.request_id as string | null) ?? null }));
  }

  async insertAgentTask(task: AgentTask, events: AuditEvent[], requestId: string | null, now: Date) {
    return this.sql.begin(async (tx) => {
      const mine = await this.lockOwner(tx, task.orgId, task.createdBy);
      const same = requestId ? mine.find((t) => t.requestId === requestId) : undefined;
      if (same) return { ok: false as const, reason: "duplicate_request" as const, taskId: same.task.id };
      const active = mine.find((t) => isActiveTask(t.task, now));
      if (active) return { ok: false as const, reason: "active" as const, activeTaskId: active.task.id };
      await tx`
        insert into agent_tasks (id, org_id, created_by, created_at, updated_at, revision, state, request_id, task)
        values (${task.id}::uuid, ${task.orgId}::uuid, ${task.createdBy}::uuid, ${task.createdAt}, ${task.updatedAt}, ${task.revision}, ${task.state}, ${requestId},
                ${tx.json(task as unknown as postgres.JSONValue)})`;
      await this.insertEvents(tx, events);
      return { ok: true as const };
    });
  }

  async saveAgentTask(task: AgentTask, expectedRevision: number, events: AuditEvent[] = [], now?: Date) {
    try {
      return await this.sql.begin(async (tx) => {
        if (now && isActiveTask(task, now)) {
          const other = (await this.lockOwner(tx, task.orgId, task.createdBy)).find((t) => t.task.id !== task.id && isActiveTask(t.task, now));
          if (other) return { ok: false as const, reason: "active" as const, activeTaskId: other.task.id };
        }
        const updated = await tx`
          update agent_tasks set revision = ${task.revision}, state = ${task.state}, updated_at = ${task.updatedAt}, task = ${tx.json(task as unknown as postgres.JSONValue)}
          where id = ${task.id}::uuid and revision = ${expectedRevision}
          returning id`;
        if (!updated.length) throw new Refused();
        await this.insertEvents(tx, events);
        return { ok: true as const };
      });
    } catch (e) {
      if (e instanceof Refused) return { ok: false as const, reason: "revision" as const };
      throw e;
    }
  }

  async purge(before: string): Promise<{ proposals: number; transcriptions: number; clarifications: number }> {
    return this.sql.begin(async (tx) => {
      const c = await tx`delete from clarifications where created_at < ${before} returning id`;
      const p = await tx`delete from proposals where created_at < ${before} returning id`;
      const t = await tx`delete from transcriptions where created_at < ${before} returning id`;
      // Older than any quota window (D-084): reservations take their provider calls with them; no visitor key outlives this.
      await tx`delete from reading_reservations where reserved_at < ${before}`;
      await tx`delete from voice_reservations where reserved_at < ${before}`;
      await tx`delete from demo_passes where issued_at < ${before}`;
      return { proposals: p.length, transcriptions: t.length, clarifications: c.length };
    });
  }

  // -------------------------------------------------------------------------
  // Document jobs (D-117). A claim locks the step row (FOR UPDATE SKIP LOCKED), so two servers ticking at the same moment
  // never take the same step; every later write of the step names the claim id and is refused once another worker holds it.

  async createJob(job: DocumentJob, first: JobStep, supersede?: string) {
    try {
      return await this.sql.begin(async (tx) => {
        const [active] = await tx`select id from document_jobs where batch_id = ${job.batchId}::uuid and status in ('queued', 'running') for update`;
        if (active && String(active.id) !== supersede) return { ok: false as const, reason: "active" as const, activeJobId: String(active.id) };
        if (active) await this.endJobTx(tx, String(active.id), "superseded", job.createdAt, null);
        await tx`
          insert into document_jobs (id, org_id, batch_id, status, failure_category, batch_claim_id, created_by, runner_scope, created_at, updated_at, quota_context, policy_version, path)
          values (${job.id}::uuid, ${job.orgId}::uuid, ${job.batchId}::uuid, ${job.status}, ${job.failureCategory}, ${job.batchClaimId}, ${job.createdBy},
                  ${job.runnerScope}, ${job.createdAt}, ${job.updatedAt}, ${this.json(tx, job.quotaContext)}, ${job.policyVersion}, ${job.path})`;
        await this.insertStep(tx, first);
        return { ok: true as const };
      });
    } catch (e) {
      // A racing request created the active job first (unique per document).
      if (isUniqueViolation(e)) {
        const [active] = await this.sql`select id from document_jobs where batch_id = ${job.batchId}::uuid and status in ('queued', 'running')`;
        if (active) return { ok: false as const, reason: "active" as const, activeJobId: String(active.id) };
      }
      throw e;
    }
  }

  async getJob(id: string) {
    const [row] = await this.sql`select * from document_jobs where id = ${id}::uuid`.catch(invalidIdAsEmpty);
    if (!row) return null;
    return { job: toJob(row), steps: (await this.sql`select * from document_job_steps where job_id = ${id}::uuid order by seq`).map(toStep) };
  }

  async listJobs(orgId: string, batchId: string) {
    const jobs = await this.sql`select * from document_jobs where org_id = ${orgId}::uuid and batch_id = ${batchId}::uuid order by created_at desc`.catch(invalidIdAsEmpty);
    if (!jobs.length) return [];
    const steps = (await this.sql`select * from document_job_steps where job_id = any(${jobs.map((j) => String(j.id))}::uuid[]) order by seq`).map(toStep);
    return jobs.map((r) => {
      const job = toJob(r);
      return { job, steps: steps.filter((st) => st.jobId === job.id) };
    });
  }

  async claimStep(filter: { jobId?: string; batchId?: string; scope?: string }, claimId: string, now: Date, leaseMs: number) {
    const at = now.toISOString();
    try {
      return await this.sql.begin(async (tx) => {
        // Candidates without locks first; then, per candidate, the job row and the step row in that order (the order every
        // writer of both uses: ending a job, superseding it, finishing a step), each skipped if another server holds it.
        const candidates = await tx`
          select s.id, s.job_id from document_job_steps s join document_jobs j on j.id = s.job_id
          where j.status in ('queued', 'running')
            ${filter.jobId ? tx`and j.id = ${filter.jobId}::uuid` : tx``}
            ${filter.batchId ? tx`and j.batch_id = ${filter.batchId}::uuid` : tx``}
            ${filter.scope ? tx`and j.runner_scope = ${filter.scope}` : tx``}
            and ((s.status = 'pending' and s.next_run_at <= ${at}::timestamptz) or (s.status = 'running' and s.lease_until < ${at}::timestamptz))
            -- D-121: only once every step it depends on has succeeded.
            and not exists (select 1 from document_job_steps d where d.id = any(s.depends_on) and d.status <> 'succeeded')
          order by s.next_run_at, s.seq
          limit 5`;
        for (const c of candidates) {
          const [jobLocked] = await tx`select id from document_jobs where id = ${c.job_id}::uuid and status in ('queued', 'running') for update skip locked`;
          if (!jobLocked) continue;
          const [row] = await tx`
            select * from document_job_steps
            where id = ${c.id}::uuid
              and ((status = 'pending' and next_run_at <= ${at}::timestamptz) or (status = 'running' and lease_until < ${at}::timestamptz))
            for update skip locked`;
          if (!row) continue;
          const step = claimed(toStep(row), claimId, now, leaseMs);
          await tx`
            update document_job_steps set status = 'running', attempt = ${step.attempt}, claim_id = ${claimId}::uuid, lease_until = ${step.leaseUntil},
              started_at = ${step.startedAt}, history = ${this.json(tx, step.history)}
            where id = ${step.id}::uuid`;
          const [jobRow] = await tx`update document_jobs set status = 'running', updated_at = ${at} where id = ${step.jobId}::uuid returning *`;
          return { job: toJob(jobRow), step, claimId };
        }
        return null;
      });
    } catch (e) {
      if ((e as { code?: string })?.code === "22P02") return null;
      throw e;
    }
  }

  async renewStepLease(stepId: string, claimId: string, until: string) {
    const rows = await this.sql`
      update document_job_steps set lease_until = ${until}
      where id = ${stepId}::uuid and status = 'running' and claim_id = ${claimId}::uuid
      returning id`;
    return rows.length > 0;
  }

  async completeStep(stepId: string, claimId: string, completion: StepCompletion, now: Date) {
    const at = now.toISOString();
    return this.sql.begin(async (tx) => {
      // The job row first, then the step row: the same order as claiming and ending a job (no deadlock between them).
      const [jobLocked] = await tx`
        select j.id from document_jobs j join document_job_steps s on s.job_id = j.id
        where s.id = ${stepId}::uuid and j.status in ('queued', 'running')
        for update of j`;
      if (!jobLocked) return false;
      const [row] = await tx`select * from document_job_steps where id = ${stepId}::uuid and status = 'running' and claim_id = ${claimId}::uuid for update`;
      if (!row) return false;
      const step = completed(toStep(row), completion, now);
      await tx`
        update document_job_steps set status = ${step.status}, attempt = ${step.attempt}, claim_id = null, lease_until = null, next_run_at = ${step.nextRunAt},
          finished_at = ${step.finishedAt}, output = ${this.json(tx, step.output)}, output_schema = ${step.outputSchema},
          error_category = ${step.errorCategory}, error_message = ${step.errorMessage}, history = ${this.json(tx, step.history)}
        where id = ${stepId}::uuid`;
      for (const next of nextSteps(completion)) await this.insertStep(tx, next);
      if (completion.status !== "retry" && completion.job) {
        await tx`
          update document_jobs set status = coalesce(${completion.job.status ?? null}, status), failure_category = coalesce(${completion.job.failureCategory ?? null}, failure_category),
            path = coalesce(${("path" in completion.job ? completion.job.path : null) ?? null}, path), updated_at = ${at}
          where id = ${step.jobId}::uuid`;
      } else if (completion.status === "retry" && completion.deferred) {
        // D-129: a step that only waits its turn puts its job back in the queue (it is not being worked on).
        await tx`update document_jobs set status = 'queued', updated_at = ${at} where id = ${step.jobId}::uuid and status = 'running'`;
      } else await tx`update document_jobs set updated_at = ${at} where id = ${step.jobId}::uuid`;
      return true;
    });
  }

  async recordRunnerTick(t: RunnerTick) {
    await this.sql`
      insert into job_runner_ticks (id, trigger, started_at, finished_at, claimed, outcome, error_category, steps)
      values (${t.id}::uuid, ${t.trigger}, ${t.startedAt}, ${t.finishedAt}, ${t.claimed}, ${t.outcome}, ${t.errorCategory}, ${this.json(this.sql, t.steps)})`;
  }

  async purgeRunnerTicks(before: string) {
    return (await this.sql`delete from job_runner_ticks where started_at < ${before}::timestamptz returning id`).length;
  }

  async listRecentJobs(scope: string, since: string, limit: number) {
    const jobs = await this.sql`select * from document_jobs where runner_scope = ${scope} and created_at >= ${since}::timestamptz order by created_at desc limit ${limit}`;
    if (jobs.length === 0) return [];
    const steps = (await this.sql`select * from document_job_steps where job_id = any(${jobs.map((j) => String(j.id))}::uuid[]) order by seq`).map(toStep);
    return jobs.map((r) => {
      const job = toJob(r);
      return { job, steps: steps.filter((st) => st.jobId === job.id) };
    });
  }

  async jobQueueStats(scope: string, now: Date) {
    const at = now.toISOString();
    const [r] = await this.sql`
      select
        count(*) filter (where s.status = 'pending' and s.next_run_at <= ${at}::timestamptz)::int as due,
        min(s.next_run_at) filter (where s.status = 'pending' and s.next_run_at <= ${at}::timestamptz) as oldest,
        count(*) filter (where s.status = 'running' and s.lease_until >= ${at}::timestamptz)::int as running,
        count(*) filter (where s.status = 'running' and s.lease_until < ${at}::timestamptz)::int as expired,
        (select count(*)::int from document_jobs q where q.runner_scope = ${scope} and q.status = 'queued') as queued,
        (select min(q.created_at) from document_jobs q where q.runner_scope = ${scope} and q.status = 'queued') as oldest_queued
      from document_job_steps s join document_jobs j on j.id = s.job_id
      where j.runner_scope = ${scope} and j.status in ('queued', 'running')`;
    return { dueSteps: r.due, oldestDueAt: r.oldest ? new Date(r.oldest).toISOString() : null, runningSteps: r.running, expiredLeases: r.expired, queuedJobs: r.queued, oldestQueuedAt: r.oldest_queued ? new Date(r.oldest_queued).toISOString() : null };
  }

  async listRunnerTicks(limit: number) {
    const rows = await this.sql`select * from job_runner_ticks order by started_at desc limit ${limit}`;
    return rows.map((r) => ({
      id: String(r.id),
      trigger: r.trigger as RunnerTick["trigger"],
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
      claimed: Number(r.claimed),
      outcome: r.outcome as RunnerTick["outcome"],
      errorCategory: (r.error_category as string | null) ?? null,
      steps: (r.steps as RunnerTick["steps"]) ?? [],
    }));
  }

  async endJob(jobId: string, to: "cancelled" | "superseded" | "failed", now: Date, failureCategory: DocumentJob["failureCategory"] = null) {
    return this.sql.begin(async (tx) => {
      const [active] = await tx`select id from document_jobs where id = ${jobId}::uuid and status in ('queued', 'running') for update`.catch(invalidIdAsEmpty);
      if (!active) return false;
      await this.endJobTx(tx, jobId, to, now.toISOString(), failureCategory);
      return true;
    });
  }

  /** Ends a job and cancels its unfinished steps, so their workers' claims no longer hold. */
  private async endJobTx(tx: Tx, jobId: string, to: string, at: string, failureCategory: DocumentJob["failureCategory"]) {
    await tx`update document_jobs set status = ${to}, failure_category = coalesce(${failureCategory}, failure_category), updated_at = ${at} where id = ${jobId}::uuid`;
    await tx`update document_job_steps set status = 'cancelled', claim_id = null, lease_until = null, finished_at = ${at} where job_id = ${jobId}::uuid and status in ('pending', 'running')`;
  }

  private async insertStep(tx: Tx, st: JobStep) {
    await tx`
      insert into document_job_steps (id, job_id, org_id, step, step_key, seq, depends_on, status, attempt, max_attempts, claim_id, lease_until, next_run_at, started_at, finished_at,
                                      input, output, output_schema, error_category, error_message, history)
      values (${st.id}::uuid, ${st.jobId}::uuid, ${st.orgId}::uuid, ${st.step}, ${st.stepKey}, ${st.seq}, ${st.dependsOn}::uuid[], ${st.status}, ${st.attempt}, ${st.maxAttempts}, ${st.claimId}, ${st.leaseUntil},
              ${st.nextRunAt}, ${st.startedAt}, ${st.finishedAt}, ${this.json(tx, st.input)}, ${this.json(tx, st.output)}, ${st.outputSchema}, ${st.errorCategory},
              ${st.errorMessage}, ${this.json(tx, st.history)})`;
  }
}

/** An agent event about the task as a whole (not one document): stored with no batch. */
const taskLevel = (e: AuditEvent) => e.entity.type === "agent_task" && e.batchId === e.entity.id;

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === UNIQUE_VIOLATION;
}

/** An id that is not a UUID cannot exist in this store: treat it as "not found" (22P02 = invalid text representation). */
function invalidIdAsEmpty(e: unknown): Row[] {
  if ((e as { code?: string })?.code === "22P02") return [];
  throw e;
}

function toJob(r: Row): DocumentJob {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    batchId: String(r.batch_id),
    status: r.status as DocumentJob["status"],
    failureCategory: (r.failure_category as DocumentJob["failureCategory"]) ?? null,
    batchClaimId: String(r.batch_claim_id),
    createdBy: String(r.created_by),
    runnerScope: String(r.runner_scope),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    quotaContext: r.quota_context as DocumentJob["quotaContext"],
    policyVersion: Number(r.policy_version),
    path: (r.path as DocumentJob["path"]) ?? "primary",
  };
}

function toStep(r: Row): JobStep {
  return {
    id: String(r.id),
    jobId: String(r.job_id),
    orgId: String(r.org_id),
    step: r.step as JobStep["step"],
    stepKey: String(r.step_key ?? ""),
    seq: Number(r.seq),
    dependsOn: ((r.depends_on as unknown[] | null) ?? []).map(String),
    status: r.status as JobStep["status"],
    attempt: Number(r.attempt),
    maxAttempts: Number(r.max_attempts),
    claimId: r.claim_id == null ? null : String(r.claim_id),
    leaseUntil: isoOrNull(r.lease_until),
    nextRunAt: iso(r.next_run_at),
    startedAt: isoOrNull(r.started_at),
    finishedAt: isoOrNull(r.finished_at),
    input: (r.input as Record<string, unknown>) ?? {},
    output: r.output ?? null,
    outputSchema: (r.output_schema as string | null) ?? null,
    errorCategory: (r.error_category as string | null) ?? null,
    errorMessage: (r.error_message as string | null) ?? null,
    history: (r.history as JobStep["history"]) ?? [],
  };
}
