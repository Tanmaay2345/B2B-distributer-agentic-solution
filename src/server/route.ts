import { getActor } from "./auth";
import { getService } from "./container";

/** The service scoped to the authenticated caller. Throws UNAUTHENTICATED (handled by `handle`). */
export function scoped(request: Request) {
  return getService().forActor(getActor(request));
}

export type Params<K extends string> = { params: Promise<Record<K, string>> };
