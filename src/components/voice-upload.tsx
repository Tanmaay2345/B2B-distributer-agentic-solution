"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { postForm, postJson, type ApiError } from "@/components/api";
import { withDemoPass } from "@/components/demo-pass";
import { UPLOAD_HREF, integrateHref } from "@/components/opening";
import { ACCEPT, checkFile } from "@/domain/upload";
import { matchCandidates, pdfsWorthReading, type Candidate, type EvidenceLabel, type FileFacts, type PdfFacts } from "@/domain/file-match";
import type { UploadDocumentType } from "@/domain/upload-intent";
import type { UploadSide } from "@/domain/document-stages";
import { evidenceLines, evidenceSummary, voiceUploadText, type VoiceUploadEvent, type VoiceUploadLang } from "@/domain/voice-upload-messages";
import type { UploadActionEvent, WorkspaceOutcome } from "@/server/service";
import { accountKey, browserFolderEnv, capability, renewAccess, revokeFolder, shareFolder, sharedFolders, type FolderEnv, type FolderState, type StartIn } from "./folder-access";
import { indexFolders, readPdfFacts, type IndexResult } from "./local-index";

/**
 * D-152 + D-153: the page's side of a voice upload. The server has issued an upload action (`upload_requested`) with
 * what to look for; this finds it in the person's shared folders (browser only), asks them to confirm or choose, and
 * sends the confirmed file through the SAME upload route as Upload Doc, with the action's token.
 *
 *   action → folders shared? (no: ask; the person's click shares Downloads / Documents / another folder)
 *          → index the shared folders (limits) → read the likely PDFs locally (pdf.js: metadata + text, no OCR)
 *          → deterministic match → one: "upload this file?" · several: "which one?" · none: the file picker (D-152)
 *          → the person's confirmation → POST /api/batches (+ voiceAction, + evidence labels) → job → Retailer page.
 *   Browsers without folder access (Firefox, Safari): straight to the file picker; folder search is never claimed.
 *
 * Nothing is uploaded without the person's explicit click on a named file. A payment invoice can be found, not uploaded.
 * Every line said or shown comes from something that happened here or a server answer (voice-upload-messages.ts).
 */
type Outcome = Extract<WorkspaceOutcome, { status: "upload_requested" }>;

/**
 * D-156: one step of the voice upload, shown INSIDE the assistant that heard the command (Documents assistant, Voice
 * Assistant, a Retailer page's assistant), not as a separate dialog: the conversation stays one continuous flow. Same
 * words and buttons as before (D-152/D-153); the Figma interaction will style it.
 */
function Step({ title, question, confirmLabel, cancelLabel = "Cancel", busy = false, confirmDisabled = false, onConfirm, onCancel, children }: { title: string; question: string; confirmLabel?: string; cancelLabel?: string; busy?: boolean; confirmDisabled?: boolean; footnote?: null; onConfirm?: () => void; onCancel: () => void; children?: ReactNode }) {
  return (
    <section className="panel voice-upload-step" aria-label={title} data-testid="voice-upload-step" style={{ marginTop: 12 }}>
      <h3 className="small" style={{ margin: "0 0 4px" }}>{title}</h3>
      <p className="dialog-question" role="status" aria-live="polite">{question}</p>
      {children}
      <div className="dialog-actions" style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
        {onConfirm && (
          <button type="button" className="btn primary" onClick={onConfirm} disabled={busy || confirmDisabled}>
            {busy ? "Working…" : confirmLabel}
          </button>
        )}
      </div>
    </section>
  );
}

/** Which of the two starting folders a shared folder is (its starting point, else its name), or "other". */
function folderKind(f: { startIn: StartIn | "other"; name: string }): "downloads" | "documents" | "other" {
  if (f.startIn !== "other") return f.startIn;
  return /^downloads?$/i.test(f.name) ? "downloads" : /^(?:my )?documents?$/i.test(f.name) ? "documents" : "other";
}
type Action = Outcome["action"];

