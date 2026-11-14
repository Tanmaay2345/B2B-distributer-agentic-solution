import { describe, expect, it } from "vitest";
import { ConfigurationError, supabaseConfig } from "./container";
import { previewDatabaseProblem, previewTargetProblem, supabaseProjectRef } from "./supabase-project";

/**
 * D-070: once Preview has its own Supabase project, a Preview deployment must never use the Production one, and its
 * settings must all name one project. Production is never affected. Made-up refs and placeholder secrets only.
 */
const PROD = "prodprojectref0000001";
const PREV = "previewprojectref0002";
const settings = (ref: string, extra: Record<string, string> = {}) => ({
  PERSISTENCE: "supabase",
  AUTH_MODE: "supabase",
  DATABASE_URL: `postgresql://postgres.${ref}:not-a-real-password@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`,
  SUPABASE_URL: `https://${ref}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  SUPABASE_SECRET_KEY: "sb_secret_test",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  ...extra,
});

describe("supabaseProjectRef", () => {
  it("reads the ref from the API URL, the pooler user and the direct host, and nothing else", () => {
    expect(supabaseProjectRef(`https://${PROD}.supabase.co`)).toBe(PROD);
    expect(supabaseProjectRef(`postgresql://postgres.${PROD}:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`)).toBe(PROD);
    expect(supabaseProjectRef(`postgresql://postgres:pw@db.${PROD}.supabase.co:5432/postgres`)).toBe(PROD);
    expect(supabaseProjectRef("postgresql://kirana:pw@localhost:5432/kirana")).toBeNull();
    expect(supabaseProjectRef("not a url")).toBeNull();
    expect(supabaseProjectRef(undefined)).toBeNull();
  });
});

describe("previewDatabaseProblem", () => {
  it("Production is never affected, even with the guard set", () => {
    expect(previewDatabaseProblem({ ...settings(PROD), VERCEL_ENV: "production", PRODUCTION_SUPABASE_REF: PROD } as never)).toBeNull();
    expect(previewDatabaseProblem({ ...settings(PROD), PRODUCTION_SUPABASE_REF: PROD } as never)).toBeNull(); // local
  });

  it("today's shared Preview keeps working until PRODUCTION_SUPABASE_REF is set", () => {
    expect(previewDatabaseProblem({ ...settings(PROD), VERCEL_ENV: "preview" } as never)).toBeNull();
  });

  it("Preview on the Production project is refused once the guard is set; its own project is accepted", () => {
    expect(previewDatabaseProblem({ ...settings(PROD), VERCEL_ENV: "preview", PRODUCTION_SUPABASE_REF: PROD } as never)).toMatch(/Preview is configured with the Production Supabase project/);
    expect(previewDatabaseProblem({ ...settings(PREV), VERCEL_ENV: "preview", PRODUCTION_SUPABASE_REF: PROD } as never)).toBeNull();
  });

  it("a half-switched Preview (database on one project, sign-in on another) is refused", () => {
    const half = { ...settings(PREV), VERCEL_ENV: "preview", NEXT_PUBLIC_SUPABASE_URL: `https://${PROD}.supabase.co` };
    expect(previewDatabaseProblem(half as never)).toMatch(/different Supabase projects/);
    expect(previewDatabaseProblem({ ...settings(PREV), VERCEL_ENV: "preview", DATABASE_URL: settings(PROD).DATABASE_URL } as never)).toMatch(/different Supabase projects/);
  });

  it("the message names refs only, never a password or key", () => {
    const msg = previewDatabaseProblem({ ...settings(PROD), VERCEL_ENV: "preview", PRODUCTION_SUPABASE_REF: PROD } as never)!;
    expect(msg).not.toMatch(/not-a-real-password|sb_secret|sb_publishable/);
  });
});

describe("previewTargetProblem: the gate of the Preview setup scripts (M9, A2)", () => {
  const env = (ref: string, extra: Record<string, string> = {}) => ({ ...settings(ref), PRODUCTION_SUPABASE_REF: PROD, ...extra }) as never;
  it("the new project, named explicitly, with every setting on it: allowed", () => {
    expect(previewTargetProblem(env(PREV), PREV)).toBeNull();
    expect(previewTargetProblem(env(PREV), ` ${PREV.toUpperCase()} `)).toBeNull();
  });
  it("refused without PRODUCTION_SUPABASE_REF, without --expect-ref, or with a malformed one", () => {
    expect(previewTargetProblem({ ...settings(PREV) } as never, PREV)).toMatch(/PRODUCTION_SUPABASE_REF is not set/);
    expect(previewTargetProblem(env(PREV), undefined)).toMatch(/--expect-ref/);
    expect(previewTargetProblem(env(PREV), "short")).toMatch(/--expect-ref/);
  });
  it("refused when the named project, or any setting, is Production", () => {
    expect(previewTargetProblem(env(PROD), PROD)).toMatch(/--expect-ref is the Production project/);
    expect(previewTargetProblem(env(PROD), PREV)).toMatch(/DATABASE_URL points to the Production project/);
    expect(previewTargetProblem(env(PREV, { SUPABASE_URL: `https://${PROD}.supabase.co` }), PREV)).toMatch(/SUPABASE_URL points to the Production project/);
    expect(previewTargetProblem(env(PREV, { NEXT_PUBLIC_SUPABASE_URL: `https://${PROD}.supabase.co` }), PREV)).toMatch(/NEXT_PUBLIC_SUPABASE_URL points to the Production project/);
  });
  it("refused when a setting points elsewhere (e.g. a value left in the shell) or is missing", () => {
    expect(previewTargetProblem(env("otherprojectref000003"), PREV)).toMatch(/points to project otherprojectref000003, not the one named by --expect-ref/);
    expect(previewTargetProblem(env(PREV, { DATABASE_URL: "postgresql://kirana:pw@localhost:5432/kirana" }), PREV)).toMatch(/DATABASE_URL is missing or is not a Supabase project URL/);
  });
  it("messages name refs only, never a password or key", () => {
    expect(previewTargetProblem(env(PROD), PREV)).not.toMatch(/not-a-real-password|sb_secret|sb_publishable/);
  });
});

describe("supabaseConfig refuses a Preview on the Production database (503 NOT_CONFIGURED)", () => {
  it("throws ConfigurationError for Preview on Production; accepts Preview on its own project", () => {
    expect(() => supabaseConfig({ ...settings(PROD), VERCEL_ENV: "preview", PRODUCTION_SUPABASE_REF: PROD } as never)).toThrow(ConfigurationError);
    expect(supabaseConfig({ ...settings(PREV), VERCEL_ENV: "preview", PRODUCTION_SUPABASE_REF: PROD } as never).url).toBe(`https://${PREV}.supabase.co`);
    expect(supabaseConfig({ ...settings(PROD), VERCEL_ENV: "production", PRODUCTION_SUPABASE_REF: PROD } as never).url).toBe(`https://${PROD}.supabase.co`);
  });
});
