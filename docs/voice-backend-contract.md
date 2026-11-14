# Voice ↔ backend integration contract (Phase 2, D-143)

How the conversational voice interface (Gnani speech, the conversation panel) drives the backend's multi-agent
orchestration — and what it may never do. Everything here goes through authenticated, organisation-scoped HTTP APIs
with strict request schemas; the voice layer never touches the database, never runs a workflow step and never skips
backend validation.

## Responsibilities

| Layer | Does | Never does |
|---|---|---|
| Voice (Gnani STT/TTS, `voice-assistant.tsx`, `agent-panel.tsx`, `narrator.tsx`) | Hears and speaks; shows and says the backend's questions, progress and results; sends the person's words and choices | Writes data; decides a retailer, product or quantity; approves; coordinates steps |
| Conversation API (`/api/commands`, `/api/agent/tasks/*`) | Authenticates (session → organisation), validates every request (zod, strict), refuses stale revisions, replays retried requests | Executes reading itself |
| Agent task (`src/server/agent/orchestrator.ts`) | Turns "process today's documents" into a plan; starts each reading **as a document job** and keeps its id; follows it; asks the backend's questions; turns answers into proposals the person confirms; asks for approval | Runs job steps; merges retailers; approves without a person |
| Orchestrator (`src/server/jobs/runner.ts`, `BatchService`) | Schedules job steps, dependencies, parallel steps, retries, Gemini → Cloud Vision fallback, recovery | — |
| Workers (job steps) | Read (Gemini / Cloud Vision), identify retailers, recognise products, consolidate, save | — |
| Database | Jobs and steps, progress (from stored state), readings, review state, audit, retailer-wise drafts at approval | — |

## Flow

