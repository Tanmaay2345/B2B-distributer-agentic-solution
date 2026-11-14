import { promises as fs } from "node:fs";
import path from "node:path";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import { isActiveTask, type AgentTask } from "@/domain/agent";
import type { ExtractionRecord } from "@/domain/extraction";
import { ACTIVE_JOB_STATUSES, claimed, completed, dependenciesMet, isClaimable, nextSteps, type DocumentJob, type JobStep, type RunnerTick, type StepCompletion } from "@/domain/jobs";
import type { Catalogue, CatalogueRecord, LiveDraft, LivePlan } from "@/domain/live-drafts";
import type { AuditEvent, Batch, OrderDraft } from "@/domain/types";
import type { BatchRepository, BatchVersion, BatchWriteExtras, DocumentStorage } from "../ports";
import { decideDemoPass, decideProviderCall, decideReservation, usageDays, type DemoPassRequest, type ProviderUsage, type ReadingAttempt, type ReservationOutcome, type ReservationRequest, type VoiceKind, type VoiceReservationRequest } from "@/domain/reading-quota";
import type { ProviderCallRequest, ProviderTokens } from "../ports";

/**
 * Local development adapters (D-012). Single-process, no auth, no RLS:
 * NOT for real distributor data. Files live under DATA_DIR (git-ignored),
 * outside /public, and are only readable through API routes.
 */

const SAFE_KEY = /^[a-zA-Z0-9-]+\.(jpg|png|webp|pdf)$/;

export class LocalDocumentStorage implements DocumentStorage {
  constructor(private dir: string) {}

  private pathFor(key: string): string {
    if (!SAFE_KEY.test(key)) throw new Error("Invalid storage key");
    return path.join(this.dir, key);
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    // "wx": never overwrite an existing document.
    await fs.writeFile(this.pathFor(key), bytes, { flag: "wx", mode: 0o600 });
  }

  async get(key: string): Promise<Uint8Array> {
    return new Uint8Array(await fs.readFile(this.pathFor(key)));
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.pathFor(key), { force: true });
  }
}

interface DbShape {
  readingReservations?: (ReadingAttempt & { id: string; demo: boolean })[];
  readingProviderCalls?: { id: string; calledAt: string; totalTokens: number | null }[];
  readingBlocks?: { day: string; scope: string; window: string; demo: boolean; count: number }[];
  demoPasses?: { networkKey: string; issuedAt: string; nonce: string }[];
  voiceReservations?: (ReadingAttempt & { id: string; demo: boolean; kind: VoiceKind })[];
  voiceProviderCalls?: { id: string; kind: VoiceKind; calledAt: string }[];
  batches: Record<string, Batch>;
  orders: Record<string, OrderDraft>;
  extractions: Record<string, ExtractionRecord>; // keyed by batchId (latest successful extraction)
  auditEvents: AuditEvent[]; // append-only
  proposals: Record<string, Proposal>;
  transcriptions: Record<string, Transcription>;
  /** Added in v1.5; files written earlier simply lack it and read as empty. */
  clarifications: Record<string, Clarification>;
  agentTasks: Record<string, AgentTask & { requestId?: string | null }>;
  /** D-117; files written earlier lack them and read as empty. */
  documentJobs?: Record<string, DocumentJob>;
  documentJobSteps?: Record<string, JobStep>;
  /** D-118. */
  runnerTicks?: RunnerTick[];
  /** D-120. */
  retailerRecords?: Record<string, CatalogueRecord & { orgId: string; createdAt: string; updatedAt: string }>;
  productRecords?: Record<string, CatalogueRecord & { orgId: string; unit: string | null; createdAt: string; updatedAt: string }>;
  retailerAliases?: { orgId: string; aliasKey: string; retailerId: string }[];
  productAliases?: { orgId: string; aliasKey: string; productId: string }[];
}

const EMPTY = (): DbShape => ({ batches: {}, orders: {}, extractions: {}, auditEvents: [], proposals: {}, transcriptions: {}, clarifications: {}, agentTasks: {} });

/** Records created before v1.0 have no orgId; they belong to the local dev organisation. */
export const LEGACY_ORG_ID = "dev-org";
const orgOf = (b: { orgId?: string }) => b.orgId ?? LEGACY_ORG_ID;

