import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { Extractor } from "./ports";
import { BatchService, DEFAULT_VOICE_LIMITS, type VoiceLimitsConfig } from "./service";
import type { SpeechToText } from "./voice/ports";
import { demoLimits, orgLimits, voiceLimits } from "./container";
import { textAsWav } from "@/lib/wav";

/**
 * D-064: the public Production demo workspace never starts a paid call. The refusal is on the server, so no
 * client can get round it; a signed-in user of the same deployment is not affected.
 */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 100, 7]);
const DEMO = { userId: "synthetic-a", orgId: "org-demo", demoWorkspace: true as const, clientKey: "pass:test", networkKey: "network:test" };
const REAL = { userId: "anita", orgId: "org-real" };

let dir: string;
let extract: ReturnType<typeof vi.fn>;
let transcribe: ReturnType<typeof vi.fn>;
let core: BatchService;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "demo-workspace-"));
  extract = vi.fn(async () => ({ is_sales_document: true, retailer_groups: [], unassigned_rows: [], document_notes: [] }));
  transcribe = vi.fn(async () => ({ transcript: "show documents", language: "en-IN" }));
  const paidReader = { provider: "gemini", model: "gemini-test", demo: false, extract } as unknown as Extractor;
  const paidSpeech = { provider: "gnani", transcribe } as unknown as SpeechToText;
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: paidReader, speech: paidSpeech, demoLimits: { readingsPerDay: 1, readingsPerMinute: 5 } });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);

