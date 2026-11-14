# Backend multi-agent orchestration audit (Phase 1, 2026-11-14)

**Method.** The execution path was traced in the code, from the upload route to the database writes, and suspect
points were probed with temporary tests that observed behaviour without asserting it in advance (deleted afterwards).
Evidence levels used throughout:

- **Local offline:** the JSON repository and fakes (or the real Gemini SDK / Cloud Vision adapter over a scripted network).
- **Local PostgreSQL:** the real schema and migrations in a throwaway PostgreSQL, separate connection pools standing in for separate servers.
- **Real provider, earlier:** real Gemini readings of synthetic slips made in October/November (Production on 2026-11-03; eval runs).
- **Preview / Production:** nothing in this audit. The job harness has never run in any deployed environment (see Gaps).

**Test evidence (final run, after the fixes):** 138 test files, 2,178 tests, all passed, none skipped — including 109
PostgreSQL tests in 10 files (`jobs-postgres`, `postgres`, `postgres-routes`, `reading-quota-postgres`,
`voice-quota-postgres`, `live-drafts-postgres`, `migration-safety`, `jobs-migration-safety`,
`ticks-migration-safety`, `preview-m9-verify`) on a real local PostgreSQL. Typecheck and production build passed.
All of this is local; none of it is Preview or Production evidence.

## 1. Architecture as built

```
POST /api/batches                upload → batches row (unique per organisation + sha256), file in Storage
POST /api/batches/:id/extract    startReading: limits + reservation, claim the document (→ extracting, claim id)
   ├─ DOCUMENT_JOBS off (Production today): one inline reading in after(); no job rows
   └─ DOCUMENT_JOBS on: document_jobs + first step; the steps then run in after(), on status checks
                         (GET /api/batches/:id → recoverJobs) and on scheduler ticks (POST /api/internal/jobs/tick)
JobRunner (claims, leases, fencing, up to 4 steps at once, worker contracts, step time limits)
   read_document ──ok──► [JOB_SECTION_CHECKS=all: per-section agents ► consolidate] ► save_reading
        │ eligible failure (503, timeout, overload, network, rate-limited, quota) and FALLBACK_READER set
        ▼ at once (D-137)
   fallback_read (Cloud Vision + rules) ──ok──► identify_retailer ×N ║ recognise_products ×N ► consolidate ► save_reading
save_reading → saveReadOutcome: place retailers (understandDocument) → batches.review + extractions + audit_events,
               fenced by the document's claim id; reservation settled
Person → review, edits, placement answers → POST /api/batches/:id/confirm → approvals + draft_orders (+ lines)
```

**Agents and their responsibilities** (contracts in `src/domain/workers.ts`, enforced by the runner):

| Step | Responsibility | Runs when |
|---|---|---|
| `read_document` | Gemini reading under a paid-call reservation; result checked against the schema | Every job |
| `fallback_read` | Cloud Vision OCR + fixed rules, same result shape, evidence per value | After an eligible Gemini failure, at once |
| `identify_retailer` (per section) | Compares the section's retailer with the organisation's records: exact / look-alike / new | Fallback path; Gemini path only with `JOB_SECTION_CHECKS=all` |
| `recognise_products` (per section) | Product names against the retailer's earlier lines; usual unit as a note | Same as above |
| `consolidate` | Adopts exact spellings, turns the rest into notes, never moves a line | After all section agents |
| `save_reading` | Places and saves once, fenced by claim | Every job |

There is no dynamic "orchestrator choosing agents": the graph is fixed by the outcome of each step. Independent
steps (the per-section agents) are claimable at once and run in parallel, up to 4 per run.

## 2. Component status