function localUsage(db: DbShape, now: Date): ProviderUsage {
  const since = now.getTime() - 24 * 60 * 60 * 1000;
  const recent = (db.readingProviderCalls ?? []).filter((c) => Date.parse(c.calledAt) >= since);
  return { calls: recent.map((c) => Date.parse(c.calledAt)), tokens: recent.reduce((n, c) => n + (c.totalTokens ?? 0), 0) };
}

function localVoiceUsage(db: DbShape, kind: VoiceKind): ProviderUsage {
  return { calls: (db.voiceProviderCalls ?? []).filter((c) => c.kind === kind).map((c) => Date.parse(c.calledAt)), tokens: 0 };
}

export class JsonFileRepository implements BatchRepository {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private file: string) {}

  private async read(): Promise<DbShape> {
    try {
      return { ...EMPTY(), ...(JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<DbShape>) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return EMPTY();
      throw e;
    }
  }

  private async write(db: DbShape): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file); // atomic replace
  }

  /** Serialises all access so read-modify-write cycles cannot interleave within this process. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  getBatch(id: string) {
    return this.exclusive(async () => (await this.read()).batches[id] ?? null);
  }

  listBatches(orgId: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).batches)
        .filter((b) => orgOf(b) === orgId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    );
  }

  findActiveBySha256(sha256: string, orgId: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).batches).find(
        (b) => b.document.sha256 === sha256 && b.status !== "cancelled" && orgOf(b) === orgId,
      ) ?? null,
    );
  }

  saveBatch(batch: Batch, expected: BatchVersion | null, extras: BatchWriteExtras = {}) {
    return this.exclusive(async () => {
      const db = await this.read();
      const current = db.batches[batch.id];
      const matches =
        expected === null
          ? current === undefined
          : current !== undefined &&
            current.revision === expected.revision &&
            current.status === expected.status &&
            current.updatedAt === expected.updatedAt;
      if (!matches) return false;
      if (expected === null) {
        const duplicate = Object.values(db.batches).some(
          (b) => b.id !== batch.id && b.status !== "cancelled" && orgOf(b) === orgOf(batch) && b.document.sha256 === batch.document.sha256,
        );
        if (duplicate) return false;
      }
      if (extras.proposal && extras.proposalExpectedStatus !== undefined && db.proposals[extras.proposal.id]?.status !== extras.proposalExpectedStatus) {
        return false;
      }
      db.batches[batch.id] = batch;
      for (const o of extras.orders ?? []) db.orders[o.id] = o;
      if (extras.liveDrafts) writeLocalPlan(db, extras.liveDrafts);
      if (extras.extraction) db.extractions[extras.extraction.batchId] = extras.extraction;
      if (extras.proposal) db.proposals[extras.proposal.id] = extras.proposal;
      db.auditEvents.push(...(extras.events ?? []));
      await this.write(db);
      return true;
    });
  }

  getCatalogue(orgId: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      return {
        retailers: Object.values(db.retailerRecords ?? {}).filter((r) => r.orgId === orgId).map(({ id, name, nameKey, status }) => ({ id, name, nameKey, status })),
        products: Object.values(db.productRecords ?? {}).filter((r) => r.orgId === orgId).map(({ id, name, nameKey, status, unit }) => ({ id, name, nameKey, status, unit })),
        retailerAliases: Object.fromEntries((db.retailerAliases ?? []).filter((a) => a.orgId === orgId).map((a) => [a.aliasKey, a.retailerId])),
        productAliases: Object.fromEntries((db.productAliases ?? []).filter((a) => a.orgId === orgId).map((a) => [a.aliasKey, a.productId])),
      } satisfies Catalogue;
    });
  }

  listRetailerRecords(orgId: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).retailerRecords ?? {})
        .filter((r) => r.orgId === orgId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(({ id, name, nameKey, status, createdAt, updatedAt }) => ({ id, name, nameKey, status, createdAt, updatedAt })),
    );
  }

  listLiveDrafts(orgId: string, filter: { batchId?: string } = {}) {
    return this.exclusive(async () =>
      Object.values((await this.read()).orders)
        .filter((o) => (o.orgId ?? LEGACY_ORG_ID) === orgId && (!filter.batchId || o.batchId === filter.batchId))
        .map((o) => asLive(o))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.retailerGroupId.localeCompare(b.retailerGroupId)),
    );
  }

  getOrders(ids: string[]) {
    return this.exclusive(async () => {
      const db = await this.read();
      return ids.map((id) => db.orders[id]).filter((o): o is OrderDraft => Boolean(o));
    });
  }

  getOrder(id: string) {
    return this.exclusive(async () => (await this.read()).orders[id] ?? null);
  }

  getExtraction(batchId: string) {
    return this.exclusive(async () => (await this.read()).extractions[batchId] ?? null);
  }

  /** D-084: the same rules as PostgreSQL; `exclusive` makes this one atomic step within the single local process. */
  reserveReading(request: ReservationRequest) {
    return this.exclusive(async () => {
      const db = await this.read();
      const rows = (db.readingReservations ??= []);
      const at = request.now.toISOString();
      for (const r of rows) if (r.status === "reserved" && r.leaseUntil <= at) r.status = "expired";
      const decision = decideReservation(rows, localUsage(db, request.now), request);
      if (decision.ok) {
        rows.push({ id: request.id, orgId: request.orgId, batchId: request.batchId, clientKey: request.clientKey, networkKey: request.networkKey, demo: request.demo, status: "reserved", reservedAt: at, leaseUntil: new Date(request.now.getTime() + request.leaseMs).toISOString() });
      }
      await this.write(db);
      return decision;
    });
  }

  readingCapacity(request: Omit<ReservationRequest, "batchId" | "id" | "userId">) {
    return this.exclusive(async () => {
      const db = await this.read();
      return decideReservation(db.readingReservations ?? [], localUsage(db, request.now), { ...request, id: "", userId: "", batchId: null });
    });
  }

  reserveProviderCall(call: ProviderCallRequest) {
    return this.exclusive(async () => {
      const db = await this.read();
      const decision = decideProviderCall(localUsage(db, call.now), call.limits, call.now);
      if (decision.ok) {
        (db.readingProviderCalls ??= []).push({ id: call.id, calledAt: call.now.toISOString(), totalTokens: null });
        await this.write(db);
      }
      return decision;
    });
  }

  recordProviderUsage(callId: string, usage: ProviderTokens) {
    return this.exclusive(async () => {
      const db = await this.read();
      const c = db.readingProviderCalls?.find((x) => x.id === callId);
      if (c) {
        c.totalTokens = usage.totalTokens;
        await this.write(db);
      }
    });
  }

  recordReadingBlock(b: { day: string; scope: string; window: string; demo: boolean }) {
    return this.exclusive(async () => {
      const db = await this.read();
      const rows = (db.readingBlocks ??= []);
      const row = rows.find((r) => r.day === b.day && r.scope === b.scope && r.window === b.window && r.demo === b.demo);
      if (row) row.count += 1;
      else rows.push({ ...b, count: 1 });
      await this.write(db);
    });
  }

  issueDemoPass(request: DemoPassRequest) {
    return this.exclusive(async () => {
      const db = await this.read();
      const rows = (db.demoPasses ??= []);
      const decision = decideDemoPass(rows, request);
      if (decision.ok) {
        rows.push({ networkKey: request.networkKey, issuedAt: request.now.toISOString(), nonce: request.nonce });
        await this.write(db);
      }
      return decision;
    });
  }

  reserveVoice(request: VoiceReservationRequest) {
    return this.exclusive(async () => {
      const db = await this.read();
      const rows = (db.voiceReservations ??= []);
      const at = request.now.toISOString();
      for (const r of rows) if (r.status === "reserved" && r.leaseUntil <= at) r.status = "expired";
      const decision = decideReservation(rows.filter((r) => r.kind === request.kind), localVoiceUsage(db, request.kind), request);
      if (decision.ok) {
        rows.push({ id: request.id, orgId: request.orgId, batchId: request.batchId, clientKey: request.clientKey, networkKey: request.networkKey, demo: request.demo, kind: request.kind, status: "reserved", reservedAt: at, leaseUntil: new Date(request.now.getTime() + request.leaseMs).toISOString() });
      }
      await this.write(db);
      return decision;
    });
  }

  reserveVoiceCall(call: Omit<ProviderCallRequest, "attempt"> & { kind: VoiceKind }) {
    return this.exclusive(async () => {
      const db = await this.read();
      const decision = decideProviderCall(localVoiceUsage(db, call.kind), call.limits, call.now);
      if (decision.ok) {
        (db.voiceProviderCalls ??= []).push({ id: call.id, kind: call.kind, calledAt: call.now.toISOString() });
        await this.write(db);
      }
      return decision;
    });
  }

  settleVoice(id: string, outcome: ReservationOutcome) {
    return this.exclusive(async () => {
      const db = await this.read();
      const r = db.voiceReservations?.find((x) => x.id === id);
      if (r && (r.status === "reserved" || r.status === "expired")) {
        r.status = outcome;
        await this.write(db);
      }
    });
  }

  readingUsage(since: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const on = (iso: string) => iso.slice(0, 10);
      const group = <T>(rows: T[], key: (r: T) => string) => [...Map.groupBy(rows, key).entries()];
      return usageDays({
        attempts: group((db.readingReservations ?? []).filter((r) => r.reservedAt >= since), (r) => `${on(r.reservedAt)}|${r.demo}|${r.status}`).map(([, rows]) => ({ day: on(rows[0].reservedAt), demo: rows[0].demo, status: rows[0].status, count: rows.length })),
        calls: group((db.readingProviderCalls ?? []).filter((c) => c.calledAt >= since), (c) => on(c.calledAt)).map(([d, rows]) => ({ day: d, count: rows.length, tokens: rows.reduce((n, c) => n + (c.totalTokens ?? 0), 0) })),
        blocks: (db.readingBlocks ?? []).filter((b) => b.day >= on(since)),
        passes: group((db.demoPasses ?? []).filter((p) => p.issuedAt >= since), (p) => on(p.issuedAt)).map(([d, rows]) => ({ day: d, count: rows.length })),
        voice: group((db.voiceReservations ?? []).filter((r) => r.reservedAt >= since), (r) => `${on(r.reservedAt)}|${r.kind}|${r.status}|${r.demo}`).map(([, rows]) => ({ day: on(rows[0].reservedAt), kind: rows[0].kind, status: rows[0].status, demo: rows[0].demo, count: rows.length })),
        voiceCalls: group((db.voiceProviderCalls ?? []).filter((c) => c.calledAt >= since), (c) => `${on(c.calledAt)}|${c.kind}`).map(([, rows]) => ({ day: on(rows[0].calledAt), kind: rows[0].kind, count: rows.length })),
      });
    });
  }

  settleReading(id: string, outcome: ReservationOutcome) {
    return this.exclusive(async () => {
      const db = await this.read();
      const r = db.readingReservations?.find((x) => x.id === id);
      if (r && (r.status === "reserved" || r.status === "expired")) {
        r.status = outcome;
        await this.write(db);
      }
    });
  }

  countPaidUsageSince(orgId: string, since: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const own = Object.values(db.batches).filter((b) => orgOf(b) === orgId);
      const completed = own.reduce((n, b) => n + b.edits.filter((e) => e.action === "extraction_completed" && e.at >= since).length, 0);
      const failed = db.auditEvents.filter((e) => e.orgId === orgId && e.action === "extraction_failed" && e.at >= since).length;
      const inProgress = own.filter((b) => b.status === "extracting").length;
      const transcriptions = Object.values(db.transcriptions).filter((t) => t.orgId === orgId && t.createdAt >= since).length;
      return { readings: completed + failed + inProgress, transcriptions };
    });
  }

  listAuditEvents(filter: { batchId?: string; entityId?: string }) {
    return this.exclusive(async () =>
      (await this.read()).auditEvents.filter(
        (e) => (!filter.batchId || e.batchId === filter.batchId) && (!filter.entityId || e.entity.id === filter.entityId),
      ),
    );
  }

  findAuditEventByRequestId(batchId: string, requestId: string) {
    return this.exclusive(async () => (await this.read()).auditEvents.find((e) => e.batchId === batchId && e.requestId === requestId) ?? null);
  }

  appendAuditEvents(events: AuditEvent[]) {
    return this.exclusive(async () => {
      const db = await this.read();
      db.auditEvents.push(...events);
      await this.write(db);
    });
  }

  getProposal(id: string) {
    return this.exclusive(async () => (await this.read()).proposals[id] ?? null);
  }

  listProposals(batchId: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).proposals)
        .filter((p) => p.batchId === batchId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    );
  }

  findProposalByRequestId(batchId: string, requestId: string) {
    return this.exclusive(async () => Object.values((await this.read()).proposals).find((p) => p.batchId === batchId && p.requestId === requestId) ?? null);
  }

  saveProposal(proposal: Proposal, expectedStatus?: Proposal["status"], events: AuditEvent[] = []) {
    return this.exclusive(async () => {
      const db = await this.read();
      const current = db.proposals[proposal.id];
      if (expectedStatus !== undefined && current?.status !== expectedStatus) return false;
      db.proposals[proposal.id] = proposal;
      db.auditEvents.push(...events);
      await this.write(db);
      return true;
    });
  }

  getClarification(id: string) {
    return this.exclusive(async () => (await this.read()).clarifications[id] ?? null);
  }

  saveClarification(clarification: Clarification, expectedStatus?: Clarification["status"], events: AuditEvent[] = []) {
    return this.exclusive(async () => {
      const db = await this.read();
      if (expectedStatus !== undefined && db.clarifications[clarification.id]?.status !== expectedStatus) return false;
      db.clarifications[clarification.id] = clarification;
      db.auditEvents.push(...events);
      await this.write(db);
      return true;
    });
  }

  purge(before: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      let proposals = 0;
      let transcriptions = 0;
      let clarifications = 0;
      db.readingReservations = db.readingReservations?.filter((r) => r.reservedAt >= before);
      db.readingProviderCalls = db.readingProviderCalls?.filter((c) => c.calledAt >= before);
      db.demoPasses = db.demoPasses?.filter((p) => p.issuedAt >= before);
      db.voiceReservations = db.voiceReservations?.filter((r) => r.reservedAt >= before);
      db.voiceProviderCalls = db.voiceProviderCalls?.filter((c) => c.calledAt >= before);
      for (const [id, c] of Object.entries(db.clarifications)) {
        if (c.createdAt < before) {
          delete db.clarifications[id];
          clarifications++;
        }
      }
      for (const [id, p] of Object.entries(db.proposals)) {
        if (p.createdAt < before) {
          delete db.proposals[id]; // pending ones this old are long past their 15-minute expiry
          proposals++;
        }
      }
      for (const [id, t] of Object.entries(db.transcriptions)) {
        if (t.createdAt < before) {
          delete db.transcriptions[id];
          transcriptions++;
        }
      }
      if (proposals || transcriptions || clarifications) await this.write(db);
      return { proposals, transcriptions, clarifications };
    });
  }

  getTranscription(id: string) {
    return this.exclusive(async () => (await this.read()).transcriptions[id] ?? null);
  }

  findTranscriptionByRequestId(orgId: string, requestId: string) {
    return this.exclusive(async () => Object.values((await this.read()).transcriptions).find((t) => t.orgId === orgId && t.requestId === requestId) ?? null);
  }

  saveTranscription(t: Transcription) {
    return this.exclusive(async () => {
      const db = await this.read();
      db.transcriptions[t.id] = t;
      await this.write(db);
    });
  }

  getAgentTask(id: string) {
    return this.exclusive(async () => {
      const t = (await this.read()).agentTasks[id];
      if (!t) return null;
      const { requestId: _r, ...task } = t;
      return task as AgentTask;
    });
  }

  findAgentTaskByRequestId(orgId: string, userId: string, requestId: string) {
    return this.exclusive(async () => {
      const t = Object.values((await this.read()).agentTasks).find((x) => x.orgId === orgId && x.createdBy === userId && x.requestId === requestId);
      if (!t) return null;
      const { requestId: _r, ...task } = t;
      return task as AgentTask;
    });
  }

  listFollowingAgentTasks(scope: string, limit: number) {
    return this.exclusive(async () =>
      Object.values((await this.read()).agentTasks)
        .filter((t) => t.state === "executing" && t.following && t.following.scope === scope)
        .map(({ requestId: _r, ...task }) => task as AgentTask)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        .slice(0, limit),
    );
  }

  listAgentTasks(orgId: string, userId: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).agentTasks)
        .filter((t) => t.orgId === orgId && t.createdBy === userId)
        .map(({ requestId: _r, ...task }) => task as AgentTask)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    );
  }

  /**
   * The active-task check and the insert happen inside one `exclusive` section, so within this
   * process no other request can insert between them (P1). Not safe across processes: two
   * server processes sharing the file could both insert (single-process adapter, D-012).
   */
  insertAgentTask(task: AgentTask, events: AuditEvent[], requestId: string | null, now: Date) {
    return this.exclusive(async () => {
      const db = await this.read();
      const mine = Object.values(db.agentTasks).filter((t) => t.orgId === task.orgId && t.createdBy === task.createdBy);
      const same = requestId ? mine.find((t) => t.requestId === requestId) : undefined;
      if (same) return { ok: false as const, reason: "duplicate_request" as const, taskId: same.id };
      const active = mine.find((t) => isActiveTask(t, now));
      if (active) return { ok: false as const, reason: "active" as const, activeTaskId: active.id };
      if (db.agentTasks[task.id]) throw new Error("Agent task id already exists");
      db.agentTasks[task.id] = { ...task, requestId };
      db.auditEvents.push(...events);
      await this.write(db);
      return { ok: true as const };
    });
  }

  saveAgentTask(task: AgentTask, expectedRevision: number, events: AuditEvent[] = [], now?: Date) {
    return this.exclusive(async () => {
      const db = await this.read();
      const current = db.agentTasks[task.id];
      if (current?.revision !== expectedRevision) return { ok: false as const, reason: "revision" as const };
      if (now && isActiveTask(task, now)) {
        const other = Object.values(db.agentTasks).find((t) => t.id !== task.id && t.orgId === task.orgId && t.createdBy === task.createdBy && isActiveTask(t, now));
        if (other) return { ok: false as const, reason: "active" as const, activeTaskId: other.id };
      }
      db.agentTasks[task.id] = { ...task, requestId: current.requestId ?? null };
      db.auditEvents.push(...events);
      await this.write(db);
      return { ok: true as const };
    });
  }
  // -------------------------------------------------------------------------
  // Document jobs (D-117). One process at a time (exclusive), like the rest of this store: enough for development and
  // tests; the PostgreSQL adapter gives the same guarantees across servers.

  createJob(job: DocumentJob, first: JobStep, supersede?: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const jobs = (db.documentJobs ??= {});
      const steps = (db.documentJobSteps ??= {});
      const active = Object.values(jobs).find((j) => j.batchId === job.batchId && ACTIVE_JOB_STATUSES.has(j.status));
      if (active && active.id !== supersede) return { ok: false as const, reason: "active" as const, activeJobId: active.id };
      if (jobs[job.id] || steps[first.id]) throw new Error("Document job id already exists");
      if (active) endLocalJob(db, active.id, "superseded", job.createdAt, null);
      jobs[job.id] = job;
      steps[first.id] = first;
      await this.write(db);
      return { ok: true as const };
    });
  }

  getJob(id: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const job = db.documentJobs?.[id];
      return job ? { job, steps: stepsOf(db, id) } : null;
    });
  }

  listJobs(orgId: string, batchId: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      return Object.values(db.documentJobs ?? {})
        .filter((j) => j.orgId === orgId && j.batchId === batchId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((job) => ({ job, steps: stepsOf(db, job.id) }));
    });
  }

  claimStep(filter: { jobId?: string; batchId?: string; scope?: string }, claimId: string, now: Date, leaseMs: number) {
    return this.exclusive(async () => {
      const db = await this.read();
      const jobs = db.documentJobs ?? {};
      const due = Object.values(db.documentJobSteps ?? {})
        .filter((s) => {
          const job = jobs[s.jobId];
          return (
            job &&
            ACTIVE_JOB_STATUSES.has(job.status) &&
            (!filter.jobId || job.id === filter.jobId) &&
            (!filter.batchId || job.batchId === filter.batchId) &&
            (!filter.scope || job.runnerScope === filter.scope) &&
            isClaimable(s, now) &&
            dependenciesMet(s, stepsOf(db, s.jobId))
          );
        })
        .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt) || a.seq - b.seq)[0];
      if (!due) return null;
      const step = claimed(due, claimId, now, leaseMs);
      db.documentJobSteps![step.id] = step;
      const job = { ...jobs[step.jobId], status: "running" as const, updatedAt: now.toISOString() };
      db.documentJobs![job.id] = job;
      await this.write(db);
      return { job, step, claimId };
    });
  }

  renewStepLease(stepId: string, claimId: string, until: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const step = db.documentJobSteps?.[stepId];
      if (!step || step.status !== "running" || step.claimId !== claimId) return false;
      db.documentJobSteps![stepId] = { ...step, leaseUntil: until };
      await this.write(db);
      return true;
    });
  }

  completeStep(stepId: string, claimId: string, completion: StepCompletion, now: Date) {
    return this.exclusive(async () => {
      const db = await this.read();
      const step = db.documentJobSteps?.[stepId];
      const job = step && db.documentJobs?.[step.jobId];
      if (!step || !job || step.status !== "running" || step.claimId !== claimId || !ACTIVE_JOB_STATUSES.has(job.status)) return false;
      const next = nextSteps(completion);
      for (const n of next) {
        if (db.documentJobSteps![n.id]) throw new Error("Document job step id already exists");
        if (stepsOf(db, job.id).some((x) => x.step === n.step && x.stepKey === n.stepKey)) throw new Error("A job has one instance of a step per key");
      }
      db.documentJobSteps![stepId] = completed(step, completion, now);
      const at = now.toISOString();
      for (const n of next) db.documentJobSteps![n.id] = n;
      if (completion.status !== "retry" && completion.job) {
        const j = completion.job;
        db.documentJobs![job.id] = { ...job, status: j.status ?? job.status, failureCategory: j.failureCategory ?? job.failureCategory, path: ("path" in j && j.path) || job.path, updatedAt: at };
      } else if (completion.status === "retry" && completion.deferred && job.status === "running") {
        db.documentJobs![job.id] = { ...job, status: "queued", updatedAt: at }; // D-129: waiting its turn, back in the queue
      } else db.documentJobs![job.id] = { ...job, updatedAt: at };
      await this.write(db);
      return true;
    });
  }

  recordRunnerTick(tick: RunnerTick) {
    return this.exclusive(async () => {
      const db = await this.read();
      (db.runnerTicks ??= []).push(tick);
      await this.write(db);
    });
  }

  purgeRunnerTicks(before: string) {
    return this.exclusive(async () => {
      const db = await this.read();
      const kept = (db.runnerTicks ?? []).filter((t) => t.startedAt >= before);
      const removed = (db.runnerTicks ?? []).length - kept.length;
      if (removed) {
        db.runnerTicks = kept;
        await this.write(db);
      }
      return removed;
    });
  }

  async listRecentJobs(scope: string, since: string, limit: number) {
    const db = await this.read();
    const jobs = Object.values(db.documentJobs ?? {})
      .filter((j) => j.runnerScope === scope && j.createdAt >= since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
    return jobs.map((job) => ({ job, steps: stepsOf(db, job.id) }));
  }

  async jobQueueStats(scope: string, now: Date) {
    const db = await this.read();
    const at = now.toISOString();
    const jobs = Object.values(db.documentJobs ?? {}).filter((j) => j.runnerScope === scope && ACTIVE_JOB_STATUSES.has(j.status));
    const ids = new Set(jobs.map((j) => j.id));
    const steps = Object.values(db.documentJobSteps ?? {}).filter((st) => ids.has(st.jobId));
    const due = steps.filter((st) => st.status === "pending" && st.nextRunAt <= at);
    return {
      dueSteps: due.length,
      oldestDueAt: due.map((st) => st.nextRunAt).sort()[0] ?? null,
      runningSteps: steps.filter((st) => st.status === "running" && (st.leaseUntil ?? "") >= at).length,
      expiredLeases: steps.filter((st) => st.status === "running" && (st.leaseUntil ?? "") < at).length,
      queuedJobs: jobs.filter((j) => j.status === "queued").length,
      oldestQueuedAt: jobs.filter((j) => j.status === "queued").map((j) => j.createdAt).sort()[0] ?? null,
    };
  }

    listRunnerTicks(limit: number) {
    return this.exclusive(async () => [...((await this.read()).runnerTicks ?? [])].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit));
  }

  endJob(jobId: string, to: "cancelled" | "superseded" | "failed", now: Date, failureCategory: DocumentJob["failureCategory"] = null) {
    return this.exclusive(async () => {
      const db = await this.read();
      const job = db.documentJobs?.[jobId];
      if (!job || !ACTIVE_JOB_STATUSES.has(job.status)) return false;
      endLocalJob(db, jobId, to, now.toISOString(), failureCategory);
      await this.write(db);
      return true;
    });
  }
}

