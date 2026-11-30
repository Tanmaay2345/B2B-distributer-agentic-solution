import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { signingSecret } from "./signing-secret";
import type { DateRange } from "@/domain/document-date";
import type { SourceFolder, UploadDocumentType, UploadMode, UploadSource } from "@/domain/upload-intent";
import type { VoiceUploadLang } from "@/domain/voice-upload-messages";
import { UPLOADABLE_TYPES, UPLOAD_DOCUMENT_TYPES } from "@/domain/upload-intent";

/**
 * D-152: the action a voice upload command authorises — "ask this person to choose a file of this type from their
 * computer". The server cannot open anyone's file picker; it issues this action, the page shows it, and the person's
 * own click opens the picker (browser user activation). The file then goes through the ordinary upload route.
 *
 * The action is a signed token, not a database row (no migration): it names the organisation, the user, the document
 * type and when it expires, and only this server can make one. It grants NOTHING the person could not do already on
 * Upload Doc — the upload route still authenticates, checks the organisation, the file, duplicates (sha256 per
 * organisation), reading limits and creates the job exactly as for any upload. The token only ties the upload to the
 * voice request that asked for it (for the reply, the audit entry and expiry). Its id is derived from the request's
 * idempotency key, so the same spoken command (same transcription) always yields the same action id.
 */
/** D-153: long enough to share a folder, search it and confirm a file (was 3 minutes for the picker alone, D-152). */
export const UPLOAD_ACTION_TTL_MS = 10 * 60 * 1000;

export interface UploadActionClaims {
  /** Stable id of this action (derived from the organisation, user and request id). */
  id: string;
  intent: "upload_document";
  documentType: UploadDocumentType;
  source: UploadSource;
  action: "request_file_selection";
  /** The language the command was said in (and is answered in). */
  language: VoiceUploadLang;
  orgId: string;
  userId: string;
  conversationId: string | null;
  requestId: string;
  /**
   * D-153: what the browser looks for in the person's shared folders: upload (find, confirm, upload) or find only, and
   * the day asked for (a FILE search window, never taken as the invoice date).
   */
  criteria: {
    mode: UploadMode;
    date: DateRange | null;
    /** D-153 (retailer invoices): the retailer named (the organisation's record name when it matched one), if any. */
    retailer?: string | null;
    /** True when the name matched one of the organisation's retailer records. */
    retailerKnown?: boolean;
    /** D-157: the name as Gnani heard it, when it was matched to a record by similar spelling (said in the reply). */
    retailerHeardAs?: string;
    /** The shared folder named ("Download folder mein …"), if any. */
    folder?: SourceFolder | null;
    /** Whether the browser searches shared folders (retailer invoices only); otherwise the ordinary file picker. */
    discover?: boolean;
    /** "options dikhao": the page lists every candidate for the person to choose, even a clear single match. */
    showOptions?: boolean;
  };
  /** Whether this type may be uploaded into the reading workflow (UPLOADABLE_TYPES). A payment invoice can be found, not uploaded. */
  uploadable: boolean;
  issuedAt: string;
  expiresAt: string;
}

const key = (env: NodeJS.ProcessEnv) => {
  const secret = signingSecret(env); // D-162: Supabase secret; dev key outside production; per-process key for the local demo
  if (!secret) throw new Error("no signing key"); // fail closed: never sign with an empty key
  return createHmac("sha256", secret).update("voice-upload:action").digest();
};
const sign = (env: NodeJS.ProcessEnv, body: string) => createHmac("sha256", key(env)).update(body).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function uploadActionId(orgId: string, userId: string, requestId: string): string {
  const h = createHash("sha256").update(`voice-upload:${orgId}:${userId}:${requestId}`).digest("hex");
  return `ua-${h.slice(0, 32)}`;
}

export function issueUploadAction(
  input: { orgId: string; userId: string; documentType: UploadDocumentType; requestId: string; conversationId: string | null; language?: VoiceUploadLang; criteria?: UploadActionClaims["criteria"] },
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): { claims: UploadActionClaims; token: string } {
  const uploadable = UPLOADABLE_TYPES.has(input.documentType);
  const criteria = input.criteria ?? { mode: "upload" as const, date: null };
  // Only finding is ever issued for a type that is not uploadable (D-153: payment invoices can be found, not processed).
  if (!uploadable && criteria.mode !== "find") throw new Error(`not an uploadable type: ${input.documentType}`);
  const claims: UploadActionClaims = {
    id: uploadActionId(input.orgId, input.userId, input.requestId),
    intent: "upload_document",
    documentType: input.documentType,
    source: "local_computer",
    action: "request_file_selection",
    language: input.language ?? "en",
    orgId: input.orgId,
    userId: input.userId,
    conversationId: input.conversationId,
    requestId: input.requestId,
    criteria,
    uploadable,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + UPLOAD_ACTION_TTL_MS).toISOString(),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { claims, token: `${body}.${sign(env, body)}` };
}

export type UploadActionCheck = { ok: true; claims: UploadActionClaims } | { ok: false; code: "ACTION_INVALID" | "ACTION_EXPIRED" | "FORBIDDEN" };

/** Checks a token for this caller: genuine, unexpired, and issued to this user in this organisation. */
export function verifyUploadAction(token: string, actor: { orgId: string; userId: string }, now: Date, env: NodeJS.ProcessEnv = process.env): UploadActionCheck {
  if (typeof token !== "string" || token.length > 2000) return { ok: false, code: "ACTION_INVALID" };
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined || !same(mac, sign(env, body))) return { ok: false, code: "ACTION_INVALID" };
  let claims: UploadActionClaims;
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as UploadActionClaims;
  } catch {
    return { ok: false, code: "ACTION_INVALID" };
  }
  if (claims.intent !== "upload_document" || claims.action !== "request_file_selection" || !(UPLOAD_DOCUMENT_TYPES as readonly string[]).includes(claims.documentType)) return { ok: false, code: "ACTION_INVALID" };
  if (claims.orgId !== actor.orgId || claims.userId !== actor.userId) return { ok: false, code: "FORBIDDEN" };
  if (!(Date.parse(claims.expiresAt) > now.getTime())) return { ok: false, code: "ACTION_EXPIRED" };
  return { ok: true, claims };
}
