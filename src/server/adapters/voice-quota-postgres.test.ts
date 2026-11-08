import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/domain/types";
import { textAsWav } from "@/lib/wav";
import { BatchService, DEFAULT_VOICE_LIMITS, type VoiceLimitsConfig } from "../service";
import { GnaniSpeechToText } from "../voice/gnani";
import { GnaniTextToSpeech } from "../voice/gnani-tts";
import { FixtureExtractor } from "../extractors/fixture";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * D-086: paid voice on the real PostgreSQL schema, through the real Gnani adapters. Only the network is fake, and every
 * test counts what would have left the server. Separate repositories stand in for separate serverless instances.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasPostgres)("paid voice quota on PostgreSQL (D-086)", () => {
  let db: TestDatabase;
  let dir: string;
  let clock: Date;
  let fetchFn: ReturnType<typeof vi.fn>;
  let pools: PostgresRepository[];
  let demoOrg: string;
  let demoUser: string;
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const later = (ms: number) => (clock = new Date(clock.getTime() + ms));
  const roomy = (): VoiceLimitsConfig => {
    const open = { calls: { perDay: 1e6, perMinute: 1e6, tokensPerDay: Number.MAX_SAFE_INTEGER }, global: { perDay: 1e6, perMinute: 1e6, concurrent: 1e6 }, organisation: { perDay: 1e6, perMinute: 1e6, concurrent: 1e6 }, user: { perDay: 1e6, perMinute: 1e6 }, demo: { perMinute: 1e6, concurrent: 1e6 }, demoVisitor: { perDay: 1e6, perMinute: 1e6 }, demoNetwork: { perDay: 1e6, perMinute: 1e6 } };
    return { transcribe: structuredClone(open), speak: structuredClone(open) };
  };
  const instance = (l: VoiceLimitsConfig) => {
    const repo = PostgresRepository.connect(db.url);
    pools.push(repo);
    return new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo,
      extractor: new FixtureExtractor(),
      speech: new GnaniSpeechToText({ apiKey: "fake-test-key", fetchFn: fetchFn as unknown as typeof fetch }),
      speechOutput: new GnaniTextToSpeech({ apiKey: "fake-test-key", fetchFn: fetchFn as unknown as typeof fetch }),
      rateLimitPerMinute: 1e6,
      voiceLimits: l,
      demoLimits: { readingsPerDay: 20, readingsPerMinute: 2 },
      orgLimits: { readingsPerDay: 200 },
      now: () => clock,
    });
  };
  const visitor = (pass: string, network = `net-${pass}`): Actor => ({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, clientKey: `pass:${pass}`, networkKey: `network:${network}` });
  const count = async (table: string) => (await db.sql`select count(*)::int as n from ${db.sql(table)}`)[0].n as number;
  const speak = (svc: BatchService, actor: Actor) => svc.forActor(actor).speak("Maine quantity badha di hai");
  const AUDIO = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  const TRANSCRIPT = () => new Response(JSON.stringify({ success: true, transcript: "hello", request_id: "r" }), { status: 200, headers: { "content-type": "application/json" } });

  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(path.join(tmpdir(), "voice-quota-"));
    ({ orgId: demoOrg, userId: demoUser } = await db.addAccount("SYNTHETIC TEST Demo"));
  });
  afterAll(async () => {
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    clock = new Date("2026-11-05T10:00:00.000Z");
    fetchFn = vi.fn(async () => AUDIO());
    pools = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    await db.sql`truncate voice_reservations, reading_blocks cascade`;
  });
  afterEach(async () => {
    await Promise.all(pools.map((p) => p.close()));
    vi.restoreAllMocks();
  });

  it("a public visitor with no pass reaches neither paid endpoint", async () => {
    const s = instance(roomy()).forActor({ userId: demoUser, orgId: demoOrg, demoWorkspace: true, networkKey: "network:a" });
    await expect(s.speak("hello")).rejects.toMatchObject({ code: "DEMO_PASS_REQUIRED" });
    await expect(s.transcribe({ audio: textAsWav("two words") })).rejects.toMatchObject({ code: "DEMO_PASS_REQUIRED" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("spoken replies keep the whole service's daily limit, across instances (D-108)", async () => {
    const l = roomy();
    l.speak.global.perDay = 2;
    await speak(instance(l), visitor("a"));
    later(MIN);
    await speak(instance(l), visitor("b"));
    later(MIN);
    await expect(speak(instance(l), visitor("c"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("the per-minute limit holds across instances", async () => {
    const l = roomy();
    l.speak.demo.perMinute = 2;
    await speak(instance(l), visitor("a"));
    await speak(instance(l), visitor("b"));
    await expect(speak(instance(l), visitor("c"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    later(MIN + 1);
    await expect(speak(instance(l), visitor("c"))).resolves.toBeTruthy();
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("the concurrency limit holds while requests run", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    fetchFn.mockImplementation(async () => {
      await gate;
      return AUDIO();
    });
    const l = roomy();
    l.speak.demo.concurrent = 2;
    const running = [speak(instance(l), visitor("a")), speak(instance(l), visitor("b"))];
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2));
    await expect(speak(instance(l), visitor("c"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    release();
    await Promise.all(running);
    await expect(speak(instance(l), visitor("c"))).resolves.toBeTruthy();
  });

  it("simultaneous requests from many instances are exact against the daily limit", async () => {
    const l = roomy();
    l.speak.global.perDay = 5;
    const svcs = [0, 1, 2, 3].map(() => instance(l));
    const results = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => speak(svcs[i % 4], visitor(`p${i}`))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(await count("voice_provider_calls")).toBe(5);
  });

  it("rotating pass and network together stops at the global limit", async () => {
    const l = roomy();
    l.transcribe.global.perDay = 3;
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const svc = instance(l);
    let ok = 0;
    for (let i = 0; i < 8; i++) {
      later(MIN);
      await svc.forActor(visitor(`p${i}`, `n${i}`)).transcribe({ audio: textAsWav("two words") }).then(() => ok++, () => {});
    }
    expect(ok).toBe(3);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("a reply's second request needs its own permission: the cap counts what is really sent", async () => {
    fetchFn.mockImplementation(async () => new Response("no", { status: 400 }));
    const l = roomy();
    l.speak.calls.perDay = 1;
    const refused = await instance(l).forActor(visitor("a")).speak("Maine quantity badha di hai", "en").catch((e) => e);
    expect(refused.code).toBe("RATE_LIMITED");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await count("voice_provider_calls")).toBe(1);
  });

  it("a failed call stays counted; a request never sent costs nothing", async () => {
    fetchFn.mockImplementationOnce(async () => new Response("down", { status: 503 }));
    await speak(instance(roomy()), visitor("a")).catch(() => {});
    const l = roomy();
    l.speak.calls.perDay = 1;
    await speak(instance(l), visitor("b")).catch(() => {});
    const rows = await db.sql`select status, count(*)::int as n from voice_reservations group by status order by status`;
    expect(rows.map((r) => [r.status, r.n])).toEqual([["failed", 1]]); // the second was refused before it could reserve
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("when the quota store fails, nothing goes to Gnani (fail closed), on the real database", async () => {
    const svc = instance(roomy());
    await db.sql`alter table voice_reservations rename to voice_reservations_away`;
    try {
      await expect(speak(svc, visitor("a"))).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    } finally {
      await db.sql`alter table voice_reservations_away rename to voice_reservations`;
    }
    expect(fetchFn).not.toHaveBeenCalled();
    await db.sql`alter table voice_provider_calls rename to voice_provider_calls_away`;
    try {
      await expect(speak(svc, visitor("a"))).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    } finally {
      await db.sql`alter table voice_provider_calls_away rename to voice_provider_calls`;
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a retried recording cannot be billed twice, even across instances at once", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    fetchFn.mockImplementation(async () => {
      await gate;
      return TRANSCRIPT();
    });
    const l = roomy();
    const input = { audio: textAsWav("two words"), requestId: "same-request-id" };
    const first = instance(l).forActor(visitor("a")).transcribe(input);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    await expect(instance(l).forActor(visitor("a")).transcribe(input)).rejects.toMatchObject({ code: "CONFLICT" });
    release();
    await first;
    await expect(instance(l).forActor(visitor("a")).transcribe(input)).resolves.toBeTruthy(); // replayed from storage
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("the demo takes only recordings it can measure", async () => {
    const s = instance(roomy()).forActor(visitor("a"));
    const mp3 = new Uint8Array(4096);
    mp3.set([0x49, 0x44, 0x33]);
    await expect(s.transcribe({ audio: mp3 })).rejects.toMatchObject({ code: "UNSUPPORTED_AUDIO" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await count("voice_reservations")).toBe(0);
  });

  it("a signed-in organisation uses its own limits, unaffected by a demo visitor at its limit, and limits reset", async () => {
    const l = roomy();
    l.speak.demoVisitor.perMinute = 1;
    await speak(instance(l), visitor("a"));
    await expect(speak(instance(l), visitor("a"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const { orgId, userId } = await db.addAccount("Real Distributor");
    await expect(speak(instance(l), { orgId, userId })).resolves.toBeTruthy();
    later(MIN + 1);
    await expect(speak(instance(l), visitor("a"))).resolves.toBeTruthy();
  });

  it("D-089: the demo workspace passes 60 commands a day, on the default limits", async () => {
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const svc = instance(DEFAULT_VOICE_LIMITS);
    for (let i = 0; i < 61; i++) {
      later(MIN);
      await svc.forActor(visitor(`p${Math.floor(i / 10)}`)).transcribe({ audio: textAsWav("two words") });
    }
    expect(fetchFn).toHaveBeenCalledTimes(61);
    expect(await count("voice_provider_calls")).toBe(61);
  });

  it("D-089: spoken replies pass 60 a day too, on the default limits", async () => {
    const svc = instance(DEFAULT_VOICE_LIMITS);
    for (let i = 0; i < 61; i++) {
      later(MIN);
      await speak(svc, visitor(`p${Math.floor(i / 10)}`));
    }
    expect(await count("voice_provider_calls")).toBe(61);
  });

  it("D-108: one demo visitor on one network has no daily limit of its own (the old 15 and 30), on the default limits", async () => {
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const svc = instance(DEFAULT_VOICE_LIMITS);
    for (let i = 0; i < 40; i++) {
      later(MIN);
      await svc.forActor(visitor("one", "office")).transcribe({ audio: textAsWav("two words") });
    }
    fetchFn.mockImplementation(async () => AUDIO());
    for (let i = 0; i < 25; i++) {
      later(MIN);
      await speak(svc, visitor("one", "office"));
    }
    expect(fetchFn).toHaveBeenCalledTimes(65);
  });

  it("D-108: one signed-in user passes the old 400 a day and the organisation the old 500, on the default limits", async () => {
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const { orgId, userId } = await db.addAccount("Very Busy Distributor");
    const svc = instance(DEFAULT_VOICE_LIMITS).forActor({ orgId, userId });
    for (let i = 0; i < 510; i++) {
      later(MIN);
      await svc.transcribe({ audio: textAsWav("two words") });
    }
    expect(fetchFn).toHaveBeenCalledTimes(510);
  }, 180_000);

  it("D-089: the global daily limits still hold the demo", async () => {
    const l = structuredClone(DEFAULT_VOICE_LIMITS);
    l.transcribe.global.perDay = 61;
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const svc = instance(l);
    let ok = 0;
    for (let i = 0; i < 63; i++) {
      later(MIN);
      await svc.forActor(visitor(`p${Math.floor(i / 10)}`)).transcribe({ audio: textAsWav("two words") }).then(() => ok++, () => {});
    }
    expect(ok).toBe(61);
    expect(fetchFn).toHaveBeenCalledTimes(61);
  });

  it("D-089: a signed-in user's 61st command works, on the default limits", async () => {
    fetchFn.mockImplementation(async () => TRANSCRIPT());
    const { orgId, userId } = await db.addAccount("Busy Distributor");
    const svc = instance(DEFAULT_VOICE_LIMITS).forActor({ orgId, userId });
    for (let i = 0; i < 61; i++) {
      later(MIN);
      await svc.transcribe({ audio: textAsWav("two words") });
    }
    expect(fetchFn).toHaveBeenCalledTimes(61);
  });

  it("defaults give every door a limit", () => {
    for (const k of ["transcribe", "speak"] as const) {
      const d = DEFAULT_VOICE_LIMITS[k];
      expect(Math.min(d.calls.perDay, d.global.perDay, d.global.perMinute, d.demo.perMinute, d.demoVisitor.perMinute, d.demoNetwork.perMinute, d.user.perMinute, d.organisation.perMinute, d.global.concurrent, d.demo.concurrent, d.organisation.concurrent)).toBeGreaterThan(0);
    }
  });
});