function stepsOf(db: DbShape, jobId: string): JobStep[] {
  return Object.values(db.documentJobSteps ?? {}).filter((s) => s.jobId === jobId).sort((a, b) => a.seq - b.seq);
}

/** Ends a job and cancels its unfinished steps, so their workers' claims no longer hold. */
function endLocalJob(db: DbShape, jobId: string, to: DocumentJob["status"], at: string, failureCategory: DocumentJob["failureCategory"]) {
  const job = db.documentJobs![jobId];
  db.documentJobs![jobId] = { ...job, status: to, failureCategory: failureCategory ?? job.failureCategory, updatedAt: at };
  for (const s of stepsOf(db, jobId)) {
    if (s.status === "pending" || s.status === "running") db.documentJobSteps![s.id] = { ...s, status: "cancelled", claimId: null, leaseUntil: null, finishedAt: at };
  }
}

/** Drafts written before D-120 were all created by an approval. */
function asLive(o: OrderDraft | LiveDraft): LiveDraft {
  if ("reviewState" in o) return o;
  return { ...o, reviewState: "approved", retailerId: null, basedOnRevision: o.batchRevision, lines: o.lines.map((l) => ({ ...l, productId: null, matchState: "matched" as const })) };
}

/** The Persistence Service's writes in the local store (D-120), with the same rules as the PostgreSQL adapter. */
function writeLocalPlan(db: DbShape, plan: LivePlan) {
  const at = plan.drafts[0]?.createdAt ?? new Date().toISOString();
  const retailers = (db.retailerRecords ??= {});
  const products = (db.productRecords ??= {});
  for (const r of plan.retailers) {
    const same = Object.values(retailers).find((x) => x.orgId === plan.orgId && x.nameKey === r.nameKey);
    if (same) same.updatedAt = at;
    else retailers[r.id] = { id: r.id, name: r.name, nameKey: r.nameKey, status: "unconfirmed", orgId: plan.orgId, createdAt: at, updatedAt: at };
  }
  for (const p of plan.products) {
    const same = Object.values(products).find((x) => x.orgId === plan.orgId && x.nameKey === p.nameKey);
    if (same) same.updatedAt = at;
    else products[p.id] = { id: p.id, name: p.name, nameKey: p.nameKey, status: "unconfirmed", unit: p.unit ?? null, orgId: plan.orgId, createdAt: at, updatedAt: at };
  }
  const ids = new Set(plan.drafts.map((d) => d.id));
  for (const o of Object.values(db.orders)) {
    if (o.batchId === plan.batchId && !ids.has(o.id) && asLive(o).reviewState !== "approved") delete db.orders[o.id];
  }
  for (const d of plan.drafts) {
    const existing = db.orders[d.id];
    if (existing && asLive(existing).reviewState === "approved") continue; // approved drafts are kept exactly as approved
    if (Object.values(db.orders).some((o) => o.id !== d.id && o.batchId === d.batchId && o.retailerGroupId === d.retailerGroupId)) throw new Error("one draft per retailer section");
    if (d.reviewState === "approved" && d.lines.some((l) => l.itemName === null || l.qnty === null || l.unit === null)) throw new Error("an approved draft order needs a product, quantity and unit on every line");
    db.orders[d.id] = d as unknown as OrderDraft;
  }
  if (plan.approve) {
    for (const d of plan.drafts) {
      if (d.retailerId && retailers[d.retailerId]?.status === "unconfirmed") retailers[d.retailerId] = { ...retailers[d.retailerId], status: "active", updatedAt: at };
      for (const l of d.lines) if (l.productId && products[l.productId]?.status === "unconfirmed") products[l.productId] = { ...products[l.productId], status: "active", updatedAt: at };
    }
  }
}