| # | Component | Status | Evidence | Gap |
|---|---|---|---|---|
| 1 | Job creation and lifecycle | Implemented, not verified end to end | Local offline + PostgreSQL: claims, leases, fencing, one active job per document, D-134 race fixed (0/30 failures) | Job tables never migrated in any environment; `DOCUMENT_JOBS` off everywhere |
| 2 | Central scheduling | **Partially implemented** | Runner, dispatcher, tick, health and metrics endpoints tested | **No scheduler calls the tick anywhere** (pg_cron script not applied; no Vercel cron). Jobs advance only in the request that started them and on status checks |
| 3 | Agent assignment, parallel execution | Implemented, not verified end to end | Local: 4 steps at once per run; PostgreSQL: three servers ticking at once | Static graph; agents only on the fallback path by default |
| 4 | Dependencies and ordering | Implemented, not verified end to end | `depends_on`, claim only when dependencies succeeded (both repositories) | — |
| 5 | Gemini extraction | **Implemented and verified** (small sample) | Real readings of synthetic slips (6/6 lines); offline: retries, Retry-After, timeouts, truncation (D-135) | Accuracy on real slips unmeasured; output ceiling estimated, not measured |
| 6 | Immediate Cloud Vision fallback | Implemented, not verified end to end | Local: real Vision adapter over a fake network, job path (D-137) and **now the inline path too (D-139, fixed here)** | Real Cloud Vision never called (no key, no billing) |
| 7 | Retailer identification | Implemented, verified locally | Placement on every reading: exact / look-alike (asks) / new; tests and earlier Production e2e | Only as good as the organisation's records |
| 8 | Product identification | **Partially implemented** | Look-alike warnings against the retailer's earlier lines; agent on the fallback path | No product catalogue matching while `LIVE_DRAFTS` is off (products table unused) |
| 9 | Quantity and unit | Implemented and verified locally | Parsing, unit normalisation (pcs → piece), `unclear` kept, weights not taken as counts | — |
| 10 | Retailer-wise separation | Implemented and verified locally | 580/580 lines under their own retailer (offline benchmark); never moved by consolidation | — |
| 11 | Structured output validation | Implemented and verified | Schema check in the adapter and again before saving (`checkExtractionResult`), for every reader | — |
| 12 | Persistence into the right tables | Implemented and verified (local PostgreSQL) | See section 4 | `LIVE_DRAFTS` path (retailers, products, live drafts) implemented but off |
| 13 | Duplicate prevention, idempotency | Implemented and verified | Unique (organisation, sha256); claim per document; one active job; one save; tested under races | — |
| 14 | Retries and recovery | Implemented, verified locally | Step retries, lease takeover, restart, partial completion (D-132) | Recovery of an abandoned job needs a status check until a scheduler exists |
| 15 | Concurrent jobs | Implemented, verified on PostgreSQL | Separate pools, forced interleavings | Not on separate machines |
| 16 | Organisation isolation | **Implemented and verified** | Probe: another organisation gets NOT_FOUND on view, jobs, audit, extraction, approval, cancel; steps re-check the organisation; RLS on every table | — |
| 17 | Audit, events, monitoring | Partially implemented | Audit per reading (attempts, provider, validation, cost); progress events; metrics and health endpoints; `ALERT` log lines | Nothing reads the endpoints or log lines yet (no external alerting) |
| 18 | Human approval safeguards | **Implemented and verified** | Drafts only at a person's approval; blocking issues refuse approval; nothing auto-approved | The backup-reader notice is a warning, not a block |
| 19 | Errors and incomplete documents | Implemented and verified locally | Truncation → "split it" (D-135); PDFs over Vision's 5 pages refused whole; partial answers refused | — |
| 20 | Performance and cost tracking | Partially implemented | Per-attempt timing and list-price cost (Gemini by tokens, Vision by page); metrics | Real latency and cost measured only on a handful of readings |

## 3. Execution flow, traced (code references)

1. `src/app/api/batches/[id]/extract/route.ts` → `startReading` (`service.ts`): paid confirmation, reading limits
   (`reserveForJob` / reservations), claim the document (`startExtraction`, claim id), create the job and its first
   step (`createJob`, refused when an active job exists), then `after(() => finish())`.
