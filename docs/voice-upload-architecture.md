# Voice-command document upload — architecture (D-152)

Status: implemented locally, tests passing, **not committed or deployed**. No database change. The Figma interaction is
still to come: until then the file request uses the app's existing `ConfirmDialog`. No new UI or animation was added.

Definition of success: saying *"Mere computer se retailer invoice upload karo"* gives a validated upload action. The
person's click opens the native file picker, and the chosen file goes through the ordinary upload route, which creates
a real orchestration job. The page then moves to the existing Retailer processing page, whose animation and narration
follow that job's recorded steps.

---

## 1. Current architecture audit

| # | Question | What the code does today | File(s) |
|---|---|---|---|
| 1 | How Gnani receives speech | The browser records WAV (`startMicRecording`). `POST /api/voice/transcriptions` (multipart audio) sends it to Gnani STT behind the voice reservation (D-086). | `components/voice-assistant.tsx`, `app/api/voice/transcriptions/route.ts`, `server/voice/gnani.ts` |
| 2 | STT → text | `GnaniSpeechToText.transcribe`: prisma-v3.0, falling back to v2.5 en-IN on 5xx (D-150). The transcript is stored as a `transcriptions` row (unique per org + request id). | `server/voice/gnani.ts`, `service.transcribe` |
| 3 | Hinglish interpretation | `COMMAND_INTERPRETER` = `rules` (default; Production has no override) → `RuleBasedInterpreter` (deterministic, offline). `gemini` is optional. | `server/voice/offline.ts`, `understand.ts`, `gemini-interpreter.ts`, `container.ts` |
| 4 | Intent identification | The `Interpretation` union: action / ask / query / undo / approve / task / navigate / read_document / unsupported. Outside a document: `service.interpretWorkspaceCommand` → `WorkspaceOutcome`. | `server/voice/ports.ts`, `server/service.ts` |
| 5 | Upload API | `POST /api/batches` (multipart `file`): authenticate → size → demo capacity → `service.upload` (sniffed type, sha256 duplicate per organisation, storage, audit) → `startReading` (job when `DOCUMENT_JOBS` is on for the org) → `after()` runs the job. | `app/api/batches/route.ts`, `service.upload`, `service.startReading` |
| 6 | File picker | `UploadPanel`: a hidden `<input type=file accept=ACCEPT>` opened by a button's click; `checkFile` validates type and size in the browser. | `components/upload.tsx`, `domain/upload.ts` |
| 7 | Storage | Supabase Storage (`supabase-storage.ts`) or local files. The `batches` row has a unique `(org_id, sha256)` index for active documents. | `server/adapters/*` |
| 8 | Job creation | `enqueueReading` creates `document_jobs` + `document_job_steps`; at most one active job per document (unique partial index). | `service.ts`, `migrations/20261113120000_document_jobs.sql` |
| 9 | Scheduler and workers | `JobRunner` claims due steps atomically with leases, heartbeats and fencing; parallel independent steps; `after()` runs the job and pg_cron's `document-jobs-tick` covers recovery. | `server/jobs/runner.ts`, `dispatcher.ts` |
| 10 | Retailer page navigation | `integrateHref(batchId, jobId?, existing?)` → `/retailers/documents/:id?integrate=1&job=…`; a duplicate adds `&existing=duplicate` (D-149). | `components/opening.ts`, `upload-page.tsx` |
| 11 | Animation ← backend events | `BatchView.progress` comes from the job's stored steps (`progressEvents`). The page polls while `extracting`; `AgentReading`, `AgentActivity` and narration use these events only (D-124, D-151). | `domain/progress-events.ts`, `components/document-workspace.tsx` |

Workspace voice entry point: `AgentPanel` on the Documents dashboard (Speak → transcription → `/api/commands` → outcome).

## 2. Proposed (implemented) architecture

