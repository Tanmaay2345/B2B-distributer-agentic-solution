/**
 * Which Supabase project each setting points to (D-070), read from the project ref in the URLs — never from a
 * password or key. Used to stop a Preview deployment from writing to the Production database once the two are
 * separated: set PRODUCTION_SUPABASE_REF (the Production project ref, not a secret) for Preview only.
 */

/** The project ref in https://<ref>.supabase.co, postgresql://postgres.<ref>:…@…pooler.supabase.com, or db.<ref>.supabase.co. */
export function supabaseProjectRef(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    let m = host.match(/^([a-z0-9]{15,30})\.supabase\.(?:co|in)$/) ?? host.match(/^db\.([a-z0-9]{15,30})\.supabase\.(?:co|in)$/);
    if (m) return m[1];
    m = decodeURIComponent(u.username).toLowerCase().match(/^[a-z_]+\.([a-z0-9]{15,30})$/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Null when the settings are safe; otherwise what is wrong, without secrets. Applies to Vercel Preview only:
 *   - the database, the API URL and the browser URL must belong to one project (a half-switched configuration
 *     would sign people in on one project and store their data in another);
 *   - with PRODUCTION_SUPABASE_REF set, that project must not be the Production one.
 * Without PRODUCTION_SUPABASE_REF only the first rule applies, so nothing changes until it is configured.
 */
export function previewDatabaseProblem(env: NodeJS.ProcessEnv): string | null {
  if (env.VERCEL_ENV !== "preview") return null;
  const refs = {
    DATABASE_URL: supabaseProjectRef(env.DATABASE_URL),
    SUPABASE_URL: supabaseProjectRef(env.SUPABASE_URL),
    NEXT_PUBLIC_SUPABASE_URL: supabaseProjectRef(env.NEXT_PUBLIC_SUPABASE_URL),
  };
  const known = Object.entries(refs).filter(([, r]) => r !== null) as [string, string][];
  const distinct = [...new Set(known.map(([, r]) => r))];
  if (distinct.length > 1) {
    return `Preview settings point to different Supabase projects (${known.map(([k, r]) => `${k}: ${r}`).join(", ")}). Use one project for all of them.`;
  }
  const production = env.PRODUCTION_SUPABASE_REF?.trim().toLowerCase();
  if (production && distinct[0] === production) {
    return `Preview is configured with the Production Supabase project (${production}). Give Preview its own project's DATABASE_URL, SUPABASE_URL, SUPABASE_SECRET_KEY and public Supabase settings.`;
  }
  return null;
}

/**
 * M9 (A2): the gate the Preview setup scripts pass before they connect to anything. Null when safe; otherwise why not.
 * Stricter than `previewDatabaseProblem`, because these scripts write test accounts and run outside Vercel:
 *   - PRODUCTION_SUPABASE_REF must be set (without it, "not Production" cannot be checked);
 *   - the person must name the target project (`expectedRef`, from the new project's dashboard), so a stray
 *     DATABASE_URL left in the shell — which `node --env-file` does not override — cannot silently become the target;
 *   - DATABASE_URL, SUPABASE_URL and NEXT_PUBLIC_SUPABASE_URL must all be that one project, and it must not be Production.
 */
export function previewTargetProblem(env: NodeJS.ProcessEnv, expectedRef: string | undefined): string | null {
  const production = env.PRODUCTION_SUPABASE_REF?.trim().toLowerCase();
  if (!production) return "PRODUCTION_SUPABASE_REF is not set, so this cannot prove the target is not Production. Add the Production project ref to .env.preview.local.";
  const expected = expectedRef?.trim().toLowerCase();
  if (!expected || !/^[a-z0-9]{15,30}$/.test(expected)) return "Name the NEW Preview project explicitly: add --expect-ref <project ref> (Project Settings → General → Project ID).";
  if (expected === production) return `--expect-ref is the Production project (${production}). The Preview setup only runs against a different project.`;
  const refs = {
    DATABASE_URL: supabaseProjectRef(env.DATABASE_URL),
    SUPABASE_URL: supabaseProjectRef(env.SUPABASE_URL),
    NEXT_PUBLIC_SUPABASE_URL: supabaseProjectRef(env.NEXT_PUBLIC_SUPABASE_URL),
  };
  for (const [key, ref] of Object.entries(refs)) {
    if (!ref) return `${key} is missing or is not a Supabase project URL.`;
    if (ref === production) return `${key} points to the Production project (${production}). Refused.`;
    if (ref !== expected) return `${key} points to project ${ref}, not the one named by --expect-ref (${expected}). Check for a value left in your shell, which overrides .env.preview.local.`;
  }
  return null;
}
