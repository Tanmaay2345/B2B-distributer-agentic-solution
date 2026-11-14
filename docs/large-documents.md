# Large documents: limits and splitting (D-135)

What bounds how much one upload can hold, what happens at each limit, and the options for documents above them.
**Nothing here was measured with a paid call in this milestone.** The output ceiling is an estimate from one earlier
real reading of a synthetic slip; it must be confirmed by the M8 benchmark before anyone relies on it.

## The limits, in the order a document meets them

| Limit | Value | Where | What the person sees |
|---|---|---|---|
| Upload size | 4 MB | `MAX_UPLOAD_BYTES`, `src/domain/upload.ts` | Refused at upload |
| PDF size (signed in / demo) | 4 MB / 2 MB | `DEFAULT_*_LIMITS.documents`, `src/server/service.ts`; `READING_MAX_PDF_BYTES` | Not read, with the reason (no paid call) |
| PDF pages | 20 / 3 | same; `READING_MAX_PDF_PAGES` | "This PDF has N pages, more than the 20 allowed …" |
| PDF text content (decompressed) | 1 MB / 200 KB | same; `READING_MAX_PDF_CONTENT_BYTES` | "This PDF holds too much text …" |
| Image pixels | 50 MP / 25 MP | same; `READING_MAX_IMAGE_PIXELS` | "This image is too large …" |
| Gemini inline request | 19 MB of base64 | `MAX_INLINE_BASE64_CHARS`, `gemini.ts` | `document_too_large` (unreachable below the 4 MB upload limit) |
| **Gemini output per reading** | **16,000 tokens, thinking included** | `GEMINI_MAX_OUTPUT_TOKENS`, `gemini.ts` | **D-135:** "more lines than one reading can return … Split it" (`incomplete_output`) |
| Gemini time per reading | 120 s, at most 3 requests | `GEMINI_TIMEOUT_MS`, `GEMINI_MAX_ATTEMPTS` | `provider_timeout` → delayed retry, then the fallback |
| Read step | 170 s | `WORKERS.read_document.timeoutMs` | Step timeout, retried once |
| Vercel function | 300 s | deployment | The job continues in the next run (lease, D-117) |
| Section checks | 20 retailers | `MAX_SECTION_AGENTS` | Above 20 the checks are skipped; the reading is still saved |

## The output ceiling (estimate)

One real reading of synthetic slip s02 (6 lines, 3 retailers, answered correctly) wrote **1,537 answer tokens** and
**684 thinking tokens** (a second reading: 1,533 and 1,210). Every field carries `status`, `value` and `raw`, so a line
costs roughly **200–250 tokens** including its share of the retailer's own fields.

16,000 tokens minus thinking (about 1,000–3,000 on a long document; thinking grows with the document) leaves
13,000–15,000 for the answer: **about 55–70 lines per reading**, fewer when there are many small retailer sections.
A 20-page PDF of dense invoices can exceed that well inside every other limit, so the output limit — not file size or
pages — is the first one a large real document is likely to hit.

## What happens at the ceiling (D-135, implemented)

- Gemini says `incomplete` or `budget_exceeded` → `incomplete_output`, with the "split it" message.
- **New:** Gemini says `completed` but the reply does not parse, or parses but fails the schema, after using at least
  95 % of the limit (answer + thinking) → the same `incomplete_output` and message. Before D-135 this showed as
  "Gemini's result was not valid JSON. Please retry", which invites a paid retry that would be cut off the same way.
- The same bad reply well below the limit stays `malformed_output`; a complete, valid reply near the limit is accepted.
- Nothing partial is ever saved: a cut-off reading saves no lines (the job records the failure; no fallback, because the
  fallback would face a document of the same length, `FAILURE_POLICY.incomplete_output.fallbackEligible = false`).
- Not automatic: the job does not re-read it. `FAILURE_POLICY.incomplete_output.retryLater` is `true` but no code reads
  that field yet; when retries start using it, a cut-off reading should not be retried as it is (follow-up).

## Splitting: options evaluated (none implemented)

| Option | How | For | Against | Verdict |
|---|---|---|---|---|
| **A. PDF page split** | `pdf-lib` (already a dependency, used by the limit checks) makes one PDF per page or page range; each part is its own read step in the job graph; the parts' retailer sections are joined in `consolidate` | Bounded output per part; parts read in parallel within the reading limits; failures isolated per part; no change to the schema | One paid request per part (input tokens repeat the prompt); a retailer section crossing a page break arrives as rows without a retailer at the top of the next part | **Recommended next**, with the rule below |
| B. Image tiling | Cut a photo into horizontal bands | Same as A for photos | A cut can go through a row or separate a retailer name from its lines; overlapping bands produce duplicates that must be matched | Not recommended: the person should crop or take two photos |
| C. Raise the output limit | Ask for more than 16,000 tokens | One request, no joining | More output takes longer: already near the 120 s budget on busy days (D-111); the model's maximum is not verified here; a larger cut-off still fails the same way | Only after M8 measures time per output token |
| D. Compact answer | Drop `raw`, shorter keys | Perhaps 30–40 % fewer tokens per line (estimate) | `raw` is the evidence the reviewer sees; changes the extraction contract and needs a new benchmark | Not without a product decision |

**Rule for joining page parts (option A), if built:** rows at the top of a part that have no retailer heading are never
assigned to the previous part's last retailer automatically; they go to `unassigned_rows`, which already block
approval until the person assigns each one (`src/domain/validation.ts`). A retailer name that appears in two parts is treated like any
look-alike (asked about, never merged). This keeps the existing guarantee: nothing is assigned to a retailer by guess.

## What is needed to go further

1. **Measure the real ceiling (D-136, prepared, NOT run):** three generated slips (60, 80 and 120 lines; `npm run
   eval:long-set`, then `python3 scripts/render_synthetic.py --set eval/synthetic-long --jpeg`: 0.4–0.8 MB JPEGs), read
   with `npm run eval -- --set eval/synthetic-long --provider gemini --allow-paid --max-cost-usd 0.60`. The script
   prints the ceiling and refuses below it: **expected about $0.19** (one request each, 6,000 input + 16,000 output
   tokens assumed), **at most $0.58** if every reading used all 3 requests, at the gemini-3.6-flash list price
   ($0.75 / $3.75 per million). (An earlier note here said "at most about $0.20": that counted one request per
   reading and 2,000 input tokens; the stated ceiling now counts the retries.) Only with approval.
2. Then decide on option A (an architecture change: a new step kind in the graph) — needs approval.