1. **Speech → words.** `POST /api/voice/transcriptions` (audio; Gnani speech-to-text on the server) → `{ id, transcript }`.
2. **Words → operation.** `POST /api/commands` `{ text? | transcriptionId?, requestId?, context? }` → what was understood: navigation, an answer, a document command, or `{ status: "agent_task" }` (the request is "process today's documents").
3. **Start the task.** `POST /api/agent/tasks` `{ text? | transcriptionId?, requestId? }` → the task, in `awaiting_plan_confirmation` with the plan (documents, which need reading, whether reading is paid). A retried start with the same `requestId` returns the same task (unique per organisation, user and request id); one active task per user.
4. **Confirm the plan.** `POST /api/agent/tasks/:id/plan` `{ revision, requestId?, allowPaidExtraction?, batchIds? }`. With document jobs on, each selected reading is started as a **document job** (`start_reading` → the existing reading path: limits, reservation, claim, job); the task records `documents[].jobId`. The readings run together; what is still running when the request's time is used is **followed** (`following`), not abandoned.
5. **Follow (observe only).** `GET /api/agent/tasks/:id` (every 2 s while the panel is open) → the task, with `progress` (below). Reading never advances anything (D-144). The **scheduler** moves the work on, whether or not anyone is watching: every minute `POST /api/internal/jobs/tick` runs the due job steps (Gemini, the Cloud Vision fallback, the section checks, the save) and then advances every task following those jobs (`AgentService.advanceFollowing`: as the task's own owner, this environment's tasks only, one tick at a time per task); read documents go on to their checks, and when nothing is reading the task waits for the person's answers or approval. A voice session that ends changes nothing; a new one reads the same task and the same job ids.
6. **Clarify.** In `awaiting_clarification`, `pending.question` holds the backend's question; answer with `POST /api/agent/tasks/:id/answer` `{ revision, questionId, answer, requestId? }` (see Clarifications).
7. **Confirm changes.** A field answer becomes a **proposal**; `POST /api/agent/tasks/:id/change` `{ revision, decision: "confirm" | "decline", confirmedValue?, requestId? }`. A risky number must be typed back (`confirmedValue`).
8. **Approve.** `POST /api/agent/tasks/:id/approve` `{ revision, documents: [{ batchId, revision }], requestId? }` — only after the person's explicit confirmation in the panel; one draft order per retailer, created by the existing approval; a stale document revision is refused.
9. **Stop / retry.** `POST …/cancel` `{ requestId? }` (a task following its jobs closes at once; the jobs are the backend's and continue); `POST …/retry` for an interrupted task.

Every request needs the signed-in session; another organisation's task or document answers 404 (never "forbidden"),
so ids leak nothing. Every tool the agent uses is allowlisted, schema-checked and may only use ids the backend gave it.

## Progress events (`GET /api/agent/tasks/:id` → `progress`)

```ts
progress?: { batchId: string; name: string; jobId: string | null; events: ProgressEvent[] }[]
```

For each document the task is still working on. `events` are D-124's `ProgressEvent`s, **built only from stored job
and reading state**, each with a stable `id` (so a conversation says each once). Kinds:

| Kind | Means (backend-confirmed) |
|---|---|
| `received` | The document is stored |
| `reading_queued` / `reading_waiting` | Waiting for a reading slot / a retry, with the reason |
| `reading_started` (`reader`: primary or fallback) | A reader started on it |
| `fallback_started` (`reason`) | Gemini failed in a way that allows it; Cloud Vision reads now |
| `document_read` (`sections`, `lines`) | The reading is in |
| `checks_started` (`sections`) | Retailer and product checks started, one pair per retailer section, side by side |
| `retailer_checked` / `products_checked` | One section's check ended (known / look-alike / new / unclear; matched lines) |
| `consolidation_started` / `consolidated` | The checks' findings are being / were combined (never moving a line) |
| `saving` / `saved` (`draftsSaved` when drafts are saved at validation) | Saving / saved — only after the database confirmed |
| `step_retrying` | A step is tried again |
| `failed` (`reason`, `canRetry`) | It ended without a reading |

`narration.ts` (`planNarration`, `narrationText`) turns them into a few short lines in Hinglish, Hindi or English —
for the parallel checks, for example, "I'm checking 3 shops against your retailer records, and their products
against your product list, at the same time." (its own wording, `narration.ts`); the panel
speaks one document at a time, opt-in, with captions, each event once (D-125, D-126). Nothing is said that the
backend has not recorded.

## Clarifications (`pending.question`)

| `kind` | Asked when | Answer | What the backend does |
|---|---|---|---|
| `placement` (`expects: "choice"`, `choices`) | A retailer section looks like one on record (look-alike) | One of the backend's own options — the name, "yes"/"haan" (one candidate), "no"/"naya"/"new" — or "skip" | `answerPlacement` validates it against the document's current revision: same store → takes the name on record; new → keeps the name as read; anything else refused and asked again |
| `assign` (`choices`) | A line belongs to no retailer | One of the document's retailers, or "skip" | A proposal to move the line to that retailer (on this document only), confirmed by the person |
| `field` | A blocking value is missing or unclear (quantity, unit, product, retailer name) | The value, or "skip" | A proposal; numbers that may be misheard must be typed back |
| `unit` / `duplicate` | Warnings | "keep" / a unit / "remove" | A proposal, or kept as is |
| `scope` | Nothing uploaded today | "yes" / "no" | Includes earlier documents or ends |

`skip` always leaves the item for the review page, still blocking where it blocks approval. After 3 invalid answers it
is left for manual review. Products of different retailers are never merged; a line never moves to another document.

## Idempotency and recovery

- Every mutating request carries `revision` (stale → `STALE_REVISION`, nothing changed) and may carry `requestId`
  (a retried request returns the task unchanged; never acts twice).
- A document is read at most once at a time (claim per document, one active job); a duplicate upload is refused.
- An interrupted voice session loses nothing: the task, its jobs and its questions are stored; the panel resumes the
  latest open task on load; a following task keeps advancing on the scheduler's ticks, with or without a browser.
- A task interrupted mid-step (its lease expired) offers Retry; one following jobs is not interrupted.

## Not in this contract (yet)

- Starting a task by uploading a document from the voice panel: uploads go through `POST /api/batches` (the upload
  area); the agent then finds them as "today's documents".
- A task's progress pushed to the browser (server-sent events or a socket): it is polled every 2 s.