2. `JobRunner.run` (`src/server/jobs/runner.ts`): claims a due step (FOR UPDATE SKIP LOCKED on PostgreSQL), enforces
   the step's input contract and time limit, heartbeats the lease, records the outcome with the claim (fenced).
3. `executeJobStep` (`service.ts`): re-checks the document's organisation and state; read steps call `readDocument`
   (one place where a paid provider is called, only with a reservation; the result is checked again).
4. `afterRead`: success → save (or section agents); eligible failure with a fallback reader → `fallback_read` at once,
   path switched in the same write; otherwise save the failure.
5. `save_reading` → `saveReadOutcome`: `understandDocument` places retailers against the organisation's records,
   `completeExtraction` (requires `extracting` and the claim) writes the review; the extraction record and the
   `document_understood` audit event are written in the same save; the reservation is settled after the save.
6. Approval (`confirm` → `confirmPopulation`): refused with blocking issues or a stale revision; creates one draft order
   per retailer group, with its lines, and the approval record.

## 4. Database table mappings (writes of the PostgreSQL adapter)

| Moment | Tables written |
|---|---|
| Upload | `batches` (insert), Storage bucket `documents` |
| Reading limits | `reading_reservations`, `reading_provider_calls`, `reading_blocks` |
| Job | `document_jobs`, `document_job_steps` (claims, leases, outputs, attempt history); `job_runner_ticks` per scheduler run |
| Saved reading | `batches` (status, review), `extractions` (immutable provider output), `audit_events` (append-only) |
| Review | `batch_edits`, `proposals`, `clarifications`, `agent_tasks`, `audit_events` |
| Approval | `approvals`, `draft_orders`, `draft_order_lines` (retailer-wise) |
| `LIVE_DRAFTS=on` only | `retailers`, `retailer_aliases`, `products`, `product_aliases`, draft review columns |

## 5. Findings

**Fixed in this phase**

- **D-139 — the Cloud Vision fallback was silently unused without document jobs.** Probe: Gemini 503 with
  `FALLBACK_READER` configured and jobs off → `extraction_failed`, Vision called 0 times, no warning. Production runs
  without jobs today, so the immediate fallback could never have worked there. Fixed: the inline reading uses the
  fallback reader through the existing backup-reader wrapper (at once, one answer, never merged). With jobs on, the job
  step stays the only fallback (verified: Vision called once, not twice). 6 regression tests.
- **The configuration-fault alert could be written twice or not at all.** It lived in the job path only; it is now
  written once per reading, where every reading is saved, on both paths (tested).

**Gaps not fixed in code (they need configuration or approval)**

1. **No scheduler anywhere.** A job whose request was cut off is resumed only when someone opens the document.
   Needed before relying on jobs: the pg_cron + pg_net schedule (`supabase/manual/schedule-document-jobs.sql`) and
   `JOB_RUNNER_SECRET` — Phase 3.
2. **Job tables not migrated in any environment;** `DOCUMENT_JOBS` off everywhere. Everything job-related is verified
   locally only.
3. **Preview still shares Production's database** (D-070) until the separate Preview project exists (M9, blocked on
   account decisions).
4. **Function time limit unverified.** No route sets `maxDuration`; a full Gemini → Cloud Vision chain can take about
   280 s. The project's plan limit must be checked in Vercel before Phase 3 (setting a value above the plan maximum
   would break the deploy, so it was not changed blind).
5. **Product identification is shallow** while `LIVE_DRAFTS` is off: look-alike warnings only, no product catalogue.
6. **The per-section agents run only on the fallback path** by default; Gemini readings are read → save.
   `JOB_SECTION_CHECKS=all` turns them on for Gemini too, at the cost of about 2 steps per retailer.
