"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, postForm, postJson } from "@/components/api";
import { UPLOAD_HREF, integrateHref } from "@/components/opening";
import { prepareDemoPass, withDemoPass } from "@/components/demo-pass";
import { serviceSpeaker } from "@/components/narrator";
import { UploadPanel, type DocumentStatus, type UploadDeps } from "@/components/upload";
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
  return (
    <>
      {voice && <VoiceUploadHost id={voice} deps={voiceDeps} />}
      <UploadPanel
        deps={deps}
        initialBatchId={doc}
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
function VoiceUploadHost({ id, deps }: { id: string; deps?: VoiceUploadDeps }) {
  const router = useRouter();
  const [speaker] = useState(() => serviceSpeaker());
  const upload = useVoiceUpload(
    deps ??
      defaultVoiceUploadDeps(
        (href) => router.push(href),
        (text, lang) => {
          if (speaker.available) void speaker.speak(text, lang).catch(() => undefined);
        },
      ),
  );
  const [missing, setMissing] = useState(false);
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (started.current === id) return;
    started.current = id;
    const outcome = takeVoiceUpload(id);
    if (!outcome) return setMissing(true);
    upload.begin(outcome);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request id: `begin` is stable
  }, [id]);
  return (
    <section className="voice-upload-host" aria-label="Voice upload" data-voice-upload-host>
      {missing && (
        <p className="banner warning" role="status">
          This voice upload request is no longer available here (it expired, or was already used). Say the command again in the Voice Assistant, or upload the file below.
        </p>
      )}
      {upload.element}
      {upload.state.phase === "ended" && (
        <p className="banner info" role="status">
          {upload.state.message}
        </p>
      )}
    </section>
  );
}