```
 Person speaks ──► AgentPanel (browser) ── WAV ──► POST /api/voice/transcriptions ──► Gnani STT ──► transcriptions row
                                                                                           │
                          ◄──────────── { transcription.id } ──────────────────────────────┘
 AgentPanel ── POST /api/commands { transcriptionId, context.conversationId } ──►
     service.interpretWorkspaceCommand
        └─ parseUploadIntent(text)  (deterministic rules, BEFORE any interpreter)
             ├─ not an upload command → existing interpreter (unchanged)
             ├─ unsupported source / type → "unsupported" (explained, no action)
             ├─ type missing / contradictory → "upload_clarification" (question + options)
             └─ uploadable type → issueUploadAction (HMAC-signed, org+user scoped, 3 min, id from request id)
                 → "upload_requested" { action + token, reply }
 AgentPanel ── useVoiceUpload.begin(outcome)
     → ConfirmDialog "Choose file" (placeholder until the Figma design)  ── says the reply
     → the person's CLICK → input.click() → native OS file picker          ── POST /api/voice/upload-actions picker_opened
     → file chosen → checkFile (type, size)                                ── … file_selected
     → POST /api/batches { file, voiceAction: token }
          checkUploadAction (owner, genuine, unexpired) → the ordinary upload → startReading → job → after() runs it
     ← { batchId, status, jobId, voiceAction }       or 409 DUPLICATE_DOCUMENT { batchId }
     → navigate integrateHref(batchId, jobId)        or integrateHref(existing, null, "duplicate")
 Retailer page (existing): polls the view → progress events from the job's steps → AgentReading, AgentActivity, narration
 Cancel (dialog or picker) / expiry → … cancelled | timed_out; nothing uploaded
```

## 3. Reused components (unchanged in behaviour)

- Gnani STT, the transcription route, voice reservations (D-086).
- `/api/commands` and `interpretWorkspaceCommand`. The rules interpreter still handles everything else.
- `detectLanguage` for the command's language.
- `POST /api/batches`: the file checks (sniffed type, 4 MB), demo capacity, sha256 duplicate detection, storage, audit, `startReading`, `after()`.
- The job system: `enqueueReading`, unique active job, `JobRunner`, scheduler, `JOB_SECTION_CHECKS`, parallel retailer and product steps, consolidation, `save_reading`.
- `integrateHref`, the Retailer page, D-149 duplicate handling, progress events, `AgentReading`, `AgentActivity` and narration (D-151).
- `checkFile` / `ACCEPT`, `ConfirmDialog`, `withDemoPass`, `serviceSpeaker`.
- The signing pattern of the demo pass: an HMAC key derived from the existing server secret with a purpose label.

## 4. New modules

| Module | Kind | Purpose |
|---|---|---|
| `src/domain/upload-intent.ts` | pure | `parseUploadIntent`: upload verb + document-type word or computer source → upload / clarify / unsupported source. Defines the four types and `UPLOADABLE_TYPES` (policy). |
| `src/domain/voice-upload-messages.ts` | pure | The line for each real event, in en / hi / Hinglish. |
| `src/server/voice-upload.ts` | server | `issueUploadAction` / `verifyUploadAction` / `uploadActionId`: the signed, scoped, expiring action. |
| `service.uploadCommand`, `checkUploadAction`, `acknowledgeUploadAction` | server | Decides the outcome, checks a token, takes the page's reports. |
| `src/app/api/voice/upload-actions/route.ts` | route | Takes the page's event reports. |
| `src/components/voice-upload.tsx` | client | `useVoiceUpload`: the dialog, user-activated picker, browser file check, upload with token, navigation, cancel and timeout. |
| `AgentPanel` changes | client | `conversationId`, handles `upload_requested` / `upload_clarification`, speaks only when the command was spoken. |

## 5. API and event contracts

### 5.1 Intent: `POST /api/commands`

Request (existing body; `context.conversationId` is new and optional, `^[A-Za-z0-9_-]{8,64}$`):

```json
{ "transcriptionId": "tr-…", "requestId": "…", "context": { "conversationId": "c0ffee…" } }
```

Response `data` (new statuses):

```json
{ "status": "upload_requested",
  "transcript": "Mere computer se retailer invoice upload karo",
  "reply": { "text": "Apna retailer invoice chuniye. …", "lang": "hinglish" },
  "action": { "id": "ua-<32 hex>", "intent": "upload_document", "documentType": "retailer_invoice",
              "source": "local_computer", "action": "request_file_selection", "language": "hinglish",
              "userId": "…", "orgId": "…", "conversationId": "c0ffee…", "requestId": "<transcription id>",
              "issuedAt": "…", "expiresAt": "… (+3 min)", "token": "<payload>.<hmac>" } }

{ "status": "upload_clarification", "options": ["retailer_invoice","payment_invoice","product_invoice"],
  "reply": { "text": "Aap kaunsa document upload karna chahte hain: …?", "lang": "hinglish" }, "transcript": "…" }

{ "status": "unsupported", "reason": "payment invoice abhi yahan nahi padha ja sakta. …", "transcript": "…" }
```