export interface VoiceUploadDeps {
  /** The ordinary upload route, with the action's token and (for a found file) why it was offered. */
  upload: (file: File, token: string, evidence?: EvidenceLabel[], selected?: SelectedFile, onProgress?: (fraction: number) => void) => Promise<{ batchId: string; status: string; jobId?: string; readRefused?: { code?: string; message: string } }>;
  /** Tells the server what happened to the action (best effort; counts only for a search). */
  acknowledge: (token: string, event: UploadActionEvent, summary?: SearchSummary) => Promise<unknown>;
  navigate: (href: string) => void;
  /**
   * D-159: the way on after a successful upload (the Figma "received" hand-off to the Retailer page). The upload has
   * already succeeded when it is called; without it, `navigate`.
   */
  arrive?: (href: string) => void;
  /** Says a line in the conversation's language (the page's speaker); optional. */
  say?: (text: string, lang: VoiceUploadLang) => void;
  now?: () => number;
  /** Shared folders (the browser's File System Access API, IndexedDB); replaced in tests. */
  folders?: FolderEnv;
  /** Lists the shared folders' files; replaced in tests. */
  index?: (folders: FolderState["folder"][]) => Promise<IndexResult>;
  /** Reads a PDF's metadata and text locally; replaced in tests. */
  readPdf?: (file: File) => Promise<PdfFacts | null>;
  /** Whether this is a secure context (folder access needs one). */
  secure?: boolean;
}
/** D-153: what the server's audit keeps about the chosen file (never a path, never other files). */
export interface SelectedFile {
  how: "found" | "picked";
  /** The kind of shared folder it came from, not its path. */
  folderKind: "downloads" | "documents" | "other" | null;
  size: number;
  type: string;
  lastModified: number;
}
export interface SearchSummary {
  folders: number;
  filesVisited: number;
  candidates: number;
  decision: "one" | "several" | "none";
  truncated: boolean;
}

/**
 * D-158: the hand-off from the assistant that heard the command to the Upload section. The server's signed request
 * (type, retailer, date, folder, expiry, token) is kept in THIS tab only (sessionStorage) and the page moves to
 * `/?upload=1&voice=<id>`: the sidebar shows Upload Doc, and the Upload section continues the same request. Null when
 * the tab cannot keep it (storage blocked): the assistant then runs the discovery in its own panel instead.
 */
const HANDOFF_KEY = (id: string) => `voice-upload:${id}`;
export function handOffVoiceUpload(outcome: Extract<WorkspaceOutcome, { status: "upload_requested" }>): string | null {
  try {
    window.sessionStorage.setItem(HANDOFF_KEY(outcome.action.id), JSON.stringify(outcome));
    return `${UPLOAD_HREF}&voice=${encodeURIComponent(outcome.action.id)}`;
  } catch {
    return null;
  }
}
/** The request an assistant handed over, if this tab still has it and it has not expired. Read once. */
export function takeVoiceUpload(id: string, now = Date.now()): Extract<WorkspaceOutcome, { status: "upload_requested" }> | null {
  try {
    const raw = window.sessionStorage.getItem(HANDOFF_KEY(id));
    window.sessionStorage.removeItem(HANDOFF_KEY(id));
    if (!raw) return null;
    const o = JSON.parse(raw) as Extract<WorkspaceOutcome, { status: "upload_requested" }>;
    if (o?.status !== "upload_requested" || o.action?.id !== id || typeof o.action.token !== "string") return null;
    return Date.parse(o.action.expiresAt) > now ? o : null;
  } catch {
    return null;
  }
}

export const defaultVoiceUploadDeps = (navigate: (href: string) => void, say?: VoiceUploadDeps["say"]): VoiceUploadDeps => ({
  upload: (file, token, evidence, selected, onProgress) => {
    const form = new FormData();
    form.append("file", file);
    form.append("voiceAction", token);
    if (evidence?.length) form.append("discovery", evidence.join(","));
    if (selected) form.append("selected", JSON.stringify(selected));
    return withDemoPass(() => postForm("/api/batches", form, onProgress));
  },
  acknowledge: (token, event, summary) => postJson("/api/voice/upload-actions", { token, event, ...(summary ? { summary } : {}) }),
  navigate,
  say,
});

