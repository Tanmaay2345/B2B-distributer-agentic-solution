import type { Actor } from "@/domain/types";
import { ServiceError } from "./service";

/**
 * Who is calling (D-023). No real identity provider exists yet (Supabase Auth is
 * the planned replacement), so:
 *   AUTH_MODE=dev  → a local dev user; tests and tools may impersonate another
 *                    user/org with the x-dev-user-id / x-dev-org-id headers.
 *   anything else  → every request is rejected (fail closed).
 * AUTH_MODE defaults to "dev" outside production and is NOT enabled in production
 * unless explicitly set — never set it on a deployed system.
 */
export const DEV_ACTOR: Actor = { userId: "dev-user", orgId: "dev-org" };
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function authMode(): string {
  return process.env.AUTH_MODE || (process.env.NODE_ENV === "production" ? "none" : "dev");
}

export function getActor(request: Request): Actor {
  if (authMode() !== "dev") {
    throw new ServiceError("UNAUTHENTICATED", "Sign-in is required. No authentication provider is configured on this server.");
  }
  const userId = request.headers.get("x-dev-user-id") ?? DEV_ACTOR.userId;
  const orgId = request.headers.get("x-dev-org-id") ?? DEV_ACTOR.orgId;
  if (!SAFE_ID.test(userId) || !SAFE_ID.test(orgId)) throw new ServiceError("UNAUTHENTICATED", "Invalid development identity headers.");
  return { userId, orgId };
}
