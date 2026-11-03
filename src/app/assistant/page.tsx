"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import type { BatchSummary } from "@/components/status";
import { WorkspaceCommand, navigationHref } from "@/components/workspace-command";
import { documentHref } from "@/components/opening";

/**
 * Voice Assistant (D-062). Spoken or typed instructions go through the same server path as everywhere
 * else: transcription (when speech is on), the command interpreter, a proposal, the employee's
 * confirmation, the audited change. Changes to a document's lines are made on its review screen, where
 * the proposal is shown next to the table it changes; this page opens that screen with the assistant ready.
 */
export default function AssistantPage() {
  const router = useRouter();
  const [voice, setVoice] = useState<{ enabled: boolean; provider: string; offlineTest: boolean } | null>(null);
  const [docs, setDocs] = useState<BatchSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [v, b] = await Promise.all([
        api<{ enabled: boolean; provider: string; offlineTest: boolean }>("/api/voice/transcriptions"),
        api<{ batches: BatchSummary[] }>("/api/batches"),
      ]);
      setVoice(v);
      setDocs(b.batches.filter((d) => d.status === "in_review").sort((x, y) => y.createdAt.localeCompare(x.createdAt)));
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section aria-labelledby="assistant-h">
      <h1 id="assistant-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/micro.png" alt="" width={24} height={24} />
        Voice Assistant
      </h1>

      {voice && !voice.enabled && (
        <div className="banner info" role="status">
          Speech recognition is turned off on this installation: type the instruction instead. Everything else works the same.
        </div>
      )}
      {voice?.offlineTest && (
        <div className="banner warning" role="note">
          Test mode: recordings are checked but not recognised (offline test provider, no speech service).
        </div>
      )}

      <WorkspaceCommand onNavigate={(to, retailer) => router.push(navigationHref(to, retailer))} />

      <section className="panel" aria-labelledby="assistant-docs-h">
        <h2 id="assistant-docs-h">Change a document by voice</h2>
        <p className="small muted">
          Open a document in review; the assistant there understands its retailers and products. Every change is shown first and is
          applied only when you press Apply change. Approving the orders stays a separate button.
        </p>
        {error && (
          <>
            <ErrorNote error={error} />
            <button className="btn" onClick={load}>Try again</button>
          </>
        )}
        {!error && docs === null && <p className="muted">Loading…</p>}
        {docs !== null && docs.length === 0 && (
          <p className="muted">
            No document is waiting for review. <Link href="/?upload=1">Upload a document</Link> first.
          </p>
        )}
        {docs !== null && docs.length > 0 && (
          <div className="table-scroll">
            <table className="grid list-table">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Uploaded</th>
                  <th className="num">Retailers</th>
                  <th className="num">Lines</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id}>
                    <td>
                      {d.originalName} {d.demo && <span className="badge demo">DEMO DATA</span>}
                    </td>
                    <td>{new Date(d.createdAt).toLocaleString("en-IN")}</td>
                    <td className="num">{d.retailerCount}</td>
                    <td className="num">{d.rowCount}</td>
                    <td>
                      <Link className="btn primary" href={`${documentHref(d.id)}?assistant=1`}>
                        Open with assistant
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="assistant-help-h">
        <h2 id="assistant-help-h">What you can say</h2>
        <ul className="small">
          <li>On a document: “Change Colgate quantity to 30 for Raju General Store”, “Add two boxes of Surf Excel to Annapurna Stores”, “Remove Dettol from Raju General Store”, “Move Good Day to New Bharat Kirana”, “Undo the last change”, “What needs review?”</li>
          <li>Anywhere: “Show documents that need review”, “Show the orders for Raju General Store”, “Show retailers”, “Upload a document”.</li>
          <li>Hindi–English mixed phrasing in the tested forms, e.g. “Raju General Store ke liye Colgate quantity tees kar do”. Anything not understood is refused with a reason and nothing changes.</li>
        </ul>
      </section>
    </section>
  );
}
