import { promises as fs } from "node:fs";
import path from "node:path";
import type { Batch, OrderDraft } from "@/domain/types";
import type { BatchRepository, BatchVersion, DocumentStorage } from "../ports";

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
}

interface DbShape {
  batches: Record<string, Batch>;
  orders: Record<string, OrderDraft>;
}

export class JsonFileRepository implements BatchRepository {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private file: string) {}

  private async read(): Promise<DbShape> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as DbShape;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { batches: {}, orders: {} };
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

  listBatches() {
    return this.exclusive(async () =>
      Object.values((await this.read()).batches).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    );
  }

  findActiveBySha256(sha256: string) {
    return this.exclusive(async () =>
      Object.values((await this.read()).batches).find(
        (b) => b.document.sha256 === sha256 && b.status !== "cancelled",
      ) ?? null,
    );
  }

  saveBatch(batch: Batch, expected: BatchVersion | null, orders: OrderDraft[] = []) {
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
      db.batches[batch.id] = batch;
      for (const o of orders) db.orders[o.id] = o;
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
}
