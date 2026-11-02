/**
 * A password-free description of where DATABASE_URL points, for the log line written when the database cannot be
 * reached (e.g. ENOTFOUND on Vercel). Never includes the password; the user name is reduced to its shape.
 */
export function describeDatabaseTarget(value: string | undefined): string {
  if (!value?.trim()) return "DATABASE_URL is empty";
  const v = value.trim();
  if (/^["']/.test(v)) return "DATABASE_URL is wrapped in quotes; remove them";
  const scheme = v.split("://")[0];
  if (!/^postgres(ql)?$/i.test(scheme)) return `DATABASE_URL does not start with postgresql:// (starts with "${scheme.slice(0, 20).replace(/[^A-Za-z0-9_=:.-]/g, "?")}")`;
  if (v.includes("[") || v.includes("]")) return "DATABASE_URL still contains [ ] brackets (placeholder not replaced?)";
  // postgresql://user:password@host:port/db — without the "@" the password runs into the host (Preview, 2026-11-02).
  if (!v.slice(scheme.length + 3).includes("@")) return "DATABASE_URL has no @ between the password and the host (the @<host> part is missing)";
  try {
    const u = new URL(v);
    if (!u.hostname) return "DATABASE_URL has no host after the @";
    const user = decodeURIComponent(u.username);
    const userShape = user.includes(".") ? `postgres.<project ref> (${user.split(".").length - 1} dot)` : `${user || "(none)"} (no .<project ref> suffix — required by the Supabase pooler)`;
    return `host "${u.hostname}" port ${u.port || "(default 5432)"}, user ${userShape}, database "${u.pathname.slice(1) || "(none)"}"`;
  } catch {
    return "DATABASE_URL is not a valid URL (a password containing @ # / ? or % must be percent-encoded)";
  }
}

/** What is wrong with DATABASE_URL's format (password-free), or null when it is a usable connection URL. */
export function databaseUrlProblem(value: string | undefined): string | null {
  const d = describeDatabaseTarget(value);
  return d.startsWith("DATABASE_URL") ? d : null;
}
