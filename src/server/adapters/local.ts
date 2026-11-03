import { promises as fs } from "node:fs";
import path from "node:path";
import type { Clarification, Proposal, Transcription } from "@/domain/actions";
import { isActiveTask, type AgentTask } from "@/domain/agent";
import type { ExtractionRecord } from "@/domain/extraction";
import type { AuditEvent, Batch, OrderDraft } from "@/domain/types";
import type { BatchRepository, BatchVersion, BatchWriteExtras, DocumentStorage } from "../ports";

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
  batches: Record<string, Batch>;
  orders: Record<string, OrderDraft>;
  extractions: Record<string, ExtractionRecord>; // keyed by batchId (latest successful extraction)
  auditEvents: AuditEvent[]; // append-only
  proposals: Record<string, Proposal>;
  transcriptions: Record<string, Transcription>;
  /** Added in v1.5; files written earlier simply lack it and read as empty. */
  clarifications: Record<string, Clarification>;
  agentTasks: Record<string, AgentTask & { requestId?: string | null }>;
}

const EMPTY = (): DbShape => ({ batches: {}, orders: {}, extractions: {}, auditEvents: [], proposals: {}, transcriptions: {}, clarifications: {}, agentTasks: {} });

/** Records created before v1.0 have no orgId; they belong to the local dev organisation. */
export const LEGACY_ORG_ID = "dev-org";
const orgOf = (b: { orgId?: string }) => b.orgId ?? LEGACY_ORG_ID;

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
      if (extras.extraction) db.extractions[extras.extraction.batchId] = extras.extraction;
      if (extras.proposal) db.proposals[extras.proposal.id] = extras.proposal;
      db.auditEvents.push(...(extras.events ?? []));
      await this.write(db);
      return true;
    });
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
}
