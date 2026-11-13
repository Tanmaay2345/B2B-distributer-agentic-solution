import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLL_BACKOFF_MS, POLL_INTERVAL_MS, POLL_TIMEOUT_MS, isFatalPollError, isNotOlder, startStatusPoller, type ConnectionState } from "./status-poller";

/**
 * D-112: in D-110 one status request stalled in the browser for 74 s and every later check joined it, so the page
 * showed the saved reading 35.5 s late. Each check is now its own request with an 8 s timeout, retried at once, then
 * backed off; only the server's answer changes what the page shows.
 */

type Status = "extracting" | "in_review" | "extraction_failed";
interface Answer { status: Status; updatedAt: string; revision: number }
const answer = (status: Status, at = "2026-11-12T10:00:00.000Z", revision = 1): Answer => ({ status, updatedAt: at, revision });

/** A fake server: each request is answered, failed or left hanging by the test, and every request is counted. */
function fakeServer() {
  const calls: { signal: AbortSignal; resolve: (a: Answer) => void; reject: (e: unknown) => void; settled: boolean }[] = [];
  let open = 0;
  let maxOpen = 0;
  const fetchOnce = (signal: AbortSignal) =>
    new Promise<Answer>((resolve, reject) => {
      open++;
      maxOpen = Math.max(maxOpen, open);
      const c = { signal, settled: false, resolve: (a: Answer) => { if (!c.settled) { c.settled = true; open--; resolve(a); } }, reject: (e: unknown) => { if (!c.settled) { c.settled = true; open--; reject(e); } } };
      // Like fetch: an aborted request rejects (unless the test says it ignores the abort).
      signal.addEventListener("abort", () => { if (!c.settled) { c.settled = true; open--; } });
      calls.push(c);
    });
  return { calls, fetchOnce, get open() { return open; }, get maxOpen() { return maxOpen; } };
}

const networkError = Object.assign(new Error("Cannot reach the server."), { code: "NETWORK" });
let key = 0;

