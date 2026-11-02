import { describe, expect, it } from "vitest";
import { databaseUrlProblem, describeDatabaseTarget } from "./database-target";

/** The log description of DATABASE_URL: host, port and user shape only — never the password. */
describe("describeDatabaseTarget", () => {
  const SECRET = "s3cretPassw0rd";
  it("describes a pooler URL without the password", () => {
    const d = describeDatabaseTarget(`postgresql://postgres.bfzpkeodgqlqelrsvdoi:${SECRET}@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres`);
    expect(d).toBe('host "aws-0-ap-northeast-1.pooler.supabase.com" port 6543, user postgres.<project ref> (1 dot), database "postgres"');
    expect(d).not.toContain(SECRET);
    expect(d).not.toContain("bfzpkeodgqlqelrsvdoi");
  });

  it("names the usual mistakes, never echoing the value", () => {
    expect(describeDatabaseTarget(`postgresql://postgres:${SECRET}@db.abc.supabase.co:5432/postgres`)).toMatch(/host "db\.abc\.supabase\.co".*no \.<project ref> suffix/);
    expect(describeDatabaseTarget(`"postgresql://postgres:${SECRET}@h:6543/postgres"`)).toBe("DATABASE_URL is wrapped in quotes; remove them");
    expect(describeDatabaseTarget(`DATABASE_URL=postgresql://postgres:${SECRET}@h/postgres`)).toMatch(/^DATABASE_URL does not start with postgresql:\/\//);
    expect(describeDatabaseTarget(`DATABASE_URL=postgresql://postgres:${SECRET}@h/postgres`)).not.toContain(SECRET);
    expect(describeDatabaseTarget(`postgresql://postgres.x:[YOUR-PASSWORD]@h:6543/postgres`)).toMatch(/brackets/);
    expect(describeDatabaseTarget("")).toBe("DATABASE_URL is empty");
  });

  it("names a URL whose @<host> part is missing (Preview 2026-11-02), never echoing the password", () => {
    const d = describeDatabaseTarget(`postgresql://postgres:${SECRET}-.supabase.co:5432/postgres`);
    expect(d).toBe("DATABASE_URL has no @ between the password and the host (the @<host> part is missing)");
    expect(d).not.toContain(SECRET);
    expect(databaseUrlProblem(`postgresql://postgres:${SECRET}-.supabase.co:5432/postgres`)).toBe(d);
    expect(databaseUrlProblem(`postgresql://postgres.ref:${SECRET}@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres`)).toBeNull();
  });
});
