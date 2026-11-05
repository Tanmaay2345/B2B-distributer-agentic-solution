import { describe, expect, it } from "vitest";
import { decideReservation, type ReadingAttempt } from "@/domain/reading-quota";
import { readingLimits } from "./container";
import { DEFAULT_READING_LIMITS } from "./service";
import { networkKey } from "./network-key";

const on = { VERCEL: "1", SUPABASE_SECRET_KEY: "test-only" } as unknown as NodeJS.ProcessEnv;
const req = (headers: Record<string, string>) => new Request("http://x/api/batches", { headers });

describe("which network a demo visitor is on (D-084)", () => {
  it("cookies, client ids and forged forwarding headers do not change it", () => {
    const base = networkKey(req({ "x-real-ip": "203.0.113.7" }), on);
    expect(networkKey(req({ "x-real-ip": "203.0.113.7", cookie: "session=new", "x-client-id": "fresh", "x-forwarded-for": "1.2.3.4", "user-agent": "other" }), on)).toBe(base);
  });
  it("never stores the address, and outside Vercel the header is not trusted", () => {
    expect(networkKey(req({ "x-real-ip": "203.0.113.7" }), on)).not.toContain("203.0.113.7");
    expect(networkKey(req({ "x-real-ip": "203.0.113.7" }), {} as NodeJS.ProcessEnv)).toBe("network:unknown");
  });
  it("no address means one shared bucket, not a free pass; an IPv6 /64 is one visitor", () => {
    expect(networkKey(req({}), on)).toBe("network:unknown");
    expect(networkKey(req({ "x-real-ip": "2001:db8:1:2:aaaa::1" }), on)).toBe(networkKey(req({ "x-real-ip": "2001:db8:1:2:bbbb::9" }), on));
  });
});

describe("configuration", () => {
  it("uses safe defaults, ignores nonsense, and 0 closes a door", () => {
    expect(readingLimits({} as NodeJS.ProcessEnv)).toEqual(DEFAULT_READING_LIMITS);
    expect(readingLimits({ READING_GLOBAL_PER_DAY: "many", READING_GLOBAL_CONCURRENT: "-1" } as unknown as NodeJS.ProcessEnv).global).toEqual(DEFAULT_READING_LIMITS.global);
    const closed = readingLimits({ READING_GLOBAL_PER_DAY: "0" } as unknown as NodeJS.ProcessEnv);
    const decision = decideReservation([], { calls: [], tokens: 0 }, { id: "r", orgId: "o", batchId: "b", userId: "u", clientKey: "c", networkKey: null, demo: false, now: new Date(), leaseMs: 1, limits: { global: closed.global, provider: closed.provider, network: null, organisation: closed.organisation, client: closed.user, document: closed.document } });
    expect(decision).toEqual({ ok: false, scope: "global", window: "day", retryAt: null });
  });
});

describe("the decision", () => {
  const limits = { provider: { perDay: 9, perMinute: 9, tokensPerDay: 9 }, network: null, global: { perDay: 9, perMinute: 9, concurrent: 9 }, organisation: { perDay: 2, perMinute: 9, concurrent: 9 }, client: { perDay: 9, perMinute: 9 }, document: { perDay: 9 } };
  const now = new Date("2026-11-05T12:00:00.000Z");
  const attempt = (status: ReadingAttempt["status"], ago: number): ReadingAttempt => ({ orgId: "o", batchId: `b${ago}`, clientKey: "c", networkKey: null, status, reservedAt: new Date(now.getTime() - ago).toISOString(), leaseUntil: new Date(now.getTime() - ago + 1000).toISOString() });
  const decide = (a: ReadingAttempt[]) => decideReservation(a, { calls: [], tokens: 0 }, { id: "r", orgId: "o", batchId: "new", userId: "u", clientKey: "c", networkKey: null, demo: false, now, leaseMs: 1, limits });
  it("released attempts cost nothing; failed and expired ones do", () => {
    expect(decide([attempt("released", 70_000), attempt("released", 80_000), attempt("released", 90_000)])).toEqual({ ok: true });
    expect(decide([attempt("failed", 70_000), attempt("expired", 80_000)])).toMatchObject({ ok: false, scope: "organisation", window: "day" });
  });
  it("the retry time is when a slot really frees: the oldest of those over the limit", () => {
    const hour = 3_600_000;
    const r = decide([attempt("succeeded", 20 * hour), attempt("succeeded", 2 * hour)]);
    expect(r).toMatchObject({ retryAt: new Date(now.getTime() + 4 * hour).toISOString() });
  });
  it("attempts older than a day no longer count", () => {
    expect(decide([attempt("succeeded", 25 * 3_600_000), attempt("succeeded", 26 * 3_600_000)])).toEqual({ ok: true });
  });
});
