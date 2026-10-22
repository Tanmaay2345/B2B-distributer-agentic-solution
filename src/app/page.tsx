"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AgentPanel } from "@/components/agent-panel";
import { ApiError, STATUS_LABEL, api } from "@/components/api";

interface BatchSummary {
  id: string;
  createdAt: string;
  status: string;
  originalName: string;
  demo: boolean;
  retailerCount: number;
  rowCount: number;
}

export default function HomePage() {
  const router = useRouter();
  const [batches, setBatches] = useState<BatchSummary[] | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; batchId?: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setBatches((await api<{ batches: BatchSummary[] }>("/api/batches")).batches);
    } catch (e) {
      setError({ message: (e as Error).message });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const { batchId } = await api<{ batchId: string }>("/api/batches", { method: "POST", body: form });
      router.push(`/batches/${batchId}`);
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, batchId: err.details?.batchId as string | undefined });
      setBusy(false);
    }
  }

  return (
    <>
      <AgentPanel onChanged={load} />
      <section className="panel" aria-labelledby="upload-h">
        <h2 id="upload-h">Upload a salesperson&apos;s paper record</h2>
        <p className="muted small">
          Photo (JPEG, PNG, WEBP, up to 5 MB) or PDF scan (up to 20 MB). One file per salesperson-day.
          Nothing is sent to Diamond — you will review everything first.
        </p>
        {error && (
          <div className="banner error" role="alert">
            {error.message}{" "}
            {error.batchId && <Link href={`/batches/${error.batchId}`}>Open the existing upload</Link>}
          </div>
        )}
        <form onSubmit={upload} className="upload-drop">
          <label htmlFor="file" className="lbl">Document </label>
          <input
            id="file"
            type="file"
            accept="image/jpeg,image/png,image/webp,application/pdf"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />{" "}
          <button className="btn primary" type="submit" disabled={!file || busy}>
            {busy ? "Uploading…" : "Upload and extract"}
          </button>
        </form>
      </section>

      <section className="panel" aria-labelledby="list-h">
        <h2 id="list-h">Uploaded documents</h2>
        {batches === null ? (
          <p className="muted">Loading…</p>
        ) : batches.length === 0 ? (
          <p className="muted">No documents uploaded yet.</p>
        ) : (
          <table className="grid list-table">
            <thead>
              <tr>
                <th>Uploaded</th>
                <th>File</th>
                <th>Status</th>
                <th className="num">Retailers</th>
                <th className="num">Rows</th>
              </tr>
            </thead>
            <tbody>
              {batches.map((b) => (
                <tr key={b.id}>
                  <td>{new Date(b.createdAt).toLocaleString("en-IN")}</td>
                  <td>
                    <Link href={`/batches/${b.id}`}>{b.originalName}</Link>
                  </td>
                  <td>
                    <span className={`badge ${b.status}`}>{STATUS_LABEL[b.status]}</span>{" "}
                    {b.demo && <span className="badge demo">DEMO DATA</span>}
                  </td>
                  <td className="num">{b.retailerCount}</td>
                  <td className="num">{b.rowCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
