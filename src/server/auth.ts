import type { Actor } from "@/domain/types";
import { ServiceError } from "./service";
import { fallbackSessionEmail } from "./synthetic-session";
import { passIdOf } from "./demo-pass";
import { networkKey } from "./network-key";

/**
 * Who is calling (D-023, D-042). Decided on the server for every request:
 *   AUTH_MODE=supabase → a Supabase Auth session (cookie set by the sign-in page, or an
 *                        `Authorization: Bearer <access token>` header), verified with
 *                        Supabase; the organisation comes from the user's membership row,
 *                        never from anything the browser sends.
 *   AUTH_MODE=dev      → a local dev user; tests and tools may impersonate another
 *                        user/org with the x-dev-user-id / x-dev-org-id headers.
 *   anything else      → every request is rejected (fail closed).
 * AUTH_MODE defaults to "dev" outside production and is NOT enabled in production
 * unless explicitly set — never set AUTH_MODE=dev on a deployed system.
 */
export const DEV_ACTOR: Actor = { userId: "dev-user", orgId: "dev-org" };
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function authMode(): string {
  return process.env.AUTH_MODE || (process.env.NODE_ENV === "production" ? "none" : "dev");
}

/** Verifies the caller's Supabase session. Returns the user's id, or null when there is no valid session. */
export interface IdentityVerifier {
  verifiedUserId(request: Request): Promise<string | null>;
}

export interface Memberships {
  orgForUser(userId: string): Promise<string | null>;
  /** The member of a SYNTHETIC TEST organisation with this address (local test session, D-053), or null. */
  syntheticMember?(email: string): Promise<Actor | null>;
}

export interface AuthContext {
  identity: IdentityVerifier;
  memberships: Memberships;
}

/**
 * The synthetic account behind the local, Preview and demo sessions never changes while a server runs, and every public
 * request needs it (D-087). Kept for a minute per server. Only this lookup: a real sign-in is checked on every request.
 */
const SYNTHETIC_MEMBER_TTL_MS = 60_000;
const syntheticMembers = new WeakMap<Memberships, Map<string, { actor: Actor; until: number }>>();
async function syntheticMember(memberships: Memberships, email: string): Promise<Actor | null> {
  const known = syntheticMembers.get(memberships) ?? new Map<string, { actor: Actor; until: number }>();
  syntheticMembers.set(memberships, known);
  const hit = known.get(email);
  if (hit && hit.until > Date.now()) return hit.actor;
  const actor = (await memberships.syntheticMember?.(email)) ?? null;
  if (actor) known.set(email, { actor, until: Date.now() + SYNTHETIC_MEMBER_TTL_MS });
  return actor;
}

export async function getActor(request: Request, supabase?: () => AuthContext): Promise<Actor> {
  const mode = authMode();
  if (mode === "supabase") {
    if (!supabase) throw new ServiceError("UNAUTHENTICATED", "Sign-in is not configured on this server.");
    const { identity, memberships } = supabase();
    const userId = await identity.verifiedUserId(request);
    if (!userId) {
      // Local test session (D-053), Vercel Preview demo session (D-058) or Production demo workspace (D-064):
      // explicitly switched on, synthetic organisation only.
      const fallback = fallbackSessionEmail(request.url);
      if (fallback && memberships.syntheticMember) {
        const actor = await syntheticMember(memberships, fallback.email);
        const label = { local: "local test session", preview: "Preview demo session", "production-demo": "Production demo workspace" }[fallback.kind];
        if (!actor) throw new ServiceError("FORBIDDEN", `The ${label} needs ${fallback.email} to be a member of a SYNTHETIC TEST organisation (npm run supabase:synthetic-accounts).`);
        // Public on Production: no paid calls for this visitor (the service enforces it).
        if (fallback.kind !== "production-demo") return actor;
        const pass = passIdOf(request, new Date());
        return { ...actor, demoWorkspace: true, networkKey: networkKey(request), ...(pass ? { clientKey: `pass:${pass}` } : {}) };
      }
      throw new ServiceError("UNAUTHENTICATED", "Sign in to continue.");
    }
    const orgId = await memberships.orgForUser(userId);
    if (!orgId) throw new ServiceError("FORBIDDEN", "Your sign-in is not linked to a distributor account yet. Ask your administrator to add you.");
    return { userId, orgId };
  }
  if (mode !== "dev") {
    throw new ServiceError("UNAUTHENTICATED", "Sign-in is required. No authentication provider is configured on this server.");
  }
  const userId = request.headers.get("x-dev-user-id") ?? DEV_ACTOR.userId;
  const orgId = request.headers.get("x-dev-org-id") ?? DEV_ACTOR.orgId;
  if (!SAFE_ID.test(userId) || !SAFE_ID.test(orgId)) throw new ServiceError("UNAUTHENTICATED", "Invalid development identity headers.");
  return { userId, orgId };
}
