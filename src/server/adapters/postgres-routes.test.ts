import { createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as approveRoute from "@/app/api/batches/[id]/confirm/route";
import * as documentRoute from "@/app/api/batches/[id]/document/route";
import * as editsRoute from "@/app/api/batches/[id]/edits/route";
import * as batchRoute from "@/app/api/batches/[id]/route";
import * as batchesRoute from "@/app/api/batches/route";
import * as orderRoute from "@/app/api/orders/[orderId]/route";
import type { ExtractionOutput } from "@/domain/extraction";
import type { AuthContext } from "../auth";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService } from "../service";
import { SupabaseIdentity } from "../supabase-auth";
import { RuleBasedInterpreter } from "../voice/offline";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";

/**
 * The real API route handlers in AUTH_MODE=supabase over the PostgreSQL schema:
 * identity from a signed Supabase access token (verified against a local JWKS stand-in),
 * organisation from the memberships table. Proves authorization is enforced by the
 * backend for raw HTTP requests, whatever the browser sends.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", "pkt"), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt 1kg", "20")] }],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const b64url = (v: Buffer | string) => Buffer.from(v).toString("base64url");

const g = globalThis as unknown as { batchService?: BatchService; authContext?: AuthContext };
let db: TestDatabase;
let files: string;
let server: Server;
let key: KeyObject;
let A: { orgId: string; userId: string };
let B: { orgId: string; userId: string };

function tokenFor(sub: string, signer: KeyObject = key) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: "ES256", kid: "k1", typ: "JWT" }));
  const p = b64url(JSON.stringify({ sub, role: "authenticated", aud: "authenticated", iat: now, exp: now + 600 }));
  return `${h}.${p}.${b64url(sign("sha256", Buffer.from(`${h}.${p}`), { key: signer, dsaEncoding: "ieee-p1363" }))}`;
}

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(handler: Handler, params: Record<string, string>, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await handler(
    new Request("http://localhost/api/x", { method: opts.body === undefined ? "GET" : "POST", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
    { params: Promise.resolve(params) },
  );
  const type = res.headers.get("content-type") ?? "";
  const json = type.includes("json") ? await res.json() : null;
  return { status: res.status, code: json && !json.ok ? (json.error.code as string) : null, data: json?.data };
}

describe.skipIf(!pgAdminUrl())("API routes with Supabase sign-in and PostgreSQL", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    files = await mkdtemp(path.join(tmpdir(), "pg-routes-"));
    ({ privateKey: key } = generateKeyPairSync("ec", { namedCurve: "P-256" }));
    const jwk = { ...createPublicKey(key).export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" };
    server = createServer((r, res) => {
      if (r.url === "/auth/v1/.well-known/jwks.json") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
      else res.writeHead(401, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;

    A = await db.addAccount("Distributor A");
    B = await db.addAccount("Distributor B");
    vi.stubEnv("AUTH_MODE", "supabase");
    g.batchService = new BatchService({
      storage: new LocalDocumentStorage(files),
      repo: db.repo,
      extractor: new FixtureExtractor(SLIP),
      interpreter: new RuleBasedInterpreter(),
    });
    g.authContext = { identity: new SupabaseIdentity(url, "sb_publishable_test"), memberships: db.repo };
  });
  afterAll(async () => {
    delete g.batchService;
    delete g.authContext;
    vi.unstubAllEnvs();
    await new Promise<void>((r) => server.close(() => r()));
    await db?.drop();
    await rm(files, { recursive: true, force: true });
  });

  it("serves each distributor only its own records, from a verified session, through the real routes", async () => {
    const a = g.batchService!.forActor(A);
    const up = await a.upload({ bytes: PNG, originalName: "slip.png" });
    const batch = await a.runExtraction(up.id);
    const ta = tokenFor(A.userId);
    const tb = tokenFor(B.userId);

    const listA = await call(batchesRoute.GET as Handler, {}, { token: ta });
    expect(listA.status).toBe(200);
    expect(listA.data.batches.map((x: { id: string }) => x.id)).toEqual([batch.id]);
    expect((await call(batchesRoute.GET as Handler, {}, { token: tb })).data.batches).toEqual([]);

    // B cannot read, edit, approve or download A's document — even claiming A's organisation in dev headers.
    const spoof = { "x-dev-user-id": A.userId, "x-dev-org-id": A.orgId };
    expect((await call(batchRoute.GET as Handler, { id: batch.id }, { token: tb, headers: spoof })).status).toBe(404);
    expect((await call(documentRoute.GET as Handler, { id: batch.id }, { token: tb })).status).toBe(404);
    const op = { op: "set_row_field", rowId: batch.review!.rows[0].id, field: "quantity", status: "present", value: "21" };
    expect((await call(editsRoute.POST as Handler, { id: batch.id }, { token: tb, body: { op, expectedRevision: batch.revision } })).status).toBe(404);
    expect((await call(approveRoute.POST as Handler, { id: batch.id }, { token: tb, body: { revision: batch.revision } })).status).toBe(404);

    // A corrects and approves; the draft order is visible to A only.
    const edited = await call(editsRoute.POST as Handler, { id: batch.id }, { token: ta, body: { op, expectedRevision: batch.revision, requestId: "req-12345678" } });
    expect(edited.status).toBe(200);
    const approved = await call(approveRoute.POST as Handler, { id: batch.id }, { token: ta, body: { revision: edited.data.batch.revision } });
    expect(approved.status).toBe(200);
    const orderId = approved.data.orders[0].id;
    expect((await call(orderRoute.GET as Handler, { orderId }, { token: ta })).data.order.lines[0].qnty).toBe(21);
    expect((await call(orderRoute.GET as Handler, { orderId }, { token: tb })).status).toBe(404);
    expect((await call(documentRoute.GET as Handler, { id: batch.id }, { token: ta })).status).toBe(200);
  });

  it("refuses requests without a valid session, and users without a distributor account", async () => {
    const { privateKey: attacker } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(await call(batchesRoute.GET as Handler, {})).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(await call(batchesRoute.GET as Handler, {}, { token: tokenFor(A.userId, attacker) })).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(await call(batchesRoute.GET as Handler, {}, { headers: { "x-dev-user-id": "dev-user", "x-dev-org-id": "dev-org" } })).toMatchObject({ status: 401 });
    expect(await call(batchesRoute.GET as Handler, {}, { token: tokenFor(randomUUID()) })).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("rejects an unauthenticated upload before reading its body", async () => {
    let read = false;
    const body = new ReadableStream({
      pull(c) {
        read = true;
        c.enqueue(new Uint8Array(10));
        c.close();
      },
    }, { highWaterMark: 0 }); // pulled only when someone actually reads the body
    const res = await batchesRoute.POST(new Request("http://localhost/api/batches", { method: "POST", body, headers: { "content-type": "multipart/form-data; boundary=x" }, duplex: "half" } as RequestInit));
    expect(res.status).toBe(401);
    expect(read).toBe(false);
  });
});
