# Orchestration harness: scenario test matrix (D-132)

Every scenario the harness phase asked for, the test that exercises it, and where it runs. **Offline** means the local
JSON repository and fake providers; **PostgreSQL** means the real schema in the test database, with separate connection
pools standing in for separate servers. Nothing here is a live or production measurement: no paid provider is called,
and no environment runs these jobs yet (see "Not covered").

| Scenario | Test (file › test) | Runs on | What it shows |
|---|---|---|---|
| One document, four retailers | `jobs/jobs.test.ts` › upload → job → retailer review; `jobs/unified-graph.test.ts` › Gemini's reading … per-section checks | Offline | Read once, saved once, one draft per retailer only at approval |
| One document, many retailers | `jobs/recovery.test.ts` › 100 retailers and 500 lines; › 20 retailers (the limit) | Offline | 100 sections / 500 lines saved once, lines stay with their retailer; above 20 sections the checks are skipped, not the reading; a 20-section graph finishes in one run |
| Several documents at once | `jobs/queue.test.ts` › three uploads, one reading slot; `jobs/scheduler-health.test.ts` › nine documents … drains on minute ticks | Offline | None refused, each read once in order, at most the slots at once |
| Several distributors at once | `adapters/jobs-postgres.test.ts` › D-128 queue: six documents from two distributors; `jobs/scheduler.test.ts` › one tick serves two organisations | PostgreSQL, offline | Each job in its own organisation; limits shared correctly |
| Two workers claim the same task | `adapters/jobs-postgres.test.ts` › two servers claiming the same step at the same moment (15 rounds); › three servers ticking at once; › D-134 two runners on separate connections … | PostgreSQL | Exactly one claim, every step once, also when a step finishes while a claim is in flight |
| Gemini 503 | `extractors/gemini-retry.test.ts`; `jobs/fallback.test.ts` › the delayed retry …; `jobs/recovery.test.ts` › Gemini failures at job level | Offline | Bounded provider retries with backoff and jitter; one delayed retry; then the fallback; never a loop |
| Gemini 429 | `extractors/gemini-retry.test.ts` › Gemini 429 handling; › a 429 that asks to wait for hours; `jobs/recovery.test.ts` › rate_limited | Offline | Short 429 retried within Retry-After; a long wait is `quota_exhausted` → fallback at once |
| Provider timeout | `extractors/gemini-cancel.test.ts`; `ocr/cloud-vision.test.ts` › no answer in time; `jobs/workers.test.ts` › a read past its time limit | Offline | The request is cancelled; the step's own limit abandons it and fences its late result |
| Worker crash | `jobs/jobs.test.ts` › crashes and interrupted requests; `jobs/scheduler.test.ts` › a worker crashes during / after the reading | Offline | Lease expiry, attempt counted, paid read not repeated once stored |
| Server restart | `jobs/recovery.test.ts` › the process dies mid-read; a new process … | Offline | A new process over the same data finishes the job once |
| Expired lease recovery | `adapters/jobs-postgres.test.ts` › an expired lease is taken over with a new claim; `jobs/queue.test.ts` › a queued reading that dies mid-read | PostgreSQL, offline | Old claim can neither renew nor finish; its reservation is given back |
| Partial worker completion | `jobs/recovery.test.ts` › a worker dies after some section checks finished | Offline | Finished checks are not run again; one consolidation, one save |
| Duplicate upload | `jobs/jobs.test.ts` › a second request to read the same document; service upload (`DUPLICATE_DOCUMENT`, unique `(org_id, sha256)`) | Offline, PostgreSQL index | Refused, also when two uploads race |
| Duplicate task execution | `jobs/scheduler.test.ts` › five ticks at once …; › a tick and a status check race; `jobs/workers.test.ts` › late answer never recorded | Offline | One reading, one save, one `document_understood` |
| Database transaction failure | `adapters/jobs-postgres.test.ts` › D-132: the save transaction fails part-way; `adapters/live-drafts-postgres.test.ts` › a failure part-way applies nothing | PostgreSQL | Nothing of the failed save is kept; the retry saves once without reading again |
| Ambiguous retailer | `domain/integration.test.ts` (placement `needs_choice`); `jobs/section-agents.test.ts` › look-alikes become notes | Offline | Asked about, never assigned or merged |
| Missing product | `domain/section-agents.test.ts`; `domain/integration.test.ts` | Offline | Accepted and flagged new; nothing filled in |
| Unclear quantity or unit | `domain/domain.test.ts` (validation); `domain/ocr-structure.test.ts` › a weight or volume at the end … | Offline | `unclear` → blocking issue → human review |
| Very large document | `jobs/recovery.test.ts` › 100 retailers and 500 lines; `extractors/gemini.test.ts` › D-135: a reply cut at the output limit … | Offline | Saved once; a reply cut at Gemini's 16,000-token limit is `incomplete_output` ("split it"), never saved in part, also when marked completed (fake client: the real ceiling is NOT measured, docs/large-documents.md) |
| Queue saturation | `jobs/queue.test.ts` › a reading never waits for ever; `jobs/scheduler-health.test.ts` › a backlog … alert line | Offline | Ends refused with the reason after 30 min; backlog reported |
| Cancellation during the graph | `jobs/recovery.test.ts` › the document is cancelled while its section checks run | Offline | Job cancelled, nothing saved |

## Measures

| Measure | Status |
|---|---|
| Actual concurrency | Measured offline and on PostgreSQL (counters in the read and repository functions): reads at once ≤ reading slots; four steps at once in one tick |
| Retry count, duplicate-write rate | Asserted per scenario (attempt numbers; one `document_understood`, one extraction record) |
| Total job time, per-worker time, queue wait | Offline harness benchmark (D-136, `npm run bench:harness`, `eval/harness-benchmark.test.ts`): on a SIMULATED clock, one scheduler tick a minute, default limits — 20 documents from two distributors drain in 23 ticks, queue wait p95 18 min (the per-tick step budget and the reading limits; a fake reader takes no time, so real readings add their own 30–120 s) |
| Task success rate, data accuracy, duplicates (harness) | Offline harness benchmark: saved review state scored against answer keys — 100% field accuracy and retailer association on 20 documents / 580 lines with a keyed reader (this shows the harness loses or moves nothing; it says nothing about a provider); 0 extra saves, 0 extra reads, 0 stuck; with injected faults, see D-136 |
| Provider failure rate, provider accuracy, cost per document | NOT measured: a paid run (prepared, cost ceiling enforced by the script) needs approval |

## Resolved findings

- **A due step sometimes left unclaimed at the end of a run (D-134, fixed).** The runner stopped when a fill found
  nothing while nothing was running, even if a step had finished during that fill and committed its follow-on step.
  Reproduced deterministically: `jobs/runner-race.test.ts` and `adapters/jobs-postgres.test.ts` › D-134 (forced
  interleaving; two runners on separate connections). Before the fix 30 of 30 runs of the PostgreSQL file failed; after,
  0 of 30. Steps due later (backoffs, queued retries) still need the next run: the scheduler or a status check.

## Not covered

- A real pg_cron schedule invoking the tick (no environment has one).
- Real Gemini, Gnani or Cloud Vision behaviour (all fakes).
- Gemini's real output ceiling on a very large slip (estimated at 55–70 lines; M8 measures it, with approval).
- Separate machines (the PostgreSQL tests use separate pools in one process).
