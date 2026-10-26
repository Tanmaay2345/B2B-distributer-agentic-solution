import { after } from "next/server";
import { getActor } from "./auth";
import { getAgentService, getAuthContext, getService } from "./container";

type Scoped = ReturnType<ReturnType<typeof getService>["forActor"]>;

/**
 * The service scoped to the authenticated caller. Identity is resolved on the server
 * (async for Supabase sessions); every method waits for it, so an unauthenticated call
 * rejects with UNAUTHENTICATED/FORBIDDEN (mapped by `handle`) before any data is touched.
 */
export function scoped(request: Request): Scoped {
  const actor = getActor(request, getAuthContext);
  actor.catch(() => undefined); // observed by every method below; avoids an unhandled rejection if none is called
  return new Proxy({} as Scoped, {
    get: (_target, method: string | symbol) =>
      // Not a promise: `await scoped(...)` must not treat it as one.
      method === "then" || typeof method === "symbol" ? undefined : async (...args: unknown[]) => {
        const bound = getService().forActor(await actor) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return bound[method](...args);
      },
  });
}

/** Resolves the caller first: for routes that must refuse strangers before reading a large body (uploads). */
export async function authenticated(request: Request): Promise<Scoped> {
  return getService().forActor(await getActor(request, getAuthContext));
}

type ScopedAgent = ReturnType<ReturnType<typeof getAgentService>["forActor"]>;

/**
 * The agent scoped to the authenticated caller. Same pattern as `scoped`: identity is resolved
 * on the server (async for Supabase sessions) before any method touches data.
 */
export function scopedAgent(request: Request): ScopedAgent {
  const actor = getActor(request, getAuthContext);
  actor.catch(() => undefined);
  return new Proxy({} as ScopedAgent, {
    get: (_target, method: string | symbol) =>
      method === "then" || typeof method === "symbol" ? undefined : async (...args: unknown[]) => {
        const agent = getAgentService();
        const bound = agent.forActor(await actor) as unknown as Record<string, (...a: unknown[]) => unknown>;
        const result = await bound[method](...args);
        keepAliveFor(() => agent.idle());
        return result;
      },
  });
}

/**
 * Background agent steps (reading documents) continue after the response. On serverless hosts such as
 * Vercel the function may be frozen once the response is sent unless the platform is told to wait, so
 * the remaining work is registered with Next.js `after()` (waitUntil on Vercel). Outside a Next request
 * (tests, scripts) there is nothing to register: the work simply continues in this process.
 */
function keepAliveFor(work: () => Promise<void>) {
  try {
    after(work);
  } catch {
    // not inside a request scope
  }
}

export type Params<K extends string> = { params: Promise<Record<K, string>> };
