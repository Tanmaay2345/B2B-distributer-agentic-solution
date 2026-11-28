"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, postForm, postJson } from "@/components/api";
import { UPLOAD_HREF, integrateHref } from "@/components/opening";
import { prepareDemoPass, withDemoPass } from "@/components/demo-pass";
import { serviceSpeaker } from "@/components/narrator";
import { UploadButton, UploadPanel, type DocumentStatus, type UploadDeps } from "@/components/upload";
import { hideAgentCursor, navItem, playAgentCursor } from "@/components/agent-cursor-layer";
import { finishVoiceTiming, markVoice } from "@/components/voice-timing";
import { defaultVoiceUploadDeps, takeVoiceUpload, useVoiceUpload, type VoiceUploadDeps } from "@/components/voice-upload";

/** Upload Doc [Figma 442:2 shell]. The tracked document id stays in ?doc= so a reload keeps showing its status. */
export function UploadPage({ doc, voice = null, voiceDeps }: { doc: string | null; voice?: string | null; voiceDeps?: VoiceUploadDeps }) {
  const router = useRouter();
  const deps = useMemo<UploadDeps>(
    () => ({
      upload: (file, onProgress) => {
        const form = new FormData();
        form.append("file", file);
        return withDemoPass(() => postForm("/api/batches", form, onProgress));
      },
      status: (id) => api<DocumentStatus>(`/api/batches/${encodeURIComponent(id)}`),
      read: (id, opts = {}) => withDemoPass(() => postJson(`/api/batches/${encodeURIComponent(id)}/extract`, opts.allowPaid ? { allowPaid: true } : {})),
      manual: (id) => postJson(`/api/batches/${encodeURIComponent(id)}/manual`, {}),
      prepare: () => void prepareDemoPass(),
    }),
    [],
  );
  const host = useVoiceUploadHost(voice, voiceDeps);
  return (
    <>
      {host.banner}
      <UploadPanel
        deps={deps}
        initialBatchId={doc}
        voice={host.card}
        onUploaded={(id) => router.replace(id ? `/?doc=${encodeURIComponent(id)}` : UPLOAD_HREF, { scroll: false })}
        onReadingStarted={(id, jobId) => router.push(integrateHref(id, jobId))}
        onExisting={(id, reason) => router.push(integrateHref(id, null, reason))}
        onReadDone={(id) => router.push(integrateHref(id))}
      />
    </>
  );
}

/**
 * D-158: the Upload section continuing a voice upload request an assistant handed over (`?voice=<id>`): the same
 * signed request (retailer, date, folder, expiry) runs the existing discovery here, in the assistant's voice, and the
 * confirmed file goes on to its Retailer page. Without the request (another tab, expired, reloaded after use): said
 * plainly, nothing is searched or uploaded, and the ordinary upload below stays available.
 */
function useVoiceUploadHost(id: string | null, deps?: VoiceUploadDeps): { card: { button: React.ReactNode; panel: React.ReactNode } | null; banner: React.ReactNode } {
  const router = useRouter();
  const [speaker] = useState(() => serviceSpeaker());
  const [arriving, setArriving] = useState(false);
  // D-159, Figma frame 12: the server has answered (the document is received): the card says so, the pointer goes from
  // the button to Retailers and presses it, then the page moves on with the document and its job. Only after success.
  const arrive = useRef<(href: string) => void>(() => undefined);
  const upload = useVoiceUpload(
    deps ?? {
      ...defaultVoiceUploadDeps(
        (href) => router.push(href),
        (text, lang) => {
          if (speaker.available) void speaker.speak(text, lang).catch(() => undefined);
        },
      ),
      arrive: (href) => arrive.current(href),
    },
    { embedded: true },
  );
  arrive.current = (href: string) => {
    setArriving(true);
    const button = document.querySelector("[data-upload-choose]");
    void playAgentCursor({ from: button, to: navItem("Retailers"), fadeIn: true, delayMs: 750, moveMs: 800, pressMs: 300 }).then(() => router.push(href));
  };
  const [missing, setMissing] = useState(false);
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!id || started.current === id) return;
    started.current = id;
    const outcome = takeVoiceUpload(id);
    if (!outcome) {
      hideAgentCursor();
      return setMissing(true);
    }
    upload.begin(outcome);
    // D-161: the voice command's timing ends here (the Upload Doc page has the request).
    markVoice("upload_page_opened");
    finishVoiceTiming("upload_page");
    document.documentElement.removeAttribute("data-voice-handoff");
    // D-159, Figma frames 2 → 14: the pointer goes from Upload Doc to Choose File and stays there for the person's own
    // click (the browser opens the picker only on a real click), then fades.
    requestAnimationFrame(() => void playAgentCursor({ from: navItem("Upload Doc"), to: document.querySelector("[data-upload-choose]"), delayMs: 200, moveMs: 950, pressMs: 0, fadeOut: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request id: `begin` is stable
  }, [id]);
  useEffect(() => () => hideAgentCursor(), []);

  const st = upload.state;
  // The card is the request's while it runs (and while a received upload hands over); after a cancel, an expiry or a
  // failure it is the ordinary upload card again.
  const active = id !== null && !missing && !(st.phase === "ended" && st.outcome !== "uploaded");
  const button =
    st.phase === "uploading" ? (
      <UploadButton side={st.side} />
    ) : st.phase === "ended" && st.outcome === "uploaded" ? (
      <UploadButton side={{ phase: "received" }} />
    ) : (
      <UploadButton onChoose={upload.choose} disabled={st.phase === "found_only"} />
    );
  const banner = (
    <>
      {missing && (
        <p className="banner warning" role="status">
          This voice upload request is no longer available here (it expired, or was already used). Say the command again in the Voice Assistant, or upload the file below.
        </p>
      )}
      {st.phase === "ended" && st.outcome !== "uploaded" && (
        <p className="banner info" role="status">
          {st.message}
        </p>
      )}
      {st.phase === "ended" && st.outcome === "uploaded" && (
        <p className="banner ok" role="status" data-voice-upload-arriving={arriving || undefined}>
          {st.message}
        </p>
      )}
    </>
  );
  return {
    card: active ? { button, panel: <section className="voice-upload-host" aria-label="Voice upload" data-voice-upload-host>{upload.element}</section> } : null,
    banner,
  };
}
