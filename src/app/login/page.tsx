"use client";

import { createBrowserClient } from "@supabase/ssr";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";

/**
 * Sign-in (AUTH_MODE=supabase, D-042). Not in the Figma file: built from the existing
 * palette and components; no claim of a design match. Accounts are created by an
 * administrator (no self sign-up). Uses only the publishable key; the session cookie it
 * sets is verified by the server on every API call.
 */
/** Unfilled .env.local placeholders count as "not configured". */
const configured = (v: string | undefined) => (v && !/PASTE_|_HERE\b/.test(v) ? v : "");
const SUPABASE_URL = configured(process.env.NEXT_PUBLIC_SUPABASE_URL);
const KEY = configured(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);

/** Only same-site paths, so a crafted link cannot send the user elsewhere after sign-in. */
function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login") ? next : "/";
}

function SignIn() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const supabase = useMemo(() => (SUPABASE_URL && KEY ? createBrowserClient(SUPABASE_URL, KEY) : null), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedInAs, setSignedInAs] = useState<string | null>(null);

  useEffect(() => {
    supabase?.auth.getUser().then(({ data }) => setSignedInAs(data.user?.email ?? null), () => setSignedInAs(null));
  }, [supabase]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!supabase || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { error: failure } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (failure) {
        setError(failure.message === "Invalid login credentials" ? "Email or password is incorrect." : failure.message);
        return;
      }
      router.replace(next);
      router.refresh();
    } catch {
      setError("Cannot reach the sign-in service. Check your connection and retry.");
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    if (!supabase) return;
    setBusy(true);
    await supabase.auth.signOut().catch(() => undefined);
    setSignedInAs(null);
    setBusy(false);
  }

  return (
    <section aria-labelledby="login-h">
      <h1 id="login-h" className="page-title">Sign in</h1>
      {!supabase ? (
        <div className="banner warning" role="note">
          Sign-in is not configured on this installation (NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY are not set).
        </div>
      ) : signedInAs ? (
        <div className="card neutral upload-card">
          <p style={{ margin: 0 }}>Signed in as <strong>{signedInAs}</strong>.</p>
          <div className="actions">
            <button type="button" className="btn primary" onClick={() => router.replace(next)}>Continue</button>
            <button type="button" className="btn" onClick={signOut} disabled={busy}>Sign out</button>
          </div>
        </div>
      ) : (
        <form className="card neutral upload-card login-form" onSubmit={submit} aria-busy={busy}>
          <label htmlFor="email">Work email</label>
          <input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <label htmlFor="password">Password</label>
          <input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          {error && <p className="err" role="alert" style={{ margin: 0 }}>{error}</p>}
          <div className="actions">
            <button type="submit" className="btn primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
          </div>
          <p className="small muted" style={{ margin: 0 }}>Accounts are created by your administrator.</p>
        </form>
      )}
    </section>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <SignIn />
    </Suspense>
  );
}
