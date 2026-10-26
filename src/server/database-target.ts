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
  try {
    const u = new URL(v);
    const user = decodeURIComponent(u.username);
    const userShape = user.includes(".") ? `postgres.<project ref> (${user.split(".").length - 1} dot)` : `${user || "(none)"} (no .<project ref> suffix — required by the Supabase pooler)`;
    return `host "${u.hostname}" port ${u.port || "(default 5432)"}, user ${userShape}, database "${u.pathname.slice(1) || "(none)"}"`;
  } catch {
    return "DATABASE_URL is not a valid URL";
  }
}