7. **No external alerting.** Metrics, health and `ALERT` lines exist; nothing watches them.
8. **Real accuracy and cost are barely measured:** one synthetic slip for Gemini, none for Cloud Vision.

## 6. Performance bottlenecks (from the offline benchmark, simulated clock)

- **Scheduler throughput:** 8 steps per run and one run a minute would drain 20 simultaneous documents in about
  23 minutes (queue wait p95 18 min); section checks add about 2 steps per retailer.
- **Reading limits:** 6 readings a minute per user, 4 at once globally (deliberate cost limits).
- **Gemini latency:** 30–120 s per reading on busy days (measured earlier); the fallback adds up to 60 s (Vision's
  2 × 30 s bound).
- **Inline path:** no durability; a reading cut off by the function limit is offered as Retry after the stale limit.

## 7. Security review

- Organisation isolation holds at the service (probe), the job runner (organisation re-checked per step) and the
  database (RLS on every table; only the server role writes).
- Scheduler endpoints: secret of at least 32 characters, constant-time comparison, POST only; 404 without a secret.
- Keys: Gemini and Cloud Vision keys only in request headers, redacted from errors and logs (tested).
- The Preview test switch is refused in Production by code.
- **Risk:** Preview and Production share one database and one Gemini and Gnani key today (D-070), until M9's
  separate project exists.
- **Risk:** a local, git-ignored `.env.preview-jobs.local` holds a `VERCEL_PROTECTION_BYPASS` token from 13 Nov; if
  still active in Vercel, it lets its holder past Preview's protection. Revoke it if unused.

## 8. Required next steps

1. Separate Preview database (M9) — blocked on the Supabase account choice and Google keys.
2. Before Phase 3: verify the Vercel function time limit; apply the job migrations and the pg_cron schedule with
   approval; decide `JOB_SECTION_CHECKS`; wire an external alert on the `ALERT document-jobs` lines.
3. A real-provider run on synthetic slips (Gemini + Cloud Vision) with the cost ceiling approved, to replace estimates
   with measurements.

## 9. Blocker work (2026-11-14, after the audit)

Evidence levels as above: **local** means offline or local PostgreSQL; nothing here ran against a deployed environment
or a real provider.

| Blocker | Done locally | Still needs (yours / approval) |
|---|---|---|
| 1. Scheduler | Reviewed: the pg_cron + pg_net schedule (`supabase/manual/schedule-document-jobs.sql`) keeps the secret in Vault and POSTs one tick a minute; the tick, health and metrics endpoints are tested. Its need is reduced by D-140 (status checks finish what a request leaves). | A Supabase project with pg_cron and pg_net (Preview first), `JOB_RUNNER_SECRET` in the environment, the deployed address; for Preview a protection-bypass secret. Then run the schedule script with approval. |
| 2. Job migrations | D-141: ordered, pre-checked, one-transaction runner and a read-only status, tested on a new-project-shaped PostgreSQL. | Production: D-117 and D-118, manually, with approval (status script can show the state first, read-only, also with approval). |
| 3. Separate databases | D-141: `npm run migrations:apply:preview` behind the same Preview gate as the other setup scripts. | The Preview Supabase project (account choice), `.env.preview.local`, approval to run the scripts. |
| 4. Function limits | D-140: request-triggered runs stop claiming after 125 s, so a request's work ends within about 295 s, never cut off mid-step. **Verified 2026-11-14 by the owner in Vercel → Settings → Functions (read only, nothing changed): Hobby plan, Fluid Compute on, Function Max Duration 300 s — the budget fits.** | Nothing. |
| 5. Real providers | D-142: a real-provider check of the job harness on synthetic slips, ceiling $0.405 (it counts Cloud Vision reading the two Gemini slips too, should Gemini really fail), refuses Production's key and runs without any deployed environment. | A Gemini test key and a Cloud Vision key (billing on), in `.env.providers.local`; approval of the ceiling. **Not run: no real-provider evidence exists yet.** |
