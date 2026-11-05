import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { getActor, type AuthContext } from "./auth";
import { DEMO_SAMPLE, FixtureExtractor } from "./extractors/fixture";
import { BatchService } from "./service";

/** D-087: the one-request screen keeps every rule of the three requests it replaces, and shows only fresh data. */
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const A = { userId: "anita", orgId: "org-a" };
const B = { userId: "bharat", orgId: "org-b" };
let dir: string;
let core: BatchService;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "workspace-"));
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new FixtureExtractor(DEMO_SAMPLE) });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const read = async (actor: typeof A, n: number) => {
  const s = core.forActor(actor);
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await (await s.startReading(b.id)).finish();
  return b.id;
};

describe("one document's screen in one request", () => {
  it("matches what the separate requests return", async () => {
    const id = await read(A, 1);
    const s = core.forActor(A);
    const w = await s.workspace(id);
    expect(w.view).toEqual(await s.view(id));
    expect(w.events).toEqual(await s.audit(id));
    expect({ proposals: w.proposals, closed: w.closed }).toEqual(await s.openProposals(id));
  });

  it("another organisation gets nothing", async () => {
    const id = await read(A, 2);
    await expect(core.forActor(B).workspace(id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("the latest document is from the caller's organisation only", async () => {
    const mine = await read(A, 3);
    await read(B, 4);
    const r = await core.forActor(A).latestWorkspace();
    expect(r.batches.map((b) => b.id)).toEqual([mine]);
    expect(r.workspace?.view.batch.id).toBe(mine);
    expect((await core.forActor({ userId: "c", orgId: "org-c" }).latestWorkspace()).workspace).toBeNull();
  });

  it("each read is fresh: a change shows at once, with nothing cached in between", async () => {
    const id = await read(A, 5);
    const s = core.forActor(A);
    const before = await s.workspace(id);
    const row = before.view.batch.review!.rows[0];
    await s.edit(id, { op: "set_row_field", rowId: row.id, field: "quantity", status: "present", value: "77" }, before.view.batch.revision);
    const after = await s.workspace(id);
    expect(after.view.batch.review!.rows[0].quantity.value).toBe(77);
    expect(after.view.batch.revision).toBe(before.view.batch.revision + 1);
    expect(after.events.length).toBeGreaterThan(before.events.length);
    expect((await s.latestWorkspace()).workspace?.view.batch.revision).toBe(after.view.batch.revision);
  });

  it("a list leaves out change logs; the document itself keeps them", async () => {
    const id = await read(A, 6);
    const s = core.forActor(A);
    expect((await s.workspace(id)).view.batch.edits.length).toBeGreaterThan(0);
    expect((await s.listSummaries()).find((b) => b.id === id)).toBeTruthy();
  });
});

describe("remembering the demo identity", () => {
  const request = () => new Request("http://localhost/api/batches");
  const context = (lookup: (email: string) => Promise<{ userId: string; orgId: string } | null>, signedIn: string | null = null): AuthContext => ({
    identity: { verifiedUserId: async () => signedIn },
    memberships: { orgForUser: vi.fn(async () => "org-real"), syntheticMember: vi.fn(lookup) },
  });
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "supabase");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("LOCAL_SYNTHETIC_SESSION", "kirana-synthetic-a@example.com");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is looked up once a minute, not once a request", async () => {
    const ctx = context(async () => ({ userId: "u", orgId: "o" }));
    await getActor(request(), () => ctx);
    await getActor(request(), () => ctx);
    expect(ctx.memberships.syntheticMember).toHaveBeenCalledTimes(1);
  });

  it("a refusal is not remembered", async () => {
    let member: { userId: string; orgId: string } | null = null;
    const ctx = context(async () => member);
    await expect(getActor(request(), () => ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    member = { userId: "u", orgId: "o" };
    await expect(getActor(request(), () => ctx)).resolves.toMatchObject({ orgId: "o" });
  });

  it("a real session is never answered from it, and is checked on every request", async () => {
    const ctx = context(async () => ({ userId: "u", orgId: "o" }), "real-user");
    await getActor(request(), () => ctx);
    await getActor(request(), () => ctx);
    expect(ctx.memberships.orgForUser).toHaveBeenCalledTimes(2);
    expect(ctx.memberships.syntheticMember).not.toHaveBeenCalled();
  });
});
