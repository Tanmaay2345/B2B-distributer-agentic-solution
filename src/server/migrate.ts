import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import type { ExtractionRecord } from "@/domain/extraction";
import type { AuditEvent, Batch, OrderDraft } from "@/domain/types";
import type { PostgresRepository } from "./adapters/postgres";
import type { DocumentStorage } from "./ports";

/**
 * One-way copy of the local store (DATA_DIR/db.json + DATA_DIR/documents) into Supabase
 * (D-042, DESIGN.md §E.18). The local files are only READ, never changed, so switching
 * back (PERSISTENCE=local) is always possible.
 *
 *   plan    — validates everything (ids, id mapping, file presence and SHA-256) and reports
 *             what would be copied; writes nothing.
 *   apply   — per document: uploads the file (never overwriting a different one), then
 *             writes the document with its edits, audit trail, extraction and orders in ONE
 *             transaction. Proposals, clarifications and transcriptions follow (upserts).
 *             Re-running skips what is already there, so an interrupted run can be resumed.
 *   verify  — re-reads everything from Supabase and compares it with the mapped local data.
 *
 * Legacy local records carry the dev identities ("dev-org", "dev-user"); Supabase needs real
 * organisation and auth user UUIDs, so every non-UUID id must be mapped explicitly.
 */

interface LocalDb {
  batches: Record<string, Batch>;
  orders: Record<string, OrderDraft>;
  extractions: Record<string, ExtractionRecord>;
  auditEvents: AuditEvent[];
  proposals: Record<string, Proposal>;
  transcriptions: Record<string, Transcription>;
  clarifications?: Record<string, Clarification>;
}

export interface IdMaps {
  /** Local organisation id → Supabase organisations.id. Records without an orgId are "dev-org". */
  orgs: Record<string, string>;
  /** Local user id → auth.users.id. "system" (automatic steps) is kept as is in the audit trail. */
  users: Record<string, string>;
}

export interface LocalSource {
  db: LocalDb;
  readDocument(storageKey: string): Promise<Uint8Array>;
}

export interface MigrationReport {
  documents: { total: number; copied: number; alreadyPresent: number; failed: number };
  files: { uploaded: number; alreadyPresent: number };
  proposals: number;
  clarifications: number;
  transcriptions: number;
  problems: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_ORG = "dev-org";
const SYSTEM_USER = "system";

export async function loadLocalSource(dataDir: string): Promise<LocalSource> {
  const raw = JSON.parse(await readFile(path.join(dataDir, "db.json"), "utf8")) as Partial<LocalDb>;
  const db: LocalDb = {
    batches: raw.batches ?? {},
    orders: raw.orders ?? {},
    extractions: raw.extractions ?? {},
    auditEvents: raw.auditEvents ?? [],
    proposals: raw.proposals ?? {},
    transcriptions: raw.transcriptions ?? {},
    clarifications: raw.clarifications ?? {},
  };
  return {
    db,
    readDocument: async (key) => {
      if (!/^[a-zA-Z0-9-]+\.(jpg|png|webp|pdf)$/.test(key)) throw new Error(`Invalid storage key ${key}`);
      return new Uint8Array(await readFile(path.join(dataDir, "documents", key)));
    },
  };
}

/** Rewrites organisation and user ids; throws when an id cannot be stored in Supabase. */
class Mapper {
  problems: string[] = [];
  constructor(private maps: IdMaps) {}

  org(id: string | undefined, where: string): string {
    const v = this.maps.orgs[id ?? LEGACY_ORG] ?? id ?? LEGACY_ORG;
    if (!UUID.test(v)) this.problems.push(`${where}: organisation "${id ?? LEGACY_ORG}" has no mapping to a Supabase organisation id (--map-org ${id ?? LEGACY_ORG}=<uuid>).`);
    return v;
  }

  user(id: string, where: string, allowSystem = false): string {
    if (allowSystem && id === SYSTEM_USER) return id;
    const v = this.maps.users[id] ?? id;
    if (!UUID.test(v)) this.problems.push(`${where}: user "${id}" has no mapping to a Supabase auth user id (--map-user ${id}=<uuid>).`);
    return v;
  }

