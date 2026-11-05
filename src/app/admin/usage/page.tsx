"use client";

import { useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import type { UsageDay } from "@/domain/reading-quota";

interface Report {
  limits: { provider: { perDay: number; tokensPerDay: number }; global: { perDay: number }; demo: { perDay: number } };
  days: UsageDay[];
}

const used = (a: UsageDay["attempts"]["demo"]) => a.succeeded + a.failed + a.expired + a.reserved;

/** Internal: paid reading and voice against their limits (D-085, D-086). Counts only; the data comes from an admin-only route. */
export default function UsagePage() {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  useEffect(() => {
    api<Report>("/api/admin/usage").then(setReport, (e: ApiError) => setError({ message: e.message, code: e.code }));
  }, []);
  if (error) return <ErrorNote error={error} />;
  if (!report) return <p className="muted">Loading…</p>;
  const today = report.days[0];
  const { limits } = report;
  return (
    <section aria-labelledby="usage-h">
      <h1 id="usage-h" className="page-title">Paid provider usage</h1>
      <p className="small muted">Last 7 days, UTC. Counts of attempts and requests, not money. Tokens are measured from Gemini&apos;s answers, after each call: the token budget is a stop signal, not a hard cap. The call limits are hard caps.</p>
      {today && (
        <p>
          Today: {today.providerCalls} of {limits.provider.perDay} Gemini calls · {today.tokens.toLocaleString("en-IN")} of {limits.provider.tokensPerDay.toLocaleString("en-IN")} tokens measured ·{" "}
          {used(today.attempts.demo) + used(today.attempts.signedIn)} of {limits.global.perDay} reading attempts · {used(today.attempts.demo)} of {limits.demo.perDay} demo attempts
        </p>
      )}
      <div className="table-scroll">
        <table className="grid list-table">
          <thead>
            <tr>
              <th>Day</th>
              <th className="num">Gemini calls</th>
              <th className="num">Tokens</th>
              <th className="num">Succeeded</th>
              <th className="num">Failed</th>
              <th className="num">Never sent</th>
              <th className="num">Blocked</th>
              <th className="num">Demo passes</th>
              <th className="num">Gnani transcriptions</th>
              <th className="num">Gnani spoken replies</th>
            </tr>
          </thead>
          <tbody>
            {report.days.map((d) => (
              <tr key={d.day}>
                <td>{d.day}</td>
                <td className="num">{d.providerCalls}</td>
                <td className="num">{d.tokens.toLocaleString("en-IN")}</td>
                <td className="num">{d.attempts.demo.succeeded + d.attempts.signedIn.succeeded}</td>
                <td className="num">{d.attempts.demo.failed + d.attempts.signedIn.failed + d.attempts.demo.expired + d.attempts.signedIn.expired}</td>
                <td className="num">{d.attempts.demo.released + d.attempts.signedIn.released}</td>
                <td className="num" title={d.blocked.map((b) => `${b.scope} ${b.window}${b.demo ? " (demo)" : ""}: ${b.count}`).join("\n")}>{d.blocked.reduce((n, b) => n + b.count, 0)}</td>
                <td className="num">{d.passesIssued}</td>
                <td className="num">{d.voiceCalls.find((c) => c.kind === "transcribe")?.count ?? 0}</td>
                <td className="num">{d.voiceCalls.find((c) => c.kind === "speak")?.count ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
