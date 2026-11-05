/**
 * Quota for paid document reading (D-084). Pure decision shared by every storage adapter, so the rules cannot differ
 * between them: the adapter only supplies the recent attempts inside its own atomic step. Limits count reading attempts,
 * not money: the provider's price per request is not known here, so none is assumed.
 */
export interface WindowLimits {
  perMinute: number;
  perDay: number;
  concurrent: number;
}

export interface ReadingLimits {
  /** Every organisation and visitor together: the ceiling on paid reading for this installation. */
  global: WindowLimits;
  /** The organisation doing the reading (the demo workspace is one organisation, however many visitors it has). */
  organisation: WindowLimits;
  /** One demo visitor or signed-in user. */
  client: Pick<WindowLimits, "perMinute" | "perDay">;
  /** One network (a demo visitor's connection), wider than a visitor so a shared office is not treated as one person. Null: not applied. */
  network: Pick<WindowLimits, "perMinute" | "perDay"> | null;
  /** Attempts on one document, so retrying a failing document cannot use up the budget. */
  document: Pick<WindowLimits, "perDay">;
  /** Requests really sent to the provider, whatever caused them, and the tokens it reported. The hard ceiling. */
  provider: ProviderLimits;
}

export interface ProviderLimits {
  perDay: number;
  perMinute: number;
  tokensPerDay: number;
}

/** What the provider has really been sent in the last day. */
export interface ProviderUsage {
  /** Times of the requests, in milliseconds. */
  calls: number[];
  tokens: number;
}

export type ReservationStatus = "reserved" | "succeeded" | "failed" | "released" | "expired";

/** An attempt on record. `released` attempts never reached the provider and consume nothing. */
export interface ReadingAttempt {
  orgId: string;
  batchId: string;
  clientKey: string;
  networkKey: string | null;
  status: ReservationStatus;
  reservedAt: string;
  leaseUntil: string;
}

export interface ReservationRequest {
  id: string;
  orgId: string;
  batchId: string;
  userId: string;
  clientKey: string;
  networkKey: string | null;
  demo: boolean;
  now: Date;
  leaseMs: number;
  limits: ReadingLimits;
}

export type QuotaScope = "global" | "organisation" | "client" | "network" | "document" | "provider";
export type QuotaWindow = "minute" | "day" | "concurrent" | "tokens";
export type ReservationDecision = { ok: true } | { ok: false; scope: QuotaScope; window: QuotaWindow; retryAt: string | null };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** What a finished attempt becomes. Anything that reached the provider stays counted, because it may be billed. */
export type ReservationOutcome = "succeeded" | "failed" | "released";

/** When a window with `limit` slots frees one, from its attempts oldest first. A limit of 0 never frees. */
function freesAt(times: number[], limit: number, spanMs: number): string | null {
  if (limit <= 0) return null;
  const sorted = [...times].sort((a, b) => a - b);
  return new Date(sorted[Math.max(0, sorted.length - limit)] + spanMs).toISOString();
}

/** Whether one more request may be sent to the provider. Checked atomically before every single request. */
export function decideProviderCall(usage: ProviderUsage, limits: ProviderLimits, now: Date): ReservationDecision {
  const at = now.getTime();
  const day = usage.calls.filter((t) => at - t < DAY_MS);
  const minute = day.filter((t) => at - t < MINUTE_MS);
  if (day.length >= limits.perDay) return { ok: false, scope: "provider", window: "day", retryAt: freesAt(day, limits.perDay, DAY_MS) };
  if (usage.tokens >= limits.tokensPerDay) return { ok: false, scope: "provider", window: "tokens", retryAt: limits.tokensPerDay > 0 ? new Date(at + DAY_MS).toISOString() : null };
  if (minute.length >= limits.perMinute) return { ok: false, scope: "provider", window: "minute", retryAt: freesAt(minute, limits.perMinute, MINUTE_MS) };
  return { ok: true };
}

/** First limit this reservation would break, narrowest first, or ok. `batchId: null` asks about capacity only. */
export function decideReservation(attempts: ReadingAttempt[], usage: ProviderUsage, request: Omit<ReservationRequest, "batchId"> & { batchId: string | null }): ReservationDecision {
  const now = request.now.getTime();
  const counted = attempts.filter((a) => a.status !== "released" && now - Date.parse(a.reservedAt) < DAY_MS);
  const active = counted.filter((a) => a.status === "reserved" && Date.parse(a.leaseUntil) > now);
  const check = (scope: QuotaScope, own: (a: ReadingAttempt) => boolean, limits: Partial<WindowLimits>): ReservationDecision => {
    const day = counted.filter(own).map((a) => Date.parse(a.reservedAt));
    const minute = day.filter((t) => now - t < MINUTE_MS);
    const running = active.filter(own);
    if (limits.concurrent !== undefined && running.length >= limits.concurrent) {
      const ends = running.map((a) => Date.parse(a.leaseUntil));
      return { ok: false, scope, window: "concurrent", retryAt: limits.concurrent > 0 ? new Date(Math.min(...ends)).toISOString() : null };
    }
    if (limits.perDay !== undefined && day.length >= limits.perDay) return { ok: false, scope, window: "day", retryAt: freesAt(day, limits.perDay, DAY_MS) };
    if (limits.perMinute !== undefined && minute.length >= limits.perMinute) return { ok: false, scope, window: "minute", retryAt: freesAt(minute, limits.perMinute, MINUTE_MS) };
    return { ok: true };
  };
  const { limits } = request;
  const checks: [QuotaScope, (a: ReadingAttempt) => boolean, Partial<WindowLimits>][] = [
    ...(request.batchId === null ? [] : [["document", (a: ReadingAttempt) => a.batchId === request.batchId, { ...limits.document, concurrent: 1 }] as [QuotaScope, (a: ReadingAttempt) => boolean, Partial<WindowLimits>]]),
    ["client", (a) => a.clientKey === request.clientKey, limits.client],
    ...(limits.network && request.networkKey ? [["network", (a: ReadingAttempt) => a.networkKey === request.networkKey, limits.network] as [QuotaScope, (a: ReadingAttempt) => boolean, Partial<WindowLimits>]] : []),
    ["organisation", (a) => a.orgId === request.orgId, limits.organisation],
    ["global", () => true, limits.global],
  ];
  for (const [scope, own, l] of checks) {
    const result = check(scope, own, l);
    if (!result.ok) return result;
  }
  return decideProviderCall(usage, limits.provider, request.now);
}

