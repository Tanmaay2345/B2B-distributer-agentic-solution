/**
 * Checks a document's status while the server reads it (D-112). In D-110 one status request stalled in the browser
 * for 74 s; every later check joined that same request, so the page showed the saved reading 35.5 s after the server
 * had saved it. Here each check is its own request with its own timeout: a check that does not answer is cancelled and
 * a fresh one sent at once, repeated failures back off, and the network coming back is checked straight away.
 *
 * Only the server's answer changes what the page shows: a check that fails or times out says nothing about the
 * document (it is still being read on the server), so it never marks the document failed or done.
 */

export interface PollTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface StatusPollerOptions<T> {
  /** One status request. It must give up when `signal` aborts. */
  fetchOnce: (signal: AbortSignal) => Promise<T>;
  /** The server's answer that ends checking (the document is no longer being read). */
  isTerminal: (value: T) => boolean;
  /** Every answer from the server, in order. */
  onValue: (value: T) => void;
  /** Check health for the page: `failures` checks in a row have failed; 0 again once the server answers. */
  onConnection?: (state: ConnectionState) => void;
  /** An error that checking again cannot fix (signed out, document gone): checking stops. */
  isFatal?: (error: unknown) => boolean;
  onFatal?: (error: unknown) => void;
  /** Between successful checks. */
  intervalMs?: number;
  /** Longest wait for one check. */
  timeoutMs?: number;
  /** Waits after the 2nd, 3rd, … failure in a row (the 1st failure is retried at once); the last is repeated. */
  backoffMs?: readonly number[];
  /** After this many failures in a row the page says the connection is lost; checking carries on at the last backoff. */
  lostAfter?: number;
  /** "online" / "visibilitychange" source; absent outside a browser. */
  events?: Pick<EventTarget, "addEventListener" | "removeEventListener"> | null;
  isVisible?: () => boolean;
  timers?: PollTimers;
}

export interface ConnectionState {
  failures: number;
  /** Failures reached `lostAfter`: nothing is known about the document until the server answers again. */
  lost: boolean;
  /** A check is waiting for its next try; when (ms from now). Null when a check is running or checking stopped. */
  retryInMs: number | null;
}

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 8000;
export const POLL_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
export const POLL_LOST_AFTER = 4;

/** Server answers that checking again cannot change: signed out, demo pass gone, no access, document removed. */
const FATAL_CODES = new Set(["UNAUTHENTICATED", "DEMO_PASS_REQUIRED", "FORBIDDEN", "NOT_FOUND"]);
export const isFatalPollError = (code: string | undefined): boolean => code !== undefined && FATAL_CODES.has(code);

export interface StatusPoller {
  /** Check now unless a check is already running (never two at once). */
  checkNow: () => void;
  stop: () => void;
  readonly stopped: boolean;
}

const defaultTimers: PollTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

class PollTimeout extends Error {
  constructor() {
    super("The status check did not answer in time.");
    this.name = "PollTimeout";
  }
}

/** One poller per key (a document): starting another for the same key stops the first. */
const active = new Map<string, StatusPoller>();

export function startStatusPoller<T>(key: string, o: StatusPollerOptions<T>): StatusPoller {
  active.get(key)?.stop();
  const timers = o.timers ?? defaultTimers;
  const interval = o.intervalMs ?? POLL_INTERVAL_MS;
  const timeoutMs = o.timeoutMs ?? POLL_TIMEOUT_MS;
  const backoff = o.backoffMs ?? POLL_BACKOFF_MS;
  const lostAfter = o.lostAfter ?? POLL_LOST_AFTER;
  const events = o.events === undefined ? (typeof window !== "undefined" ? window : null) : o.events;
  const isVisible = o.isVisible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");

  let stopped = false;
  let running: AbortController | null = null;
  let next: unknown = null;
  let failures = 0;

  const report = (retryInMs: number | null) => o.onConnection?.({ failures, lost: failures >= lostAfter, retryInMs });

  const schedule = (ms: number) => {
    if (stopped) return;
    if (next !== null) timers.clearTimeout(next);
    next = timers.setTimeout(() => {
      next = null;
      void check();
    }, ms);
  };

  async function check() {
    if (stopped || running) return;
    if (next !== null) {
      timers.clearTimeout(next);
      next = null;
    }
    const controller = new AbortController();
    running = controller;
    const deadline = timers.setTimeout(() => controller.abort(new PollTimeout()), timeoutMs);
    let value: T;
    try {
      // The deadline wins even if the request ignored the abort (a stalled body read): it never holds up the next check.
      const gaveUp = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
      gaveUp.catch(() => {});
      value = await Promise.race([o.fetchOnce(controller.signal), gaveUp]);
    } catch (error) {
      timers.clearTimeout(deadline);
      running = null;
      if (stopped) return; // left the page: nothing to say
      if (o.isFatal?.(error)) {
        poller.stop();
        o.onFatal?.(error);
        return;
      }
      failures += 1;
      // The first failure is tried again at once with a fresh request; after that, wait longer each time.
      const wait = failures === 1 ? 0 : backoff[Math.min(failures - 2, backoff.length - 1)];
      report(wait);
      if (wait === 0) void check();
      else schedule(wait);
      return;
    }
    timers.clearTimeout(deadline);
    running = null;
    if (stopped || controller.signal.aborted) return; // an answer after giving up on it is not used
    if (failures) {
      failures = 0;
      report(null);
    }
    o.onValue(value);
    if (o.isTerminal(value)) poller.stop();
    else schedule(interval);
  }

  const now = () => {
    if (!stopped && !running) void check();
  };
  const onOnline = () => now(); // the network is back: do not sit out the backoff
  const onVisible = () => {
    if (isVisible()) now();
  };

  const poller: StatusPoller = {
    checkNow: now,
    stop() {
      if (stopped) return;
      stopped = true;
      if (next !== null) timers.clearTimeout(next);
      next = null;
      running?.abort();
      running = null;
      events?.removeEventListener("online", onOnline);
      events?.removeEventListener("visibilitychange", onVisible);
      if (active.get(key) === poller) active.delete(key);
    },
    get stopped() {
      return stopped;
    },
  };
  active.set(key, poller);
  events?.addEventListener("online", onOnline);
  events?.addEventListener("visibilitychange", onVisible);
  schedule(interval);
  return poller;
}

/** True when `next` is not older than `prev`: a slower answer never replaces a newer one on screen. */
export function isNotOlder(prev: { updatedAt: string; revision: number } | undefined, next: { updatedAt: string; revision: number }): boolean {
  if (!prev) return true;
  if (next.revision !== prev.revision) return next.revision > prev.revision;
  return next.updatedAt >= prev.updatedAt;
}