function setup(extra: Partial<Parameters<typeof startStatusPoller<Answer>>[1]> = {}) {
  const server = fakeServer();
  const values: Answer[] = [];
  const states: ConnectionState[] = [];
  const events = new EventTarget();
  const poller = startStatusPoller<Answer>(`doc-${++key}`, {
    fetchOnce: server.fetchOnce,
    isTerminal: (a) => a.status !== "extracting",
    onValue: (a) => values.push(a),
    onConnection: (s) => states.push(s),
    events,
    isVisible: () => true,
    ...extra,
  });
  return { server, values, states, events, poller };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("status checks while a document is read (D-112)", () => {
  it("normal processing: one check every 1.5 s, and checking stops when the server reports the saved reading", async () => {
    const { server, values, poller } = setup();
    expect(server.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(server.calls).toHaveLength(1);
    server.calls[0].resolve(answer("extracting"));
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(server.calls).toHaveLength(2);
    server.calls[1].resolve(answer("in_review", "2026-11-12T10:00:05.000Z", 2));
    await flush();
    expect(values.map((v) => v.status)).toEqual(["extracting", "in_review"]);
    expect(poller.stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.calls).toHaveLength(2); // no check after the terminal answer
  });

  it("a stalled request (the D-110 case) is cancelled at 8 s and a fresh one is sent at once", async () => {
    const { server, values, states } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    const stalled = server.calls[0]; // never answered
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS - 1);
    expect(server.calls).toHaveLength(1);
    expect(stalled.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled.signal.aborted).toBe(true); // cancelled, not left open
    expect(server.calls).toHaveLength(2); // the fresh request goes out immediately
    expect(states.at(-1)).toMatchObject({ failures: 1, lost: false, retryInMs: 0 });
    // The server saved the reading meanwhile: the fresh request sees it, and nothing waits on the stalled one.
    server.calls[1].resolve(answer("in_review"));
    await flush();
    expect(values.map((v) => v.status)).toEqual(["in_review"]);
    expect(states.at(-1)).toMatchObject({ failures: 0, lost: false });
    expect(server.maxOpen).toBe(1);
  });

  it("a request that ignores the abort cannot hold up the next check", async () => {
    const server = fakeServer();
    const stubborn = (signal: AbortSignal) => (server.calls.length === 0 ? new Promise<Answer>(() => {}) : server.fetchOnce(signal));
    const { values } = setup({ fetchOnce: (s) => { const p = stubborn(s); if (server.calls.length === 0) server.calls.push({ signal: s, resolve: () => {}, reject: () => {}, settled: true }); return p; } });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + POLL_TIMEOUT_MS);
    expect(server.calls).toHaveLength(2);
    server.calls[1].resolve(answer("in_review"));
    await flush();
    expect(values.map((v) => v.status)).toEqual(["in_review"]);
  });

  it("a timed-out or failed check never reports the document as failed or done", async () => {
    const { server, values } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    server.calls[0].reject(networkError);
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS); // the retry times out
    expect(values).toEqual([]); // the page shows nothing new: the server has not said anything
  });

  it("immediate retry, then bounded exponential backoff; 'lost' after repeated failures, and checking carries on", async () => {
    const { server, states } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    const sentAt: number[] = [Date.now()];
    for (let i = 0; i < 7; i++) {
      server.calls.at(-1)!.reject(networkError);
      const before = server.calls.length;
      await flush();
      while (server.calls.length === before) await vi.advanceTimersByTimeAsync(100);
      sentAt.push(Date.now());
    }
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]);
    // 1st failure retried at once, then 1 s, 2 s, 4 s, 8 s, 15 s, and never longer than 15 s.
    expect(gaps).toEqual([0, 1000, 2000, 4000, 8000, 15000, 15000]);
    expect(Math.max(...gaps)).toBe(POLL_BACKOFF_MS.at(-1));
    expect(states.map((s) => s.lost)).toEqual([false, false, false, true, true, true, true]);
    expect(server.maxOpen).toBe(1);
  });

  it("network recovery: an 'online' event checks at once instead of waiting out the backoff", async () => {
    const { server, events, values } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    for (let i = 0; i < 4; i++) {
      server.calls.at(-1)!.reject(networkError);
      const before = server.calls.length;
      await flush();
      while (server.calls.length === before) await vi.advanceTimersByTimeAsync(100);
    }
    server.calls.at(-1)!.reject(networkError); // now waiting 8 s
    await flush();
    const before = server.calls.length;
    events.dispatchEvent(new Event("online"));
    await flush();
    expect(server.calls).toHaveLength(before + 1);
    server.calls.at(-1)!.resolve(answer("in_review"));
    await flush();
    expect(values.map((v) => v.status)).toEqual(["in_review"]);
  });

  it("the backend saves while the page is disconnected: the first answer after reconnecting shows it", async () => {
    const { server, events, values, states } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    server.calls[0].resolve(answer("extracting"));
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    server.calls[1].reject(networkError); // offline
    await flush();
    server.calls[2].reject(networkError);
    await flush();
    expect(states.at(-1)).toMatchObject({ failures: 2 });
    events.dispatchEvent(new Event("online"));
    await flush();
    server.calls.at(-1)!.resolve(answer("in_review", "2026-11-12T10:00:09.000Z", 2)); // saved while offline
    await flush();
    expect(values.map((v) => v.status)).toEqual(["extracting", "in_review"]);
    expect(states.at(-1)).toMatchObject({ failures: 0, lost: false });
  });

  it("only one request at a time: checkNow, 'online' and visibility while a check is running send nothing more", async () => {
    const { server, events, poller } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    poller.checkNow();
    events.dispatchEvent(new Event("online"));
    events.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(server.calls).toHaveLength(1);
    expect(server.maxOpen).toBe(1);
  });

  it("one poller per document: starting another for the same document stops the first", async () => {
    const a = fakeServer();
    const b = fakeServer();
    const opts = (s: ReturnType<typeof fakeServer>) => ({ fetchOnce: s.fetchOnce, isTerminal: () => false, onValue: () => {}, events: null });
    const first = startStatusPoller<Answer>("same-doc", opts(a));
    const second = startStatusPoller<Answer>("same-doc", opts(b));
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(first.stopped).toBe(true);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toHaveLength(1);
    second.stop();
  });

  it("leaving the page cancels the running request and nothing more is sent or shown", async () => {
    const { server, poller, values, events } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    poller.stop();
    expect(server.calls[0].signal.aborted).toBe(true);
    server.calls[0].resolve(answer("in_review")); // a late answer is not used
    events.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.calls).toHaveLength(1);
    expect(values).toEqual([]);
  });

  it("a backend failure is shown as the server reports it, and checking stops", async () => {
    const { server, values, poller } = setup();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    server.calls[0].resolve(answer("extraction_failed"));
    await flush();
    expect(values.map((v) => v.status)).toEqual(["extraction_failed"]);
    expect(poller.stopped).toBe(true);
  });

  it("signed out or document gone: checking again cannot help, so it stops and says why", async () => {
    const fatal = vi.fn();
    const gone = Object.assign(new Error("Not found"), { code: "NOT_FOUND" });
    const { server, poller } = setup({ isFatal: (e) => (e as { code?: string }).code === "NOT_FOUND", onFatal: fatal });
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    server.calls[0].reject(gone);
    await flush();
    expect(fatal).toHaveBeenCalledWith(gone);
    expect(poller.stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.calls).toHaveLength(1);
  });

  it("which answers end checking: signed out, demo pass gone, no access, document removed; network and server errors do not", () => {
    for (const code of ["UNAUTHENTICATED", "DEMO_PASS_REQUIRED", "FORBIDDEN", "NOT_FOUND"]) expect(isFatalPollError(code)).toBe(true);
    for (const code of ["NETWORK", "INTERNAL", "RATE_LIMITED", undefined]) expect(isFatalPollError(code)).toBe(false);
  });

  it("a slower, older answer never replaces a newer one on screen", () => {
    const saved = { updatedAt: "2026-11-12T10:00:09.000Z", revision: 2 };
    expect(isNotOlder(saved, { updatedAt: "2026-11-12T10:00:05.000Z", revision: 1 })).toBe(false);
    expect(isNotOlder(saved, { updatedAt: "2026-11-12T10:00:09.000Z", revision: 2 })).toBe(true);
    expect(isNotOlder({ updatedAt: "2026-11-12T10:00:01.000Z", revision: 1 }, { updatedAt: "2026-11-12T10:00:02.000Z", revision: 1 })).toBe(true);
    expect(isNotOlder(undefined, saved)).toBe(true);
  });
});