/** What a demo pass request asks of the adapter, in one atomic step. */
export interface DemoPassRequest {
  id: string;
  nonce: string;
  networkKey: string;
  now: Date;
  expiresAt: string;
  limits: { perDay: number; perNetworkPerDay: number };
}
export type DemoPassDecision = { ok: true } | { ok: false; reason: "used" | "network" | "global"; retryAt: string | null };

/** Passes are the scarce thing: a new session means a new pass, and those run out for a network and overall. */
export function decideDemoPass(issued: { networkKey: string; issuedAt: string; nonce: string }[], request: DemoPassRequest): DemoPassDecision {
  const now = request.now.getTime();
  if (issued.some((p) => p.nonce === request.nonce)) return { ok: false, reason: "used", retryAt: null };
  const day = issued.filter((p) => now - Date.parse(p.issuedAt) < DAY_MS);
  const times = (list: typeof day) => list.map((p) => Date.parse(p.issuedAt));
  const own = day.filter((p) => p.networkKey === request.networkKey);
  if (own.length >= request.limits.perNetworkPerDay) return { ok: false, reason: "network", retryAt: freesAt(times(own), request.limits.perNetworkPerDay, DAY_MS) };
  if (day.length >= request.limits.perDay) return { ok: false, reason: "global", retryAt: freesAt(times(day), request.limits.perDay, DAY_MS) };
  return { ok: true };
}

export type VoiceKind = "transcribe" | "speak";

/** A voice attempt uses the reading decision: `batchId` carries its retry key, so one request cannot run twice at once. */
export interface VoiceReservationRequest extends ReservationRequest {
  kind: VoiceKind;
}

/** One day of the usage report: counts only, never a visitor, network or organisation. */
export interface UsageDay {
  day: string;
  attempts: { demo: Record<ReservationStatus, number>; signedIn: Record<ReservationStatus, number> };
  providerCalls: number;
  tokens: number;
  blocked: { scope: string; window: string; demo: boolean; count: number }[];
  passesIssued: number;
  /** Paid voice: attempts by kind and outcome, and requests really sent to Gnani. */
  voice: { kind: VoiceKind; status: ReservationStatus; demo: boolean; count: number }[];
  voiceCalls: { kind: VoiceKind; count: number }[];
}

/** Builds the report from raw rows; shared by both adapters so the numbers cannot differ. */
export function usageDays(rows: { attempts: { day: string; demo: boolean; status: ReservationStatus; count: number }[]; calls: { day: string; count: number; tokens: number }[]; blocks: { day: string; scope: string; window: string; demo: boolean; count: number }[]; passes: { day: string; count: number }[]; voice: { day: string; kind: VoiceKind; status: ReservationStatus; demo: boolean; count: number }[]; voiceCalls: { day: string; kind: VoiceKind; count: number }[] }): UsageDay[] {
  const empty = (): Record<ReservationStatus, number> => ({ reserved: 0, succeeded: 0, failed: 0, released: 0, expired: 0 });
  const days = new Map<string, UsageDay>();
  const day = (d: string) => {
    if (!days.has(d)) days.set(d, { day: d, attempts: { demo: empty(), signedIn: empty() }, providerCalls: 0, tokens: 0, blocked: [], passesIssued: 0, voice: [], voiceCalls: [] });
    return days.get(d)!;
  };
  for (const a of rows.attempts) day(a.day).attempts[a.demo ? "demo" : "signedIn"][a.status] += a.count;
  for (const c of rows.calls) Object.assign(day(c.day), { providerCalls: c.count, tokens: c.tokens });
  for (const b of rows.blocks) day(b.day).blocked.push({ scope: b.scope, window: b.window, demo: b.demo, count: b.count });
  for (const p of rows.passes) day(p.day).passesIssued = p.count;
  for (const { day: d, ...v } of rows.voice) day(d).voice.push(v);
  for (const { day: d, ...c } of rows.voiceCalls) day(d).voiceCalls.push(c);
  return [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
}
