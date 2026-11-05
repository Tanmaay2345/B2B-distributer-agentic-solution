import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Actor } from "@/domain/types";
import { GeminiExtractor, type GeminiClient } from "../extractors/gemini";
import { ExtractionError, type BatchRepository, type DocumentStorage, type Extractor } from "../ports";
import { BatchService, DEFAULT_READING_LIMITS, type ReadingLimitsConfig } from "../service";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * D-084: every quota rule against the real PostgreSQL schema. Separate repositories have separate connection pools, the
 * way separate serverless instances do, so nothing here can pass through an in-memory counter. Each blocked case also
 * proves the provider was not called. No real provider, no network.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();

/** A PNG header for a 100 × 100 image; the salt makes each file distinct. */
const PNG = (salt: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 100, salt & 255, salt >> 8]);
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Gupta Kirana"), delivery_date_or_instructions: { status: "missing", value: null, raw: null }, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("cs"), selling_rate: f("50"), discount_or_scheme: { status: "missing", value: null, raw: null } }] }],
  unassigned_rows: [],
  document_notes: [],
};

describe.skipIf(!hasPostgres)("paid reading quota on PostgreSQL (D-084)", () => {
  let db: TestDatabase;
  let dir: string;
  let storage: DocumentStorage;
  let clock: Date;
  let extract: ReturnType<typeof vi.fn>;
  let extra: PostgresRepository[];
  let demoOrg: string;
  let demoUser: string;
  let salt = 0;
  const provider = () => ({ provider: "gemini", model: "spy", demo: false, extract: extract as Extractor["extract"] }) satisfies Extractor;
  const limits = (over: Partial<{ [K in keyof ReadingLimitsConfig]: Partial<ReadingLimitsConfig[K]> }> = {}): ReadingLimitsConfig => {
    const roomy = { ...DEFAULT_READING_LIMITS, global: { perDay: 1000, perMinute: 1000, concurrent: 1000 }, provider: { perDay: 1000, perMinute: 1000, tokensPerDay: 1_000_000_000 }, demo: { perDay: 1000, perMinute: 1000, concurrent: 1000 }, demoVisitor: { perDay: 1000, perMinute: 1000 }, demoNetwork: { perDay: 1000, perMinute: 1000 }, organisation: { perDay: 1000, perMinute: 1000, concurrent: 1000 }, user: { perDay: 1000, perMinute: 1000 }, document: { perDay: 1000 } };
    return Object.fromEntries(Object.entries(roomy).map(([k, v]) => [k, { ...v, ...over[k as keyof ReadingLimitsConfig] }])) as unknown as ReadingLimitsConfig;
  };
  /** A separate "serverless instance": its own service and its own database connections. */
  const instance = (l: ReadingLimitsConfig, repo?: BatchRepository) => {
    let r = repo;
    if (!r) {
      const own = PostgresRepository.connect(db.url);
      extra.push(own);
      r = own;
    }
    return new BatchService({ storage, repo: r, extractor: provider(), now: () => clock, readingLimits: l, demoLimits: { readingsPerDay: l.demo.perDay, voicePerDay: 60, readingsPerMinute: l.demo.perMinute }, orgLimits: { readingsPerDay: l.organisation.perDay, voicePerDay: 500 } });
  };
  /** A demo visitor: a browser's pass, on a network (its own, unless they share one). */
  const visitor = (pass: string, network = `net-${pass}`): Actor => ({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, clientKey: `pass:${pass}`, networkKey: `network:${network}` });
  const upload = async (svc: BatchService, actor: Actor) => svc.forActor(actor).upload({ bytes: PNG(++salt), originalName: `slip-${salt}.png` });
  const read = async (svc: BatchService, actor: Actor) => {
    const b = await upload(svc, actor);
    const s = svc.forActor(actor);
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    return s.view(b.id);
  };
  const statuses = async () => (await db.sql`select status, count(*)::int as n from reading_reservations group by status`).reduce<Record<string, number>>((m, r) => ({ ...m, [r.status as string]: r.n as number }), {});
  const later = (ms: number) => (clock = new Date(clock.getTime() + ms));
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;

  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(path.join(tmpdir(), "quota-"));
    storage = new LocalDocumentStorage(path.join(dir, "docs"));
    ({ orgId: demoOrg, userId: demoUser } = await db.addAccount("SYNTHETIC TEST Demo"));
  });
  afterAll(async () => {
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    clock = new Date("2026-11-05T10:00:00.000Z");
    extract = vi.fn(async () => structuredClone(SLIP));
    extra = [];
    await db.sql`truncate reading_reservations, reading_blocks, demo_passes, batches cascade`;
  });
  afterEach(async () => {
    await Promise.all(extra.map((r) => r.close()));
    vi.restoreAllMocks();
  });

  it("1. a permitted demo upload reads automatically, once, and is recorded as succeeded", async () => {
    const v = await read(instance(limits()), visitor("a"));
    expect(v.batch.status).toBe("in_review");
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await statuses()).toEqual({ succeeded: 1 });
  });

  it("2. a visitor over the per-minute limit is refused across instances, with when to retry", async () => {
    const l = limits({ demoVisitor: { perMinute: 1 } });
    await read(instance(l), visitor("a"));
    const other = instance(l);
    const b = await upload(other, visitor("a"));
    const refused = await other.forActor(visitor("a")).startReading(b.id, { allowPaid: true }).catch((e) => e);
    expect(refused).toMatchObject({ code: "RATE_LIMITED", details: { retryAfterSeconds: 60 } });
    expect(refused.message).toContain("Try again in about a minute");
    expect((await other.forActor(visitor("a")).view(b.id)).batch.status).toBe("uploaded");
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("2b. the demo's per-minute limit holds for all visitors together", async () => {
    const l = limits({ demo: { perMinute: 2 } });
    await read(instance(l), visitor("a"));
    await read(instance(l), visitor("b"));
    await expect(read(instance(l), visitor("c"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("3. over the daily limit the demo says so and when, and Gemini is not called", async () => {
    const l = limits({ demo: { perDay: 2 } });
    await read(instance(l), visitor("a"));
    later(MIN);
    await read(instance(l), visitor("b"));
    later(MIN);
    const refused = await read(instance(l), visitor("c")).catch((e) => e);
    expect(refused.code).toBe("RATE_LIMITED");
    expect(refused.message).toContain("The demo reading limit has been reached");
    expect(refused.message).toContain("Try again in about 24 hours");
    expect(refused.message).not.toMatch(/\b2\b/); // limits are not named
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("4. new sessions and new addresses cannot get past the demo's own limit", async () => {
    const l = limits({ demo: { perDay: 3 }, demoVisitor: { perDay: 1 } });
    const results: string[] = [];
    for (let i = 0; i < 8; i++) {
      later(MIN); // a fresh instance, a fresh "session", a fresh address every time
      results.push(await read(instance(l), visitor(`rotating-${i}`)).then(() => "read", (e) => e.code));
    }
    expect(results.filter((r) => r === "read")).toHaveLength(3);
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it("4b. the same visitor in a new session is the same visitor", async () => {
    const l = limits({ demoVisitor: { perDay: 1 } });
    await read(instance(l), visitor("a"));
    later(5 * MIN);
    await expect(read(instance(l), visitor("a"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("5. simultaneous requests from many instances cannot exceed the global budget", async () => {
    const l = limits({ global: { perDay: 3 } });
    const orgs = await Promise.all([1, 2, 3, 4].map(() => db.addAccount("Org")));
    const instances = [0, 1, 2, 3].map(() => instance(l));
    const work = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const actor = { orgId: orgs[i % 4].orgId, userId: orgs[i % 4].userId };
        const svc = instances[i % 4];
        return { svc, actor, id: (await upload(svc, actor)).id };
      }),
    );
    const started = await Promise.allSettled(work.map((w) => w.svc.forActor(w.actor).startReading(w.id, { allowPaid: true })));
    const won = started.filter((s) => s.status === "fulfilled");
    expect(won).toHaveLength(3);
    await Promise.all(won.map((s) => (s as PromiseFulfilledResult<{ finish(): Promise<unknown> }>).value.finish()));
    expect(extract).toHaveBeenCalledTimes(3);
    expect(await statuses()).toEqual({ succeeded: 3 });
  });

  it("5b. the concurrency limit holds while readings run, and frees when they end", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    extract.mockImplementation(async () => {
      await gate;
      return structuredClone(SLIP);
    });
    const l = limits({ global: { concurrent: 2 } });
    const { orgId, userId } = await db.addAccount("Org");
    const actor = { orgId, userId };
    const svc = instance(l);
    const ids = [await upload(svc, actor), await upload(svc, actor), await upload(svc, actor)].map((b) => b.id);
    const s = svc.forActor(actor);
    const running = [await s.startReading(ids[0], { allowPaid: true }), await s.startReading(ids[1], { allowPaid: true })].map((r) => r.finish());
    await expect(s.startReading(ids[2], { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    release();
    await Promise.all(running);
    await (await s.startReading(ids[2], { allowPaid: true })).finish();
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it("6. two simultaneous requests for one document read it once and take one slot", async () => {
    const l = limits();
    const [one, two] = [instance(l), instance(l)];
    const actor = visitor("a");
    const b = await upload(one, actor);
    const results = await Promise.allSettled([one, two].map((s) => s.forActor(actor).startReading(b.id, { allowPaid: true })));
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code).toMatch(/INVALID_STATE|CONFLICT/);
    await (won[0] as PromiseFulfilledResult<{ finish(): Promise<unknown> }>).value.finish();
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await statuses()).succeeded).toBe(1);
    expect((await statuses()).reserved).toBeUndefined();
  });

  it("7. an invalid file never reaches a reservation or Gemini", async () => {
    const s = instance(limits()).forActor(visitor("a"));
    await expect(s.upload({ bytes: new TextEncoder().encode("<html>not a slip</html>"), originalName: "x.png" })).rejects.toMatchObject({ code: "UNSUPPORTED_TYPE" });
    await expect(s.upload({ bytes: new Uint8Array(0), originalName: "x.png" })).rejects.toMatchObject({ code: "EMPTY_FILE" });
    const huge = new Uint8Array(5 * 1024 * 1024);
    huge.set(PNG(1));
    await expect(s.upload({ bytes: huge, originalName: "x.png" })).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(extract).not.toHaveBeenCalled();
    expect(await statuses()).toEqual({});
  });

  it("8. a Gemini error is a failed attempt: never a success, and it stays counted", async () => {
    extract.mockRejectedValue(new ExtractionError("Gemini is temporarily unavailable."));
    const v = await read(instance(limits()), visitor("a"));
    expect(v.batch.status).toBe("extraction_failed");
    expect(v.batch.review).toBeNull();
    expect(await statuses()).toEqual({ failed: 1 });
  });

  it("8b. a failure before Gemini was called gives the quota back", async () => {
    const svc = instance(limits({ demo: { perDay: 1 } }));
    const b = await upload(svc, visitor("a"));
    const started = await svc.forActor(visitor("a")).startReading(b.id, { allowPaid: true });
    vi.spyOn(storage, "get").mockRejectedValueOnce(new Error("storage down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await started.finish();
    expect(extract).not.toHaveBeenCalled();
    expect(await statuses()).toEqual({ released: 1 });
    later(MIN);
    await expect(read(svc, visitor("a"))).resolves.toBeTruthy(); // the one daily slot is still free
  });

  it("9. when the quota store fails, nothing goes to Gemini (fail closed), on the real database", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const svc = instance(limits());
    const b = await upload(svc, visitor("a"));
    await db.sql`alter table reading_reservations rename to reading_reservations_away`;
    try {
      await expect(svc.forActor(visitor("a")).startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      await expect(svc.forActor(visitor("a")).checkUploadCapacity()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    } finally {
      await db.sql`alter table reading_reservations_away rename to reading_reservations`;
    }
    expect(extract).not.toHaveBeenCalled();
    expect((await svc.forActor(visitor("a")).view(b.id)).batch.status).toBe("uploaded");
    await (await svc.forActor(visitor("a")).startReading(b.id, { allowPaid: true })).finish(); // and it recovers
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("10. a legitimate visitor can read again once the limit resets", async () => {
    const l = limits({ demo: { perDay: 1 } });
    await read(instance(l), visitor("a"));
    later(MIN);
    await expect(read(instance(l), visitor("a"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    later(DAY);
    await expect(read(instance(l), visitor("a"))).resolves.toMatchObject({ batch: { status: "in_review" } });
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("11. a signed-in organisation uses its own quota, unaffected by an exhausted demo", async () => {
    const l = limits({ demo: { perDay: 1 }, organisation: { perDay: 2 } });
    await read(instance(l), visitor("a"));
    later(MIN);
    await expect(read(instance(l), visitor("b"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const { orgId, userId } = await db.addAccount("Real Distributor");
    const actor = { orgId, userId };
    await read(instance(l), actor);
    await read(instance(l), actor);
    await expect(read(instance(l), actor)).rejects.toMatchObject({ code: "RATE_LIMITED", message: expect.stringContaining("Your reading limit") });
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it("12. a demo visitor cannot see or read another organisation's document", async () => {
    const svc = instance(limits());
    const { orgId, userId } = await db.addAccount("Real Distributor");
    const theirs = await upload(svc, { orgId, userId });
    const s = svc.forActor(visitor("a"));
    await expect(s.view(theirs.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.document(theirs.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.startReading(theirs.id, { allowPaid: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.runExtraction(theirs.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await s.list()).map((b) => b.id)).not.toContain(theirs.id);
    expect(extract).not.toHaveBeenCalled();
    expect(await statuses()).toEqual({});
  });

  it("the agent path and the internal path are gated the same way", async () => {
    const l = limits({ demo: { perDay: 1 } });
    const svc = instance(l);
    await read(svc, visitor("a"));
    later(MIN);
    const b = await upload(svc, visitor("a"));
    await expect(svc.forActor(visitor("a")).runExtraction(b.id)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const orgLimited = instance(limits({ organisation: { perDay: 1 } }));
    await expect(orgLimited.runExtraction(b.id)).rejects.toMatchObject({ code: "RATE_LIMITED" }); // the batch's own organisation
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("cancelling mid-read and uploading again cannot get free readings", async () => {
    const l = limits({ demo: { perDay: 2 } });
    const svc = instance(l);
    const s = svc.forActor(visitor("a"));
    const bytes = PNG(9000);
    for (let i = 0; i < 2; i++) {
      const b = await s.upload({ bytes, originalName: "same.png" });
      const started = await s.startReading(b.id, { allowPaid: true });
      await s.cancel(b.id);
      await started.finish();
      later(MIN);
    }
    const again = await s.upload({ bytes, originalName: "same.png" }).catch((e) => e);
    expect(again.code ?? "uploaded").toBe("uploaded");
    await expect(s.startReading(again.id, { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(extract).toHaveBeenCalledTimes(2);
    expect(await statuses()).toEqual({ succeeded: 2 });
  });

  it("retrying one failing document cannot drain the budget", async () => {
    extract.mockRejectedValue(new ExtractionError("no"));
    const svc = instance(limits({ document: { perDay: 2 } }));
    const s = svc.forActor(visitor("a"));
    const b = await upload(svc, visitor("a"));
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    later(MIN);
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    later(MIN);
    await expect(s.startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED", message: expect.stringContaining("tried several times") });
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("a reading abandoned by a dead server frees its slot after the lease but stays counted", async () => {
    const svc = instance(limits({ global: { concurrent: 1 } }));
    const { orgId, userId } = await db.addAccount("Org");
    const actor = { orgId, userId };
    const [a, b] = [await upload(svc, actor), await upload(svc, actor)];
    await svc.forActor(actor).startReading(a.id, { allowPaid: true }); // never finished: the instance died
    await expect(svc.forActor(actor).startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    later(5 * MIN + 1);
    await (await svc.forActor(actor).startReading(b.id, { allowPaid: true })).finish();
    expect(await statuses()).toEqual({ expired: 1, succeeded: 1 });
  });

  it("the demo refuses an upload it cannot read before storing it, and invents no document", async () => {
    const l = limits({ demo: { perDay: 1 } });
    const svc = instance(l);
    await read(svc, visitor("a"));
    later(MIN);
    await expect(svc.forActor(visitor("b")).checkUploadCapacity()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const { orgId, userId } = await db.addAccount("Real Distributor");
    await expect(svc.forActor({ orgId, userId }).checkUploadCapacity()).resolves.toBeUndefined();
  });

  it("clients have no access to the table, and a reservation id cannot be replayed into a second outcome", async () => {
    const [{ select, ins }] = await db.sql`select has_table_privilege('authenticated', 'public.reading_reservations', 'select') as select, has_table_privilege('anon', 'public.reading_reservations', 'insert') as ins`;
    expect([select, ins]).toEqual([false, false]);
    await read(instance(limits()), visitor("a"));
    const [{ id }] = await db.sql`select id from reading_reservations`;
    await db.repo.settleReading(String(id), "released", clock.toISOString());
    expect(await statuses()).toEqual({ succeeded: 1 });
  });

  describe("the hard cap on real provider calls (D-085)", () => {
    /** The real Gemini adapter with its real retry loop; only the network is fake. */
    const gemini = (create: (n: number) => Promise<unknown>) => {
      let n = 0;
      const send = vi.fn(async () => create(++n));
      const extractor = new GeminiExtractor({ apiKey: "fake-test-key", client: { interactions: { create: send } } as unknown as GeminiClient, sleep: async () => {}, random: () => 0 });
      return { extractor, send };
    };
    const answer = () => Promise.resolve({ status: "completed", output_text: JSON.stringify(SLIP), usage: { total_tokens: 1000, total_input_tokens: 700, total_output_tokens: 300 } });
    const busy = () => Promise.reject(Object.assign(new Error("high demand"), { status: 503 }));
    const withExtractor = (l: ReadingLimitsConfig, extractor: Extractor) => {
      const own = PostgresRepository.connect(db.url);
      extra.push(own);
      return new BatchService({ storage, repo: own, extractor, now: () => clock, readingLimits: l, demoLimits: { readingsPerDay: l.demo.perDay, voicePerDay: 60, readingsPerMinute: l.demo.perMinute }, orgLimits: { readingsPerDay: l.organisation.perDay, voicePerDay: 500 } });
    };
    const calls = async () => (await db.sql`select count(*)::int as n from reading_provider_calls`)[0].n as number;

    it("a retry is a call: the cap counts requests sent, not readings", async () => {
      const { extractor, send } = gemini((n) => (n === 1 ? busy() : answer()));
      await read(withExtractor(limits(), extractor), visitor("a"));
      expect(send).toHaveBeenCalledTimes(2);
      expect(await calls()).toBe(2);
      expect(await statuses()).toEqual({ succeeded: 1 });
    });

    it("a retry the cap refuses is not sent, and the document ends failed, never read", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { extractor, send } = gemini(() => busy());
      const v = await read(withExtractor(limits({ provider: { perDay: 1 } }), extractor), visitor("a"));
      expect(send).toHaveBeenCalledTimes(1);
      expect(v.batch.status).toBe("extraction_failed");
      expect(await calls()).toBe(1);
      expect(await statuses()).toEqual({ failed: 1 });
    });

    it("the cap also stops new readings before they start, whatever the reading limits say", async () => {
      const { extractor, send } = gemini(() => answer());
      const l = limits({ provider: { perDay: 1 } });
      await read(withExtractor(l, extractor), visitor("a"));
      later(MIN);
      await expect(read(withExtractor(l, extractor), visitor("b"))).rejects.toMatchObject({ code: "RATE_LIMITED", message: expect.stringContaining("reading limit has been reached") });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("under simultaneous reads the cap is exact, and unsent readings cost nothing", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { extractor, send } = gemini(() => answer());
      const l = limits({ provider: { perDay: 5 } });
      const { orgId, userId } = await db.addAccount("Org");
      const actor = { orgId, userId };
      const svcs = [0, 1, 2, 3].map(() => withExtractor(l, extractor));
      const ids = await Promise.all(Array.from({ length: 16 }, (_, i) => upload(svcs[i % 4], actor).then((b) => ({ svc: svcs[i % 4], id: b.id }))));
      const started = await Promise.all(ids.map((d) => d.svc.forActor(actor).startReading(d.id, { allowPaid: true })));
      const results = await Promise.all(started.map((s) => s.finish()));
      expect(send).toHaveBeenCalledTimes(5);
      expect(await calls()).toBe(5);
      expect(results.filter((b) => b.status === "in_review")).toHaveLength(5);
      expect(results.filter((b) => b.status === "extraction_failed")).toHaveLength(11);
      expect(await statuses()).toEqual({ succeeded: 5, released: 11 });
    });

    it("the token budget stops further calls once the provider has reported that much", async () => {
      const { extractor, send } = gemini(() => answer());
      const l = limits({ provider: { tokensPerDay: 1500 } });
      await read(withExtractor(l, extractor), visitor("a"));
      await read(withExtractor(l, extractor), visitor("b"));
      expect((await db.sql`select sum(total_tokens)::int as t from reading_provider_calls`)[0].t).toBe(2000); // the overshoot is at most one request
      await expect(read(withExtractor(l, extractor), visitor("c"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("the token budget is not a hard cap: requests already in flight pass it, and only the next one stops", async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const { extractor, send } = gemini(async () => {
        await gate;
        return { status: "completed", output_text: JSON.stringify(SLIP), usage: { total_tokens: 1000 } };
      });
      const l = limits({ provider: { tokensPerDay: 1 } }); // would stop after a single token, if it could know
      const { orgId, userId } = await db.addAccount("Org");
      const actor = { orgId, userId };
      const svc = withExtractor(l, extractor);
      const docs = [await upload(svc, actor), await upload(svc, actor), await upload(svc, actor)];
      const started = await Promise.all(docs.map((d) => svc.forActor(actor).startReading(d.id, { allowPaid: true })));
      const running = started.map((s) => s.finish());
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
      release();
      await Promise.all(running);
      expect((await db.sql`select sum(total_tokens)::int as t from reading_provider_calls`)[0].t).toBe(3000); // far over the budget
      await expect(read(svc, actor)).rejects.toMatchObject({ code: "RATE_LIMITED" }); // the next one is what stops
      expect(send).toHaveBeenCalledTimes(3);
    });

    it("if the call cap cannot be checked, nothing is sent", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { extractor, send } = gemini(() => answer());
      const svc = withExtractor(limits(), extractor);
      const b = await upload(svc, visitor("a"));
      const started = await svc.forActor(visitor("a")).startReading(b.id, { allowPaid: true });
      await db.sql`alter table reading_provider_calls rename to reading_provider_calls_away`;
      try {
        const done = await started.finish();
        expect(done.status).toBe("extraction_failed");
        expect(done.extraction?.error).toContain("temporarily unavailable");
      } finally {
        await db.sql`alter table reading_provider_calls_away rename to reading_provider_calls`;
      }
      expect(send).not.toHaveBeenCalled();
      expect(await statuses()).toEqual({ released: 1 });
    });
  });

  describe("visitors, networks and passes (D-085)", () => {
    const solve = (challenge: string, difficulty: number) => {
      for (let n = 0; ; n++) {
        const hash = createHash("sha256").update(`${challenge}:${n}`).digest();
        const bits = hash[0] === 0 ? 8 + Math.clz32(hash[1]) - 24 : Math.clz32(hash[0]) - 24;
        if (bits >= difficulty) return String(n);
      }
    };
    const passLimits = (over: Partial<ReadingLimitsConfig["demoPass"]> = {}) => limits({ demoPass: { perDay: 100, perNetworkPerDay: 100, difficulty: 4, ...over } });
    const getPass = async (svc: BatchService, network: string) => {
      const s = svc.forActor({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, networkKey: `network:${network}` });
      const { challenge, difficulty } = await s.demoChallenge();
      return s.issueDemoPass({ challenge, solution: solve(challenge, difficulty) });
    };

    it("without a pass nothing is read and nothing is stored", async () => {
      const s = instance(limits()).forActor({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, networkKey: "network:a" });
      await expect(s.checkUploadCapacity()).rejects.toMatchObject({ code: "DEMO_PASS_REQUIRED" });
      expect(extract).not.toHaveBeenCalled();
    });

    it("colleagues on one shared network each get their own allowance, up to the network's", async () => {
      const l = limits({ demoVisitor: { perDay: 2 }, demoNetwork: { perDay: 5 } });
      const results: string[] = [];
      for (const person of ["ana", "ben", "chitra"]) {
        for (let i = 0; i < 2; i++) {
          later(MIN);
          results.push(await read(instance(l), visitor(person, "office")).then(() => `${person} read`, (e) => `${person} ${e.code}`));
        }
      }
      expect(results).toEqual(["ana read", "ana read", "ben read", "ben read", "chitra read", "chitra RATE_LIMITED"]);
      expect(extract).toHaveBeenCalledTimes(5);
    });

    it("a visitor who rotates address keeps the same pass, and its limit", async () => {
      const l = limits({ demoVisitor: { perDay: 2 } });
      for (const net of ["n1", "n2"]) {
        later(MIN);
        await read(instance(l), visitor("mallory", net));
      }
      later(MIN);
      await expect(read(instance(l), visitor("mallory", "n3"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
      expect(extract).toHaveBeenCalledTimes(2);
    });

    it("rotating address and clearing the pass together still stops at the demo's limit", async () => {
      const l = limits({ demo: { perDay: 4 }, demoVisitor: { perDay: 1 }, demoNetwork: { perDay: 1 } });
      let read_ = 0;
      for (let i = 0; i < 10; i++) {
        later(MIN);
        await read(instance(l), visitor(`p${i}`, `n${i}`)).then(() => read_++, () => {});
      }
      expect(read_).toBe(4);
      expect(extract).toHaveBeenCalledTimes(4);
    });

    it("clearing the cookie needs a new pass, and one network's passes run out", async () => {
      const svc = instance(passLimits({ perNetworkPerDay: 2 }));
      await getPass(svc, "office");
      await getPass(svc, "office");
      await expect(getPass(svc, "office")).rejects.toMatchObject({ code: "RATE_LIMITED" });
      await expect(getPass(svc, "home")).resolves.toBeTruthy();
    });

    it("rotating address for new passes stops at the overall limit, even all at once", async () => {
      const l = passLimits({ perDay: 3 });
      const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => getPass(instance(l), `n${i}`)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      expect((await db.sql`select count(*)::int as n from demo_passes`)[0].n).toBe(3);
    });

    it("a challenge works once, and forged or unsolved ones do not work", async () => {
      const svc = instance(passLimits({ difficulty: 8 }));
      const s = svc.forActor({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, networkKey: "network:a" });
      const { challenge, difficulty } = await s.demoChallenge();
      const solution = solve(challenge, difficulty);
      const results = await Promise.allSettled([1, 2, 3].map(() => s.issueDemoPass({ challenge, solution })));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const [expires, bits, nonce, mac] = challenge.split(".");
      await expect(s.issueDemoPass({ challenge: `${expires}.1.${nonce}.${mac}`, solution: "0" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      const fresh = (await s.demoChallenge()).challenge;
      await expect(s.issueDemoPass({ challenge: fresh, solution: "not-solved" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      later(3 * MIN);
      await expect(s.issueDemoPass({ challenge: fresh, solution: solve(fresh, Number(bits)) })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });

    it("a signed-in user is not asked for a pass, and cannot get one", async () => {
      const { orgId, userId } = await db.addAccount("Real Distributor");
      const svc = instance(limits());
      await expect(read(svc, { orgId, userId })).resolves.toBeTruthy();
      await expect(svc.forActor({ orgId, userId }).demoChallenge()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("the usage report (D-085)", () => {
    const admins = (l: ReadingLimitsConfig, id: string) => {
      const own = PostgresRepository.connect(db.url);
      extra.push(own);
      return new BatchService({ storage, repo: own, extractor: provider(), now: () => clock, readingLimits: l, usageAdmins: new Set([id]) });
    };

    it("shows attempts, calls, failures, blocks and passes as counts, to an administrator only", async () => {
      const { orgId, userId } = await db.addAccount("Real Distributor");
      const l = limits({ demoVisitor: { perDay: 1 } });
      await read(instance(l), visitor("secret-pass", "secret-network"));
      extract.mockRejectedValueOnce(new ExtractionError("no"));
      later(MIN);
      await read(instance(l), visitor("second-pass", "secret-network"));
      later(MIN);
      await read(instance(l), visitor("secret-pass", "secret-network")).catch(() => {});
      const svc = admins(l, userId);
      const report = await svc.forActor({ orgId, userId }).usageReport();
      const today = report.days[0];
      expect(today).toMatchObject({ day: "2026-11-05", providerCalls: 2 });
      expect(today.attempts.demo).toMatchObject({ succeeded: 1, failed: 1 });
      expect(today.blocked).toEqual([{ scope: "client", window: "day", demo: true, count: 1 }]);
      const text = JSON.stringify(report);
      for (const secret of ["secret-pass", "secret-network", demoOrg, orgId, "fake-test-key"]) expect(text).not.toContain(secret);
    });

    it("is refused to everyone else, the demo included", async () => {
      const { orgId, userId } = await db.addAccount("Real Distributor");
      const svc = admins(limits(), "someone-else");
      await expect(svc.forActor({ orgId, userId }).usageReport()).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(admins(limits(), demoUser).forActor(visitor("a")).usageReport()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });
});
