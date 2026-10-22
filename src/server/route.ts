import { getActor } from "./auth";
import { getAgentService, getService } from "./container";

/** The service scoped to the authenticated caller. Throws UNAUTHENTICATED (handled by `handle`). */
export function scoped(request: Request) {
  return getService().forActor(getActor(request));
}

/** The agent scoped to the authenticated caller. */
export function scopedAgent(request: Request) {
  return getAgentService().forActor(getActor(request));
}

export type Params<K extends string> = { params: Promise<Record<K, string>> };