describe("demo workspace visitors (D-065 budget)", () => {
  it("may use paid reading within the daily budget, then get RATE_LIMITED before Gemini is called", async () => {
    const demo = core.forActor(DEMO);
    const first = await demo.upload({ bytes: PNG, originalName: "demo.png" });
    await (await demo.startReading(first.id, { allowPaid: true })).finish();
    expect(extract).toHaveBeenCalledTimes(1);
    const second = await demo.upload({ bytes: new Uint8Array([...PNG, 9]), originalName: "demo2.png" });
    expect(await code(demo.startReading(second.id, { allowPaid: true }))).toBe("RATE_LIMITED");
    expect(await code(demo.runExtraction(second.id))).toBe("RATE_LIMITED");
    expect(extract).toHaveBeenCalledTimes(1);
  });

  const voiceService = (voiceLimits: VoiceLimitsConfig, now: () => Date = () => new Date()) =>
    new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: { provider: "gemini", model: "gemini-test", demo: false, extract } as unknown as Extractor, speech: { provider: "gnani", transcribe } as unknown as SpeechToText, voiceLimits, now });

  it("voice beyond a visitor's per-minute limit is refused before Gnani is called", async () => {
    const limits = structuredClone(DEFAULT_VOICE_LIMITS);
    limits.transcribe.demoVisitor.perMinute = 0;
    expect(await code(voiceService(limits).forActor(DEMO).transcribe({ audio: textAsWav("two words") }))).toBe("RATE_LIMITED");
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("D-089: the 61st voice command of the day goes through, on the default limits", async () => {
    let t = Date.parse("2026-11-06T00:00:00Z");
    const demo = voiceService(DEFAULT_VOICE_LIMITS, () => new Date((t += 60_000)));
    for (let i = 0; i < 61; i++) {
      const pass = Math.floor(i / 10);
      await demo.forActor({ ...DEMO, clientKey: `pass:${pass}`, networkKey: `network:${pass}` }).transcribe({ audio: textAsWav("two words") });
    }
    expect(transcribe).toHaveBeenCalledTimes(61);
  });

  // D-108: no visitor, network, user or organisation has a daily voice allowance; the whole service still has one.
  it("D-108: one demo visitor on one network goes past the old 15 and 30 a day, on the default limits", async () => {
    let t = Date.parse("2026-11-08T00:00:00Z");
    const demo = voiceService(DEFAULT_VOICE_LIMITS, () => new Date((t += 60_000)));
    const visitor = demo.forActor({ ...DEMO, clientKey: "pass:one", networkKey: "network:one" });
    for (let i = 0; i < 100; i++) await visitor.transcribe({ audio: textAsWav("two words") });
    expect(transcribe).toHaveBeenCalledTimes(100);
  });

  // The signed-in user's old 400 and organisation's old 500 are proven on PostgreSQL (voice-quota-postgres.test.ts),
  // the store Production uses; this local store never counted them.

  it("D-108: the whole service's daily cap still refuses, before Gnani is called", async () => {
    let t = Date.parse("2026-11-08T00:00:00Z");
    const limits = structuredClone(DEFAULT_VOICE_LIMITS);
    limits.transcribe.global.perDay = 2;
    const user = voiceService(limits, () => new Date((t += 60_000))).forActor(REAL);
    await user.transcribe({ audio: textAsWav("two words") });
    await user.transcribe({ audio: textAsWav("two words") });
    expect(await code(user.transcribe({ audio: textAsWav("two words") }))).toBe("RATE_LIMITED");
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it("D-108: the user's per-minute limit still holds", async () => {
    const limits = structuredClone(DEFAULT_VOICE_LIMITS);
    limits.transcribe.user.perMinute = 1;
    const user = voiceService(limits, () => new Date("2026-11-08T10:00:00Z")).forActor(REAL);
    await user.transcribe({ audio: textAsWav("two words") });
    expect(await code(user.transcribe({ audio: textAsWav("two words") }))).toBe("RATE_LIMITED");
    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("D-089: a demo pass is still required, and the old settings no longer set a cap", async () => {
    expect(await code(voiceService(DEFAULT_VOICE_LIMITS).forActor({ ...DEMO, clientKey: undefined }).transcribe({ audio: textAsWav("two words") }))).toBe("DEMO_PASS_REQUIRED");
    expect(transcribe).not.toHaveBeenCalled();
    const env = { DEMO_VOICE_PER_DAY: "60", VOICE_TRANSCRIBE_DEMO_PER_DAY: "60", VOICE_SPEAK_DEMO_PER_DAY: "60" } as unknown as NodeJS.ProcessEnv;
    expect(demoLimits(env)).not.toHaveProperty("voicePerDay");
    expect(voiceLimits(env).transcribe.demo).not.toHaveProperty("perDay");
    expect(voiceLimits(env).speak.demo).not.toHaveProperty("perDay");
    // D-108: nor do the individual daily voice settings.
    const old = { ORG_VOICE_PER_DAY: "1", VOICE_TRANSCRIBE_USER_PER_DAY: "1", VOICE_TRANSCRIBE_ORG_PER_DAY: "1", VOICE_TRANSCRIBE_DEMO_VISITOR_PER_DAY: "1", VOICE_TRANSCRIBE_DEMO_NETWORK_PER_DAY: "1", VOICE_SPEAK_USER_PER_DAY: "1", VOICE_SPEAK_ORG_PER_DAY: "1", VOICE_SPEAK_DEMO_VISITOR_PER_DAY: "1", VOICE_SPEAK_DEMO_NETWORK_PER_DAY: "1" } as unknown as NodeJS.ProcessEnv;
    for (const kind of ["transcribe", "speak"] as const) for (const level of ["user", "organisation", "demoVisitor", "demoNetwork"] as const) expect(voiceLimits(old)[kind][level]).not.toHaveProperty("perDay");
    expect(orgLimits(old)).not.toHaveProperty("voicePerDay");
    expect(voiceLimits(old).transcribe.global.perDay).toBe(1500); // the whole service's cap stays
  });

  it("a signed-in user of the same deployment keeps paid reading (with confirmation)", async () => {
    const real = core.forActor(REAL);
    const b = await real.upload({ bytes: PNG, originalName: "real.png" });
    expect(await code(real.startReading(b.id))).toBe("PAID_CONFIRMATION_REQUIRED");
    const started = await real.startReading(b.id, { allowPaid: true });
    await started.finish();
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await real.voiceInfo()).toMatchObject({ provider: "gnani", enabled: true });
  });

  it("the demo workspace cannot see a real organisation's documents", async () => {
    await core.forActor(REAL).upload({ bytes: PNG, originalName: "real.png" });
    expect(await core.forActor(DEMO).list()).toEqual([]);
  });
});

describe("demo workspace: manual entry instead of paid reading", () => {
  it("an uploaded document can be entered by hand without any reading, and opens for review", async () => {
    const demo = core.forActor(DEMO);
    const b = await demo.upload({ bytes: PNG, originalName: "manual.png" });
    const started = await demo.startManualEntry(b.id);
    expect(started.status).toBe("in_review");
    expect(extract).not.toHaveBeenCalled();
    expect((await demo.view(b.id)).batch.status).toBe("in_review");
  });
});

describe("organisation ceiling (D-066)", () => {
  it("a signed-in organisation is stopped at its own daily ceiling, before Gemini is called", async () => {
    const limited = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs2")),
      repo: new JsonFileRepository(path.join(dir, "db2.json")),
      extractor: { provider: "gemini", model: "gemini-test", demo: false, extract } as unknown as Extractor,
      orgLimits: { readingsPerDay: 1 },
    });
    const real = limited.forActor(REAL);
    const a = await real.upload({ bytes: PNG, originalName: "a.png" });
    await (await real.startReading(a.id, { allowPaid: true })).finish();
    const b = await real.upload({ bytes: new Uint8Array([...PNG, 5]), originalName: "b.png" });
    expect(await code(real.startReading(b.id, { allowPaid: true }))).toBe("RATE_LIMITED");
    expect(extract).toHaveBeenCalledTimes(1);
  });
});
