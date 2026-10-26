/**
 * Makes request cancellation reliable for the Gemini SDK (D-047, verified 2026-10-23).
 *
 * The SDK builds `new Request(url, { signal })` and passes on a clone of it. In Node's built-in
 * fetch a cloned Request's signal is linked to the original only weakly: once garbage collection
 * runs during a long wait, the abort is silently lost and the request keeps running (reproduced
 * against a slow local server; a plain `fetch(url, { signal })` is unaffected). This fetch re-sends
 * each SDK request with the caller's signal attached directly. The signal travels per call in
 * AsyncLocalStorage, so concurrent extractions never share or swap signals.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<AbortSignal>();

/** Runs `fn` so that every Gemini SDK request it starts is cancelled by `signal`. */
export function withRequestSignal<T>(signal: AbortSignal, fn: () => T): T {
  return current.run(signal, fn);
}

/** Give this to `new GoogleGenAI({ httpOptions: { fetch: geminiFetch } })`. Uses the global fetch at call time. */
export const geminiFetch: typeof fetch = (input, init) => {
  const signal = current.getStore();
  if (!signal) return globalThis.fetch(input, init);
  return globalThis.fetch(input, { ...init, signal });
};