export type VoiceUploadState =
  | { phase: "idle" }
  /** D-153: folders need sharing (or their access lapsed): the person's click is needed. */
  | { phase: "access"; action: Action; lang: VoiceUploadLang; prompt: string; renew: boolean }
  | { phase: "searching"; action: Action; lang: VoiceUploadLang }
  | { phase: "confirm"; action: Action; lang: VoiceUploadLang; prompt: string; candidates: Candidate[]; several: boolean }
  /** Found, but the type is not processed here (payment invoices): shown, nothing uploaded. */
  | { phase: "found_only"; action: Action; lang: VoiceUploadLang; prompt: string; candidates: Candidate[] }
  | { phase: "asking"; action: Action; lang: VoiceUploadLang; prompt: string }
  | { phase: "picking"; action: Action; lang: VoiceUploadLang }
  /** D-159: `side` is this browser's real upload state (preparing the file, then the bytes sent). */
  | { phase: "uploading"; action: Action; lang: VoiceUploadLang; side: UploadSide }
  | { phase: "ended"; outcome: "uploaded" | "duplicate" | "cancelled" | "timed_out" | "invalid_file" | "failed" | "read_not_started" | "found_only"; message: string };

export function useVoiceUpload(deps: VoiceUploadDeps, opts: { embedded?: boolean } = {}): {
  state: VoiceUploadState;
  begin: (outcome: Outcome) => void;
  /**
   * D-159: the Upload card's own "Choose File" (the person's click): the ordinary picker, in this same click. Anything
   * found is set aside first ("choose the file myself"). Nothing when no request is running or a file is being sent.
   */
  choose: () => void;
  element: ReactNode;
  /** D-153: the shared folders of the current action's account, and "Stop sharing". */
  shared: FolderState[];
  stopSharing: (id: string) => Promise<void>;
} {
  const [state, setState] = useState<VoiceUploadState>({ phase: "idle" });
  const [shared, setShared] = useState<FolderState[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<{ action: Action; lang: VoiceUploadLang; hints: string[]; files?: IndexResult } | null>(null);
  const account = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sending = useRef(false);
  const [picked, setPicked] = useState<string | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const env = useCallback(() => depsRef.current.folders ?? browserFolderEnv(), []);

  /** Shows a line and, unless `speak` is false, says it (each spoken line is a paid speech request: only the ones that matter). */
  const tell = useCallback((e: VoiceUploadEvent, lang: VoiceUploadLang, speak = true) => {
    const text = voiceUploadText(e, lang);
    if (speak) depsRef.current.say?.(text, lang);
    return text;
  }, []);
  const ack = (token: string, event: UploadActionEvent, summary?: SearchSummary) => void (summary ? depsRef.current.acknowledge(token, event, summary) : depsRef.current.acknowledge(token, event)).catch(() => undefined);

  const end = useCallback((outcome: Extract<VoiceUploadState, { phase: "ended" }>["outcome"], message: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    current.current = null;
    if (input.current) input.current.value = "";
    setPicked(null);
    setState({ phase: "ended", outcome, message });
  }, []);

  const stop = useCallback(
    (why: "cancelled" | "timed_out") => {
      const c = current.current;
      if (!c) return;
      ack(c.action.token, why);
      end(why, tell({ kind: why }, c.lang));
    },
    [end, tell],
  );

  /** The ordinary picker (D-152): the fallback when folders cannot be searched or nothing was found. */
  const offerPicker = useCallback(
    (prompt: string) => {
      const c = current.current;
      if (!c) return;
      if (!c.action.uploadable) return end("found_only", prompt); // nothing to upload for this type
      setState({ phase: "asking", action: c.action, lang: c.lang, prompt });
    },
    [end],
  );

  /** Indexes the shared folders, reads the likely PDFs locally, matches, and asks. */
  const search = useCallback(
    async (folders: FolderState[]) => {
      const c = current.current;
      if (!c) return;
      // A folder named in the command ("Download folder mein …"): only that one is searched.
      const named = c.action.criteria.folder ?? null;
      const usable = folders.filter((f) => f.access === "granted" && (!named || folderKind(f.folder) === named)).map((f) => f.folder);
      if (!usable.length) {
        // Audit fix (2026-11-27): another folder was shared than the one named: ask for that one again, do not say "denied".
        if (named && folders.some((f) => f.access === "granted")) {
          ack(c.action.token, "folder_access_requested");
          return setState({ phase: "access", action: c.action, lang: c.lang, prompt: tell({ kind: "need_access" }, c.lang), renew: false });
        }
        ack(c.action.token, "folder_access_denied");
        return offerPicker(tell({ kind: "access_denied" }, c.lang));
      }
      setState({ phase: "searching", action: c.action, lang: c.lang });
      const d = depsRef.current;
      let result: IndexResult;
      try {
        result = await (d.index ?? ((f) => indexFolders(f)))(usable);
      } catch {
        // Audit fix: access withdrawn or the folder gone while it was read: said, and the picker offered (never stuck).
        if (current.current !== c) return;
        ack(c.action.token, "folder_access_denied");
        return offerPicker(tell({ kind: "access_denied" }, c.lang));
      }
      if (current.current !== c) return; // cancelled or replaced while searching
      c.files = result;
      const criteria = { documentType: c.action.documentType as UploadDocumentType, date: c.action.criteria.date, timeZone: c.action.criteria.date?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, retailerNames: c.hints, retailer: c.action.criteria.retailer ?? null };
      // PDFs that could be the one: their metadata and text are read here, in the browser (no upload, no OCR).
      const facts: FileFacts[] = [...result.files];
      const read = d.readPdf ?? readPdfFacts;
      for (const f of pdfsWorthReading(facts, criteria)) {
        const h = result.handles.get(f.id);
        if (!h) continue;
        const pdf = await h.getFile().then(read, () => null);
        facts[facts.indexOf(f)] = { ...f, pdf };
      }
      if (current.current !== c) return;
      const match = matchCandidates(facts, criteria);
      ack(c.action.token, "search_completed", { folders: result.folders, filesVisited: result.visited, candidates: match.candidates.length, decision: match.decision, truncated: result.truncated });
      const type = c.action.documentType as UploadDocumentType;
      if (match.decision === "none") {
        // Only payment receipts, UPI or bank confirmations or supplier invoices came close: said as such.
        if (match.unsupported.length) return offerPicker(tell({ kind: "found_unsupported", kinds: match.unsupported.map((u) => u.kind) }, c.lang));
        return offerPicker(tell({ kind: "found_none", documentType: type, date: c.action.criteria.date, files: result.visited, folders: result.folders, truncated: result.truncated }, c.lang));
      }
      if (!c.action.uploadable) {
        const prompt = tell({ kind: "found_not_processed", documentType: type, count: match.candidates.length }, c.lang);
        return setState({ phase: "found_only", action: c.action, lang: c.lang, prompt, candidates: match.candidates });
      }
      // "options dikhao": the person asked to choose, so even a clear match is listed with its alternatives.
      const several = match.decision === "several" || (c.action.criteria.showOptions === true && match.options.length > 0);
      const offered = several ? match.options : match.candidates;
      const prompt = several
        ? tell({ kind: "found_several", documentType: type, count: offered.length }, c.lang)
        : tell({ kind: "found_one", documentType: type, file: match.candidates[0].file.name, evidence: evidenceSummary(match.candidates[0], c.lang), retailer: match.candidates[0].evidence.retailer, date: c.action.criteria.date }, c.lang);
      setPicked(several ? null : match.candidates[0].file.id);
      setState({ phase: "confirm", action: c.action, lang: c.lang, prompt, candidates: offered, several });
    },
    [offerPicker, tell],
  );

  const begin = useCallback(
    (outcome: Outcome) => {
      const { action, reply } = outcome;
      // A repeat of the same command (same action id) while it is open changes nothing.
      if (current.current?.action.id === action.id) return;
      if (timer.current) clearTimeout(timer.current);
      current.current = { action, lang: reply.lang, hints: outcome.retailerHints ?? [] };
      account.current = accountKey(action.orgId, action.userId);
      setPicked(null);
      const left = Date.parse(action.expiresAt) - (depsRef.current.now?.() ?? Date.now());
      timer.current = setTimeout(() => stop("timed_out"), Math.max(0, left));
      const e = env();
      // Not searched (a retailer order slip): the ordinary picker, with the server's line.
      if (action.criteria.discover === false) {
        depsRef.current.say?.(reply.text, reply.lang);
        return setState({ phase: "asking", action, lang: reply.lang, prompt: reply.text });
      }
      if (!capability(e, depsRef.current.secure).folders) {
        // Firefox, Safari: no folder access. The ordinary picker, said plainly (never "searching").
        const prompt = tell({ kind: "no_folder_support" }, reply.lang);
        if (!action.uploadable) return end("found_only", prompt);
        return setState({ phase: "asking", action, lang: reply.lang, prompt });
      }
      depsRef.current.say?.(reply.text, reply.lang);
      // Audit fix: the browser's folder memory (IndexedDB) may be unavailable: then the ordinary picker, never a stall.
      void sharedFolders(e, account.current).catch(() => null).then((states) => {
        if (current.current?.action.id !== action.id) return;
        if (!states) {
          const prompt = tell({ kind: "no_folder_support" }, reply.lang);
          return setState({ phase: "asking", action, lang: reply.lang, prompt });
        }
        setShared(states);
        const named = action.criteria.folder ?? null;
        const relevant = named ? states.filter((s) => folderKind(s.folder) === named) : states;
        if (relevant.length && relevant.every((s) => s.access === "granted")) return void search(states);
        ack(action.token, "folder_access_requested");
        setState({ phase: "access", action, lang: reply.lang, prompt: tell({ kind: "need_access" }, reply.lang), renew: relevant.some((s) => s.access === "prompt") });
      });
    },
    [env, end, search, stop, tell],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  /** The person's click: share a folder (opens the browser's folder picker in this event). */
  const share = async (startIn: StartIn | "other") => {
    const c = current.current;
    if (!c || !account.current) return;
    const res = await shareFolder(env(), account.current, startIn).catch(() => ({ ok: false as const, reason: "refused" as const }));
    if (!res.ok && res.reason !== "already_shared") {
      if (res.reason === "cancelled") return; // the dialog stays: another folder, the picker, or Cancel
      ack(c.action.token, "folder_access_denied");
      return offerPicker(tell({ kind: "access_denied" }, c.lang));
    }
    ack(c.action.token, "folder_access_granted");
    const states = await sharedFolders(env(), account.current).catch(() => null);
    if (!states) return offerPicker(tell({ kind: "access_denied" }, c.lang));
    setShared(states);
    await search(states);
  };

  /** The person's click: renew access to folders shared before (the browser asks again). */
  const renew = async () => {
    const c = current.current;
    if (!c || !account.current) return;
    // Asked right away from the click (the browser needs it), for the folders already loaded.
    const states = await renewAccess(shared).catch(() => shared.map((s) => ({ ...s, access: "denied" as const })));
    setShared(states);
    if (states.some((s) => s.access === "granted")) ack(c.action.token, "folder_access_granted");
    await search(states);
  };

  /** "Stop sharing": this folder is forgotten for this account and never searched again unless shared again. */
  const stopSharing = async (id: string) => {
    if (!account.current) return;
    await revokeFolder(env(), account.current, id);
    setShared(await sharedFolders(env(), account.current));
  };

  /** The person's click on "Choose file" (the ordinary picker): opens it in this same event (user activation). */
  const choosePicker = () => {
    const c = current.current;
    if (!c || !input.current) return;
    input.current.click();
    ack(c.action.token, "picker_opened");
    tell({ kind: "picker_opened", documentType: c.action.documentType as UploadDocumentType }, c.lang, false); // shown, not said
    setState({ phase: "picking", action: c.action, lang: c.lang });
  };

  /** Sends one file (found and confirmed, or picked) through the upload route. */
  const send = async (file: File | undefined, evidence?: EvidenceLabel[], folder?: SelectedFile["folderKind"]) => {
    const c = current.current;
    if (!c || sending.current) return; // one file per action: a second choice while one is being sent is ignored
    if (!file) return stop("cancelled");
    setState({ phase: "uploading", action: c.action, lang: c.lang, side: { phase: "preparing" } });
    const check = checkFile(file);
    if (!check.ok) return end("invalid_file", tell({ kind: "invalid_file", message: check.message }, c.lang));
    // Chosen in time: the expiry no longer applies here (the server checks the token's own expiry on arrival).
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    sending.current = true;
    ack(c.action.token, evidence ? "candidate_confirmed" : "file_selected");
    setState({ phase: "uploading", action: c.action, lang: c.lang, side: { phase: "uploading", fraction: null } });
    const sent = (fraction: number) => setState((st) => (st.phase === "uploading" && st.action.id === c.action.id ? { ...st, side: { phase: "uploading", fraction } } : st));
    try {
      const selected: SelectedFile = { how: evidence ? "found" : "picked", folderKind: folder ?? null, size: file.size, type: file.type, lastModified: file.lastModified };
      const data = await depsRef.current.upload(file, c.action.token, evidence, selected, sent);
      if (data.readRefused) {
        end("read_not_started", tell({ kind: "read_not_started", message: data.readRefused.message }, c.lang));
        depsRef.current.navigate(integrateHref(data.batchId));
        return;
      }
      end("uploaded", tell({ kind: "uploaded", documentType: c.action.documentType as UploadDocumentType, reading: data.status === "extracting" }, c.lang));
      (depsRef.current.arrive ?? depsRef.current.navigate)(integrateHref(data.batchId, data.jobId ?? null));
    } catch (e) {
      const err = e as ApiError;
      const existing = err.code === "DUPLICATE_DOCUMENT" ? (err.details?.batchId as string | undefined) : undefined;
      if (existing) {
        // Shown here, not said: the existing document's page says its own notice once (D-149), so it is never said twice.
        end("duplicate", voiceUploadText({ kind: "duplicate" }, c.lang));
        depsRef.current.navigate(integrateHref(existing, null, "duplicate"));
        return;
      }
      end("failed", tell({ kind: "upload_failed", message: err.message ?? "The upload did not complete." }, c.lang));
    } finally {
      sending.current = false;
    }
  };

  /** The person's click on "Upload this file": the chosen candidate, read from its folder now. */
  const confirmCandidate = async () => {
    const c = current.current;
    if (!c || state.phase !== "confirm" || !picked) return;
    const cand = state.candidates.find((x) => x.file.id === picked);
    const handle = cand && c.files?.handles.get(cand.file.id);
    if (!cand || !handle) return;
    setState({ phase: "uploading", action: c.action, lang: c.lang, side: { phase: "preparing" } });
    const file = await handle.getFile().catch(() => null);
    if (!file) return end("failed", tell({ kind: "upload_failed", message: "The file could not be read from its folder (moved or locked)." }, c.lang));
    // Shown while the upload starts; the spoken line is the upload's own result (one paid line instead of two).
    tell({ kind: "confirmed" }, c.lang, false);
    const from = shared.find((sf) => cand.file.id.startsWith(`${sf.folder.id}/`))?.folder;
    await send(file, cand.labels, from ? folderKind(from) : null);
  };

  /** D-156: the person chose one of several: the explicit question for that one file, before any upload. */
  const chooseCandidate = () => {
    const c = current.current;
    if (!c || state.phase !== "confirm" || !picked) return;
    const cand = state.candidates.find((x) => x.file.id === picked);
    if (!cand) return;
    const prompt = tell({ kind: "confirm_choice", file: cand.file.name, retailer: cand.evidence.retailer, date: c.action.criteria.date }, c.lang, false);
    setState({ phase: "confirm", action: c.action, lang: c.lang, prompt, candidates: [cand], several: false });
  };

  /** "Not this one" / "choose it myself": nothing found is uploaded; the ordinary picker is offered. */
  const rejectCandidates = () => {
    const c = current.current;
    if (!c) return;
    if (state.phase === "confirm") ack(c.action.token, "candidate_rejected");
    ack(c.action.token, "fallback_picker");
    offerPicker(voiceUploadText({ kind: "select_prompt", documentType: c.action.documentType as UploadDocumentType }, c.lang));
  };

  const candidateList = (cands: Candidate[], lang: VoiceUploadLang, selectable: boolean) => (
    <ul className="small" style={{ listStyle: "none", padding: 0 }} data-voice-upload-candidates>
      {cands.map((cand) => (
        <li key={cand.file.id} style={{ padding: "6px 0" }}>
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            {selectable && <input type="radio" name="voice-upload-candidate" checked={picked === cand.file.id} onChange={() => setPicked(cand.file.id)} />}
            <span>
              <strong>{cand.file.name}</strong>{" "}
              <span className="muted">
                ({cand.file.folder}
                {cand.file.path.includes("/") ? `/${cand.file.path.split("/").slice(0, -1).join("/")}` : ""})
              </span>
              <ul style={{ margin: "2px 0 0 16px" }}>
                {evidenceLines(cand, lang, current.current?.action.criteria.date ?? null).map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
  const folderList = shared.length > 0 && (
    <div className="small muted" data-shared-folders>
      Shared folders:{" "}
      {shared.map((s) => (
        <span key={s.folder.id} style={{ marginRight: 8 }}>
          {s.folder.name}
          {s.access !== "granted" ? " (access paused)" : ""}{" "}
          <button type="button" className="btn" onClick={() => void stopSharing(s.folder.id)}>
            Stop sharing
          </button>
        </span>
      ))}
    </div>
  );

  let dialog: ReactNode = null;
  if (state.phase === "access") {
    dialog = (
      <Step
        busy={false}
        title="Find the document"
        question={state.prompt}
        confirmLabel={state.renew ? "Allow access again" : state.action.criteria.folder === "documents" ? "Share Documents" : "Share Downloads"}
        cancelLabel="Cancel"
        footnote={null}
        onConfirm={() => void (state.renew ? renew() : share(state.action.criteria.folder === "documents" ? "documents" : "downloads"))}
        onCancel={() => stop("cancelled")}
      >
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {state.renew && (
            <button type="button" className="btn" onClick={() => void share("downloads")}>
              Share Downloads
            </button>
          )}
          {state.action.criteria.folder !== "documents" && (
            <button type="button" className="btn" onClick={() => void share("documents")}>
              Share Documents
            </button>
          )}
          {state.action.criteria.folder === "documents" && (
            <button type="button" className="btn" onClick={() => void share("downloads")}>
              Share Downloads
            </button>
          )}
          <button type="button" className="btn" onClick={() => void share("other")}>
            Another folder
          </button>
          <button type="button" className="btn" onClick={rejectCandidates}>
            Choose the file myself
          </button>
        </div>
        {folderList}
      </Step>
    );
  } else if (state.phase === "searching") {
    dialog = (
      <Step
        busy={false}
        title="Find the document"
        question={voiceUploadText({ kind: "search_started", documentType: state.action.documentType as UploadDocumentType, date: state.action.criteria.date, mode: state.action.criteria.mode }, state.lang)}
        confirmLabel="Searching…"
        confirmDisabled
        footnote={null}
        onConfirm={() => {}}
        onCancel={() => stop("cancelled")}
      />
    );
  } else if (state.phase === "confirm") {
    dialog = (
      <Step
        title={state.several ? "Choose the document" : "Confirm the document"}
        busy={false}
        question={state.prompt}
        confirmLabel={state.several ? "Choose this file" : "Upload this file"}
        confirmDisabled={!picked}
        cancelLabel="Cancel"
        footnote={null}
        onConfirm={() => (state.several ? chooseCandidate() : void confirmCandidate())}
        onCancel={() => stop("cancelled")}
      >
        {candidateList(state.candidates, state.lang, state.several)}
        <button type="button" className="btn" onClick={rejectCandidates}>
          {state.several ? "None of these — choose the file myself" : "Not this one — choose the file myself"}
        </button>
        {folderList}
      </Step>
    );
  } else if (state.phase === "found_only") {
    dialog = (
      <Step title="Found" busy={false} question={state.prompt} cancelLabel="Close" footnote={null} onCancel={() => end("found_only", state.prompt)}>
        {candidateList(state.candidates, state.lang, false)}
        {folderList}
      </Step>
    );
  } else if (opts.embedded && state.phase === "asking") {
    // D-159: on the Upload card the card's own Choose File opens the picker; only the question is shown here.
    dialog = <Step title="Upload a document" question={state.prompt} cancelLabel="Cancel" footnote={null} onCancel={() => stop("cancelled")} />;
  } else if (opts.embedded && (state.phase === "picking" || state.phase === "uploading")) {
    dialog = null; // the card's button shows the file being prepared and sent
  } else if (state.phase === "asking" || state.phase === "picking" || state.phase === "uploading") {
    dialog = (
      <Step
        title="Upload a document"
        question={state.phase === "asking" ? state.prompt : voiceUploadText({ kind: "picker_opened", documentType: state.action.documentType as UploadDocumentType }, state.lang)}
        confirmLabel="Choose file"
        cancelLabel="Cancel"
        busy={state.phase === "uploading"}
        footnote={null}
        onConfirm={choosePicker}
        onCancel={() => stop("cancelled")}
      />
    );
  }

  const element = (
    <>
      <input ref={input} type="file" accept={ACCEPT} className="visually-hidden" tabIndex={-1} aria-hidden="true" data-voice-upload-input onChange={(e) => void send(e.target.files?.[0])} />
      {dialog}
    </>
  );

  // The picker's Cancel: the input fires "cancel" (no change event) in current browsers.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const onCancel = () => stop("cancelled");
    el.addEventListener("cancel", onCancel);
    return () => el.removeEventListener("cancel", onCancel);
  }, [stop]);

  const choose = () => {
    if (!current.current || sending.current || state.phase === "uploading") return;
    if (state.phase === "confirm" || state.phase === "access" || state.phase === "searching") rejectCandidates();
    choosePicker();
  };

  return { state, begin, choose, element, shared, stopSharing };
}