  record(id: string, where: string) {
    if (!UUID.test(id)) this.problems.push(`${where}: id "${id}" is not a UUID.`);
  }
}

interface Mapped {
  batches: Batch[];
  eventsOf: Map<string, AuditEvent[]>;
  ordersOf: Map<string, OrderDraft[]>;
  extractionOf: Map<string, ExtractionRecord>;
  proposals: Proposal[];
  clarifications: Clarification[];
  transcriptions: Transcription[];
  problems: string[];
}

function mapAll(db: LocalDb, maps: IdMaps): Mapped {
  const m = new Mapper(maps);
  const batches = Object.values(db.batches)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((b) => {
      m.record(b.id, `document ${b.id}`);
      const out: Batch = { ...b, orgId: m.org(b.orgId, `document ${b.id}`) };
      if (b.createdBy) out.createdBy = m.user(b.createdBy, `document ${b.id}`);
      return out;
    });
  const eventsOf = new Map<string, AuditEvent[]>();
  for (const e of db.auditEvents) {
    m.record(e.id, `audit event ${e.id}`);
    const mapped: AuditEvent = { ...e, orgId: m.org(e.orgId, `audit event ${e.id}`), actor: { ...e.actor, userId: m.user(e.actor.userId, `audit event ${e.id}`, true) } };
    eventsOf.set(e.batchId, [...(eventsOf.get(e.batchId) ?? []), mapped]);
  }
  const ordersOf = new Map<string, OrderDraft[]>();
  for (const o of Object.values(db.orders)) {
    m.record(o.id, `order ${o.id}`);
    ordersOf.set(o.batchId, [...(ordersOf.get(o.batchId) ?? []), { ...o, orgId: m.org(o.orgId, `order ${o.id}`) }]);
  }
  const extractionOf = new Map(Object.values(db.extractions).map((x) => [x.batchId, { ...x, orgId: m.org(x.orgId, `extraction ${x.id}`) }]));
  const proposals = Object.values(db.proposals).map((p) => ({
    ...p,
    orgId: m.org(p.orgId, `proposal ${p.id}`),
    createdBy: m.user(p.createdBy, `proposal ${p.id}`),
    decidedBy: p.decidedBy === null ? null : m.user(p.decidedBy, `proposal ${p.id}`, true),
  }));
  const clarifications = Object.values(db.clarifications ?? {}).map((c) => ({ ...c, orgId: m.org(c.orgId, `clarification ${c.id}`), createdBy: m.user(c.createdBy, `clarification ${c.id}`) }));
  const transcriptions = Object.values(db.transcriptions).map((t) => ({ ...t, orgId: m.org(t.orgId, `transcription ${t.id}`), createdBy: m.user(t.createdBy, `transcription ${t.id}`) }));
  return { batches, eventsOf, ordersOf, extractionOf, proposals, clarifications, transcriptions, problems: [...new Set(m.problems)] };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Validates the local data and the id mapping. Writes nothing. */
export async function planMigration(source: LocalSource, maps: IdMaps): Promise<MigrationReport> {
  const mapped = mapAll(source.db, maps);
  const problems = [...mapped.problems];
  for (const b of mapped.batches) {
    try {
      const bytes = await source.readDocument(b.document.storageKey);
      if (sha256(bytes) !== b.document.sha256) problems.push(`document ${b.id}: file ${b.document.storageKey} does not match its recorded SHA-256.`);
    } catch {
      problems.push(`document ${b.id}: file ${b.document.storageKey} is missing.`);
    }
  }
  return {
    documents: { total: mapped.batches.length, copied: 0, alreadyPresent: 0, failed: 0 },
    files: { uploaded: 0, alreadyPresent: 0 },
    proposals: mapped.proposals.length,
    clarifications: mapped.clarifications.length,
    transcriptions: mapped.transcriptions.length,
    problems,
  };
}

/**
 * Copies everything. Refuses to start when the plan has id problems (nothing would fit the
 * schema); per-document file problems skip that document and are reported.
 */
export async function applyMigration(source: LocalSource, maps: IdMaps, target: { repo: PostgresRepository; storage: DocumentStorage }): Promise<MigrationReport> {
  const plan = await planMigration(source, maps);
  const idProblems = plan.problems.filter((p) => !/file /.test(p));
  if (idProblems.length) return { ...plan, documents: { ...plan.documents, failed: plan.documents.total }, problems: plan.problems };
  const mapped = mapAll(source.db, maps);
  const report: MigrationReport = { ...plan, proposals: 0, clarifications: 0, transcriptions: 0, problems: [] };

  for (const b of mapped.batches) {
    try {
      const bytes = await source.readDocument(b.document.storageKey);
      if (sha256(bytes) !== b.document.sha256) throw new Error(`file ${b.document.storageKey} does not match its recorded SHA-256`);
      // 1. File: upload, or accept an identical copy already there; never overwrite a different one.
      try {
        await target.storage.put(b.document.storageKey, bytes);
        report.files.uploaded++;
      } catch (e) {
        const existing = await target.storage.get(b.document.storageKey).catch(() => null);
        if (!existing) throw e;
        if (sha256(existing) !== b.document.sha256) throw new Error(`a different file already exists in Storage as ${b.document.storageKey}`);
        report.files.alreadyPresent++;
      }
      // 2. Database: the document with everything derived from it, in one transaction.
      const stored = await target.repo.getBatch(b.id);
      if (stored) {
        if (stored.document.sha256 !== b.document.sha256 || stored.orgId !== b.orgId) throw new Error("a different document with this id already exists in Supabase");
        report.documents.alreadyPresent++;
        continue;
      }
      const saved = await target.repo.saveBatch(b, null, {
        events: mapped.eventsOf.get(b.id) ?? [],
        orders: mapped.ordersOf.get(b.id) ?? [],
        extraction: mapped.extractionOf.get(b.id),
      });
      if (!saved) throw new Error("refused by the database (the same file is already active in that organisation under another id)");
      report.documents.copied++;
    } catch (e) {
      report.documents.failed++;
      report.problems.push(`document ${b.id}: ${(e as Error).message}`);
    }
  }

  // 3. Assistant records (idempotent upserts), transcriptions first (proposals may reference them).
  const copiedOrPresent = new Set((await Promise.all(mapped.batches.map(async (b) => ((await target.repo.getBatch(b.id)) ? b.id : null)))).filter(Boolean));
  for (const t of mapped.transcriptions) {
    await target.repo.saveTranscription(t);
    report.transcriptions++;
  }
  for (const p of mapped.proposals.filter((p) => copiedOrPresent.has(p.batchId))) {
    if (await target.repo.saveProposal(p)) report.proposals++;
    else report.problems.push(`proposal ${p.id}: refused (its request id is already used by another proposal)`);
  }
  for (const c of mapped.clarifications.filter((c) => copiedOrPresent.has(c.batchId))) {
    await target.repo.saveClarification(c);
    report.clarifications++;
  }
  return report;
}

/** Compares Supabase with the mapped local data. Returns the differences (empty = identical). */
export async function verifyMigration(source: LocalSource, maps: IdMaps, target: { repo: PostgresRepository; storage: DocumentStorage }): Promise<string[]> {
  const mapped = mapAll(source.db, maps);
  const diffs: string[] = [...mapped.problems];
  const canon = (v: unknown) => JSON.stringify(sortKeys(JSON.parse(JSON.stringify(v ?? null))));
  for (const b of mapped.batches) {
    const stored = await target.repo.getBatch(b.id);
    if (!stored) {
      diffs.push(`document ${b.id}: missing in Supabase`);
      continue;
    }
    if (canon(stored) !== canon(b)) diffs.push(`document ${b.id}: differs from the local copy`);
    const events = await target.repo.listAuditEvents({ batchId: b.id });
    const local = mapped.eventsOf.get(b.id) ?? [];
    if (canon(events.map(normaliseEvent)) !== canon(local.map(normaliseEvent))) diffs.push(`document ${b.id}: audit trail differs (${events.length} vs ${local.length} events)`);
    const orders = mapped.ordersOf.get(b.id) ?? [];
    const storedOrders = await target.repo.getOrders(orders.map((o) => o.id));
    if (canon(storedOrders) !== canon(orders)) diffs.push(`document ${b.id}: draft orders differ`);
    const file = await target.storage.get(b.document.storageKey).catch(() => null);
    if (!file || sha256(file) !== b.document.sha256) diffs.push(`document ${b.id}: stored file missing or different`);
  }
  for (const p of mapped.proposals) {
    const stored = await target.repo.getProposal(p.id);
    if (!stored || canon(stored) !== canon(p)) diffs.push(`proposal ${p.id}: missing or different`);
  }
  return diffs;
}

/** Audit events read back carry explicit nulls where old local events had no field at all. */
function normaliseEvent(e: AuditEvent) {
  return { ...e, requestFingerprint: e.requestFingerprint ?? null, before: e.before ?? null, after: e.after ?? null };
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
