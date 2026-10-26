/** Per-test-file PostgreSQL databases cloned from the migrated template (TEST ONLY). */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { inject } from "vitest";
import { PostgresRepository } from "./postgres";

const TEMPLATE_DB = "kirana_template";

export const pgAdminUrl = (): string => inject("pgAdminUrl");

export interface TestDatabase {
  url: string;
  /** Superuser connection (like the server's `postgres` role: RLS does not apply). */
  sql: postgres.Sql;
  repo: PostgresRepository;
  /** Creates an organisation with one user (auth.users + membership) and returns their ids. */
  addAccount(name?: string): Promise<{ orgId: string; userId: string }>;
  /** Adds another user to an existing organisation. */
  addUser(orgId: string): Promise<string>;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = pgAdminUrl();
  const name = `t_${randomUUID().replace(/-/g, "")}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name} template ${TEMPLATE_DB}`);
  const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
  const sql = postgres(url, { max: 4, onnotice: () => {} });
  const repo = PostgresRepository.connect(url);
  const addUser = async (orgId: string) => {
    const userId = randomUUID();
    await sql`insert into auth.users (id, email) values (${userId}, ${`${userId.slice(0, 8)}@example.test`})`;
    await sql`insert into memberships (org_id, user_id) values (${orgId}, ${userId})`;
    return userId;
  };
  return {
    url,
    sql,
    repo,
    addUser,
    async addAccount(orgName = "Test Distributor") {
      const [{ id }] = await sql`insert into organizations (name) values (${orgName}) returning id`;
      const orgId = String(id);
      return { orgId, userId: await addUser(orgId) };
    },
    async drop() {
      await repo.close();
      await sql.end();
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}