`requestId` of the action = the transcription id (else the command's request id). The same spoken command therefore
always gives the same action `id`.

### 5.2 Action acknowledgement: `POST /api/voice/upload-actions`

```json
{ "token": "<token>", "event": "picker_opened" | "file_selected" | "cancelled" | "timed_out" }
→ { "actionId": "ua-…", "event": "…", "state": "open" | "ended" }
```

Errors: 400 `ACTION_INVALID`, 403 `FORBIDDEN` (not the owner), 410 `ACTION_EXPIRED` (`cancelled` and `timed_out` are
accepted late). Nothing is stored; one log line with ids only.

### 5.3 File-selection completion and upload: `POST /api/batches`

Multipart `file` and, new and optional, `voiceAction=<token>`. Response (existing fields plus `voiceAction`):

```json
{ "batchId": "…", "status": "extracting", "jobId": "…", "voiceAction": { "id": "ua-…", "documentType": "retailer_invoice" } }
{ "batchId": "…", "status": "uploaded", "readRefused": { "code": "…", "message": "…" }, "voiceAction": { … } }
409 { "error": { "code": "DUPLICATE_DOCUMENT", "details": { "batchId": "<existing>" } } }
```

Token errors (checked before anything is stored): 400 `ACTION_INVALID`, 403 `FORBIDDEN`, 410 `ACTION_EXPIRED`. File
errors are unchanged: 415 `UNSUPPORTED_TYPE`, 413 `FILE_TOO_LARGE`, 400 `EMPTY_FILE`. The audit entry
`document_uploaded` gets `actor.via = "voice"` and `after.voiceAction` / `after.documentType`.

### 5.4 Job creation, progress, failure, navigation

- **Job:** created by `startReading` in the same request, exactly as for Upload Doc (`jobId` in the answer).
- **Progress:** no new channel. The Retailer page polls `GET /api/batches/:id` while `extracting`. Its `progress` (job
  steps), `workflow` and `progressLive` drive the animation, agent list and narration (D-124, D-151): reading started
  and done, `checks_started`, retailer and products checked, consolidated, saving, saved (draft ready for review),
  failed.
- **Navigation:** `integrateHref(batchId, jobId)` on success; `integrateHref(existing, null, "duplicate")` on a
  duplicate; `integrateHref(batchId)` when reading was refused after storing.
- **Failure and cancellation** (client, from real events): `cancelled`, `timed_out`, `invalid_file`, `failed` (upload
  error), `read_not_started`, `duplicate`. Each one is said or shown with `voiceUploadText`.

## 6. Database changes

None. The action is a signed token. Existing constraints do the real protection: `batches (org_id, sha256)` unique for
active documents, `document_jobs (batch_id)` unique for active jobs, and membership-based organisation scoping.

## 7. Security and browser limitations

- **Browser user activation.** A file picker may only open from a user gesture. A voice reply arrives asynchronously,
  after the gesture that started recording, so the page asks first and the person's own click calls `input.click()`
  in that event. Nothing tries to get around this.
- **Authorised, scoped, expiring, idempotent.** The token is HMAC-SHA256, keyed from `SUPABASE_SECRET_KEY` with the
  purpose `voice-upload:action`; with no key in Production it fails closed. It names the org and user, which must match
  the caller, and expires after 3 minutes. Its id is derived from org + user + request id.
- **No privilege added.** The token grants nothing the person could not already do on Upload Doc. Every upload check
  runs as before, so a voice upload cannot skip validation, duplicate or job rules, limits or tenant isolation.
- **Cancellation is client-side.** The action is stateless, so a cancelled action is dropped by the page. A token used
  again within its 3 minutes is just another upload by its owner, subject to every normal check.
- **Deterministic, not LLM.** The upload intent is decided by `parseUploadIntent` before any interpreter. An LLM
  interpreter's output can never create an upload action. Only the retailer's sales documents (`UPLOADABLE_TYPES`)
  get one.
- **No approvals.** The reading ends in a draft (`in_review`); approval stays a separate human step.

## 8. Error handling

| Situation | What happens | Said or shown |
|---|---|---|
| Type unclear or contradictory | `upload_clarification`; no action | "Aap kaunsa document … ?" |
| Payment or product invoice | `unsupported`; no action | Only retailer invoices and order slips are read; nothing uploaded |
| Other source (WhatsApp, email …) | `unsupported` | Only from this computer |
| Dialog or picker cancelled | `cancelled` acknowledged; input cleared | "Upload cancel kar diya …" |
| No file within 3 min | `timed_out` acknowledged | "Time par koi document select nahi hua …" |
| Wrong type or too large | `checkFile` refuses before sending (the server re-checks the bytes) | The existing `checkFile` message |
| Upload error (network, 5xx, limits) | `failed`; stays on the page | "Upload nahi ho paya: <server message>" |
| Token expired, invalid or not the owner | 410 / 400 / 403 before storing | The server message |
| Duplicate | 409 → existing document page (`existing=duplicate`) | "… wahi document khol raha hoon" + the page's D-149 notice |
| Stored, but reading refused | Document page; no job | "Document upload ho gaya, lekin padhna shuru nahi ho saka: …" |
| Job fails later | Shown by the Retailer page from the job's steps (D-151) | Existing narration and `AgentStopped` |

## 9. Test plan (all automated, mocked STT and reader; no paid calls)

| # | Requirement | Test |
|---|---|---|
| 1–3 | Hinglish, Hindi, English recognition | `domain/upload-intent.test.ts` (20 cases); `server/voice-upload.test.ts` "Hindi and English variants" |
| 4 | Ambiguous or incorrect type | parser clarify / conflict tests; server "unclear or contradictory … payment invoice is refused" |
| 5 | File picker action request | `components/voice-upload.test.tsx` "asks first …"; `agent-panel.test.tsx` D-152 |
| 6 | Valid file | voice-upload.test.tsx "a valid file …"; server "valid file: stored, a real job created and run …" |
| 7 | Cancel | voice-upload.test.tsx "cancel in the dialog, or in the picker"; timeout test |
| 8 | Invalid format | client "invalid file format"; server "invalid file format is refused …" |
| 9 | Upload failure | client "an upload failure is explained" |
| 10 | Duplicate | client "a duplicate opens the existing document"; server "a duplicate is the existing document" |
| 11 | Orchestration job | server: job id returned, 5 steps succeeded, retailer and product checks share a graph position, draft `in_review`, audit `via: voice` |
| 12 | Retailer page navigation | client: `integrateHref` with job, duplicate and refused cases |
| 13 | Tenant isolation | token for another user or org refused; identical file in two orgs = two documents; jobs not visible across orgs |
| 14 | Repeated commands | the same transcription gives the same action id; the same file twice gives one job; the same action said twice gives one dialog and one upload |

Not covered by automated tests: the real native picker (jsdom cannot open one), real Gnani audio, and real Gemini.
Those need one approved Production test.

## 10. Implementation sequence (done in this order)

1. Parser + policy (`upload-intent.ts`) + tests.
2. Signed action (`voice-upload.ts`) + service `uploadCommand` before the interpreter + new outcome statuses + error codes.
3. Upload route accepts `voiceAction` (checked before storing; audit `via: voice`); acknowledgement route.
4. Client `useVoiceUpload` (dialog, user-activated picker, upload, navigation, cancel, timeout) + replies module.
5. `AgentPanel` wiring (conversation id, spoken replies only for spoken commands) + tests.
6. Next, after the Figma step: replace the placeholder `ConfirmDialog` with the designed interaction, keeping
   `useVoiceUpload`'s contract. Then decide whether the Retailer-page voice and the Upload page get the same command.

### Open decisions for the product owner

- **Payment and product invoices** are recognised but refused, because the reading workflow only reads retailers'
  sales documents. Change `UPLOADABLE_TYPES` if they should be read too.
- **Spoken replies use Gnani TTS (paid)** and only when the command was spoken. Each step is one short line.
- **Only the Documents dashboard assistant** handles the command so far. The Voice Assistant page's
  document-in-review conversation does not.
