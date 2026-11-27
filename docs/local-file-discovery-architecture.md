# Intelligent local file discovery — architecture (D-153)

Status: **implemented locally per the decisions of 2026-11-27, tests passing, NOT committed or deployed**, no paid calls.
It builds on the voice-command upload (D-152, also uncommitted). No Figma changes: the interaction uses the existing
`ConfirmDialog` as a placeholder.

Goal: *"Aaj ka retailer invoice upload kar do"* → the voice agent searches folders the person has explicitly shared →
deterministic ranking → confirm (one) or choose (several) → the confirmed file goes through the existing upload, job
and Retailer page flow. If nothing is found, it says so and offers the ordinary file picker.

## Decisions applied (2026-11-27)

| # | Decision | How it is implemented |
|---|---|---|
| 1 | Search whenever an upload or document search is asked; never in the background | Every `upload_requested` action carries `criteria` (`mode: upload \| find`, `date`). The page searches only after such a command and only in shared folders. |
| 2 | Downloads and Documents first; more folders on request; remembered per account; Stop sharing | `shareFolder(…, "downloads" \| "documents" \| "other")` opens the browser's folder picker in that folder (`startIn`, read-only); the person confirms. Handles are kept in IndexedDB per `org:user`; "Stop sharing" next to each shared folder (`revokeFolder`). The browser may refuse protected folders: the page says so and offers the picker. |
| 3 | PDF.js for local text, no OCR, nothing sent out | `pdfjs-dist@6.5.438`, loaded only during a search; metadata + text layer of the first 2 pages (4,000 chars), fonts, scripts and XFA off; at most 40 likely PDFs per search. Scanned PDFs give no text and are matched on name and dates. |
| 4 | File System Access where supported; native picker otherwise; never claim folder discovery elsewhere | `capability()`: no `showDirectoryPicker` or no secure context → straight to the D-152 picker with the line "This browser can't share folders with the app…". |
| 5 | One-day allowance only for lower-confidence candidates; modification date ≠ invoice date; real date verified after processing | `DATE_SLACK_DAYS = 1` gives at most half points and `confidence: "low"`. A single "one" match needs the asked day IN the name or the PDF's text; modification and PDF creation dates never qualify. Each candidate lists the filename date, the date in the PDF, the PDF creation date and the file modification date separately, plus "Invoice date: verified when the document is processed". After reading, the Retailer page compares the reader's `documentDate` with the day asked (match / differs / unknown). |
| 6 | Payment invoices: findable, not uploadable or processed | "dhoondo / find" issues a find-only action (`uploadable: false`); the page lists what it found with "not supported for processing currently" and no upload button. The upload route refuses such a token (422 `DOCUMENT_TYPE_NOT_PROCESSED`) before storing anything. "Upload a payment invoice" is refused at once. |

## Implemented modules

| File | Kind | Role |
|---|---|---|
| `src/domain/document-date.ts` | pure | `parseDocumentDate` (aaj, kal (past, stated), parson, today, yesterday, this or last week, explicit dates; future "kal" → ask), `safeTimeZone`, `dayDistance` |
| `src/domain/upload-intent.ts` | pure | + `mode` (find verbs: dhoondo, search, find, khojo, ढूंढो …), "retailer orders" → order slips |
| `src/domain/file-match.ts` | pure | hard filters, signals, scoring, decision (`matchCandidates`), `datesIn`, `documentDateInText`, `pdfsWorthReading`, `invoiceDateCheck` |
| `src/components/folder-access.ts` | browser | capability, share (click only, read-only, `startIn`), list with `queryPermission`, renew (`requestPermission` on click), revoke, IndexedDB store per account |
| `src/components/local-index.ts` | browser | bounded walk (depth 3, 5,000 entries, 3 s, hidden skipped), `readPdfFacts` (pdf.js) |
| `src/components/voice-upload.tsx` | browser | the flow: access → search → confirm / choose / none → upload with token and evidence labels; picker fallback; cancel and timeout |
| `src/server/voice-upload.ts`, `service.ts`, routes | server | token `criteria` + `uploadable`, 10-minute lifetime, timezone context, retailer hints, `DOCUMENT_TYPE_NOT_PROCESSED`, audit `askedDate` + `discovery` labels, search report (counts only) |
| `src/components/document-workspace.tsx` | browser | the post-read invoice-date check banner (existing banner styles) |

No database change.

## Retailer invoices only (scope of 2026-11-27, second round)

| Area | Behaviour |
|---|---|
| Commands | "Aaj ka retailer invoice upload karo", "Aaj ka Sharma General Store ka invoice upload karo", "Kal ka Gupta Traders ka retailer invoice dhoondo", "Mere computer mein aaj ke retailer invoices search karo", "Download folder mein jo retailer invoice hai, use upload karo", in Hindi and English too. `parseUploadIntent` gives mode, date, **retailer** (`retailerPhrase`: "X ka invoice", "X's invoice", "invoice of/for/from X") and **folder** (downloads / documents). "Raju ka invoice" counts as a retailer invoice. |
| Retailer | The server matches the spoken name to the organisation's own retailers (`matchRetailerName`: distinctive words, exactly one record) and puts the record name (`retailerKnown: true`) or the name as said into the action. Never another organisation's names. |
| Scope | Retailer invoices: searched (`criteria.discover: true`). Retailer order slips (already read by the workflow): the ordinary picker, no search ("order slip dhoondo" is answered, not searched). Payment, product and supplier invoices: refused, "only retailer sales invoices are supported in this workflow"; a forged token is still refused on upload (422). |
| Matching | Priorities: 1 retailer (asked retailer +6, another known retailer −4), 2 invoice date (in the name or the PDF text +4, PDF created +1, modified +0.5; ±1 day half points, low confidence), 3 invoice wording (name +2/+1, PDF text +2), 4 format (PDF +0.5). A single match needs the asked retailer (when named) and the asked day in the name or text. **Payment receipts, UPI or bank-transfer confirmations and supplier or purchase invoices** (name or PDF text) are never offered; when only such files came close, the reply says only retailer sales invoices are supported. |
| Folder | A named folder is the only one searched; if it is not shared yet, its share button comes first. |
| Voice | "Main aaj ke retailer invoices search kar raha hoon", "Mujhe Sharma General Store ka ek invoice mila hai … Kya main ise upload kar doon?", "Do invoices mile hain. Aap kaunsa upload karna chahenge?", "Invoice upload ho gaya. Main ise padh raha hoon; uske baad retailer aur product details verify hongi." Spoken (paid): the search, its result, the upload's result, failures, and the access question. Shown only: the picker line and "Invoice confirm ho gaya…". The checks themselves are announced by the Retailer page's narration from the job's events. |
| Audit | Upload entry (`document_uploaded`, via voice): `voiceSearch` (mode, date, retailer, folder, searched), `selected` (how found/picked, folder kind, the file's own name, size, type, modified time; dropped unless the size matches the uploaded file), `discovery` labels, `outcome: uploaded`. Duplicate: `voice_upload_duplicate` on the existing document. Cancel, nothing found, refused: no document exists, so `audit_events` (which needs a document) cannot hold them without a migration; they go to the server log via `/api/voice/upload-actions` (ids and counts only). |

> The sections below are the reviewed proposal. Where they differ, the decisions above apply. In particular, Firefox
> and Safari use the ordinary file picker (not `webkitdirectory`), and §9's open questions are answered in the table.

## 0. Audit of what exists (reused)

| Piece | Today (D-152) | Use in discovery |
|---|---|---|
| Speech → text | Gnani STT via `/api/voice/transcriptions` | unchanged |
| Intent | `parseUploadIntent` (deterministic) in `interpretWorkspaceCommand`, before any interpreter | extended with **date** and **find vs upload** |
| Action | Signed, org + user scoped, 3-minute `upload_requested` token (`src/server/voice-upload.ts`) | extended with **search criteria** and a longer lifetime for the search |
| Page bridge | `useVoiceUpload`: dialog → the person's click → native picker → `checkFile` → `POST /api/batches` with `voiceAction` | becomes the **fallback**, and the upload step after a confirmed match |
| Upload / job / Retailer page | `POST /api/batches` → duplicate check (sha256 per org) → `startReading` → job → `integrateHref` → events (D-151) | unchanged |
| Dates | `dayIn(iso, timeZone)` (`src/domain/agent.ts`); agent tasks use `Asia/Kolkata` | reused for date ranges; the timezone comes from the browser |
| PDF parsing | `pdf-lib` 1.17.1 is already a dependency | local PDF metadata (Title, Subject, Keywords, CreationDate, ModDate) in the browser |
| Extracted invoice date | the reader returns `document_date` | after reading: compare with the date asked for (a review warning, never a block) |

What does not exist yet: folder access, a search index, ranking, candidate confirmation, a date-aware intent, and the
"find" (search only) intent.

## 1. Architecture

```
 voice ─► STT ─► /api/commands ─► parseUploadIntent (rules) ─► + parseDocumentDate (rules, browser timezone)
                                        │
                     ┌──────────────────┴───────────────────────┐
         no date / no discovery wanted                  discovery wanted ("aaj ka …", "dhoondo", "search karo")
         → upload_requested (D-152 picker)              → discovery_requested { action token + criteria }
                                                                 │  (server: who, which type, which date range, expiry)
 BROWSER (all file access stays here; the server never sees a folder or a file list)
   FolderAccess ── authorised folders: FileSystemDirectoryHandle kept in IndexedDB per user + org (Chromium)
     │  no folder yet / permission lapsed → ask; the person's click → showDirectoryPicker({mode:"read", id})
     │  or requestPermission()
     │  unsupported browser → webkitdirectory one-off folder selection (no memory) or the D-152 single-file picker
   LocalIndexer ── walks only those folders, within limits → FileFacts (name, ext, size, lastModified, path in folder,
     │              PDF metadata via pdf-lib, optional: PDF text layer — see §4.4)
   Matcher (pure, deterministic) ── hard filters → score → decision: one / several / none
     │
     ├─ one clear match   → confirm: "Maine 'Invoice_Verma_27-11-2026.pdf' (aaj modify hui) dhoondhi. Upload karun?"
     ├─ several           → choose: up to 5, the evidence for each ("filename date 27 Nov", "modified today")
     └─ none              → "Koi matching file nahi mili" + offer the ordinary file picker (D-152)
   On the person's YES / choice ─► the D-152 upload step: checkFile → POST /api/batches {file, voiceAction}
                                    → duplicate / job / integrateHref → Retailer page (real job events)
   Events (counts and ids only) ─► POST /api/voice/upload-actions
```

**Rule:** nothing is ever uploaded without the person's explicit confirmation of that exact file (its name is shown and
said). No LLM picks, ranks or uploads a file.

## 2. Browser compatibility and permission limits

| Browser | Folder picker (`showDirectoryPicker`) | Folder remembered across visits | Fallback |
|---|---|---|---|
| Chrome / Edge 86+ desktop, Opera 72+ | **Yes** (MDN; experimental, secure context, needs a user click) | Handle stored in IndexedDB; on a later visit `queryPermission()` says whether it still applies; `requestPermission()` needs a click. Recent Chrome can offer "allow on every visit" | — |
| Chrome Android 132+, Samsung 29+ | Yes (MDN) | as above, with less tested phone file systems | single-file picker |
| Firefox, Safari (macOS and iOS) | **No** | No | `<input type=file webkitdirectory>`: the person picks the folder every time (all files under it are handed to the page at once; nothing is remembered), or the D-152 single-file picker |

Limits common to all browsers (they shape the design):

- **User activation.** A folder picker or permission prompt opens only from a click. A voice reply cannot open it, so
  the page asks ("Folder access chahiye — Allow") and the person clicks, the same pattern as D-152.
- **Creation date is not available.** Browsers expose only `File.lastModified`, not the creation date. Copying or
  downloading a file can reset it. Creation information is available only *inside* a document: PDF CreationDate, or
  EXIF DateTimeOriginal for photos.
- **The browser refuses some folders.** Chromium blocks system and other sensitive folders; the page explains a refusal
  and asks for a narrower folder.
- **Read-only.** The folder is asked for with `mode: "read"`, so the app can never change or delete files.
- **Per origin.** Access is tied to this site (Production URL); Preview and localhost are separate.
- **Not on the server.** The backend cannot reach the filesystem; discovery is entirely in the browser tab, and only
  the confirmed file leaves the computer, through the ordinary upload.

## 3. New services and components

| Component | Where | Kind | Responsibility |
|---|---|---|---|
| `parseDocumentDate` | `src/domain/document-date.ts` | pure | "aaj / today / kal / yesterday / parson / 27 November / 27-11 / is hafte" → `{ phrase, from, to, timeZone, certainty }` in the browser's timezone; "kal" is ambiguous (yesterday or tomorrow): for finding a past document it means yesterday, stated in the confirmation; a future reading is never assumed |
| `parseUploadIntent` (extend) | `src/domain/upload-intent.ts` | pure | adds `mode: "upload" \| "find"` (dhoondo, search karo, find, khojo → find; upload … → upload) and `date` |
| Discovery action | `src/server/voice-upload.ts` | server | the signed token gains `criteria: { documentType, mode, date: { from, to, timeZone, phrase } \| null }` and a 10-minute lifetime (folder prompt + search + confirmation) |
| `discovery_requested` outcome | `service.uploadCommand` | server | issued instead of `upload_requested` when a date or "find" is said |
| `FolderAccess` | `src/components/folder-access.ts` | browser | grant (`showDirectoryPicker`), store and list handles (IndexedDB key `org:user`), `queryPermission` / `requestPermission`, **revoke** (forget handle), capability check, `webkitdirectory` fallback |
| `LocalIndexer` | `src/components/local-index.ts` | browser | walks authorised folders within limits; produces `FileFacts`; reads PDF metadata locally (pdf-lib); computes sha256 (WebCrypto) for confirmed candidates only |
| `matchCandidates` | `src/domain/file-match.ts` | pure | hard filters + score + decision (§4); fully unit-testable |
| `useLocalDiscovery` | `src/components/local-discovery.tsx` | browser | orchestrates: action → access → index → match → confirm/choose/none → hands the chosen `File` to the D-152 upload step |
| Folder settings | interaction point only | UI (Figma) | list of shared folders + "Stop sharing" (revoke) |
| Discovery messages | `src/domain/voice-upload-messages.ts` (extend) | pure | lines for access needed, searching, one / several / none found, revoked |
| Post-read date check | `progressEvents` / review issues | server | if the reader's `document_date` is outside the date asked for, a review warning: "You asked for today's invoice; this one is dated 24/11" |

No database change: folder handles never leave the browser; the server keeps only the action token and the usual
upload audit.

## 4. File matching algorithm (deterministic)

### 4.1 Hard filters (a file failing any is never a candidate)
1. Inside an authorised folder; depth ≤ 3 subfolders; at most 5,000 entries visited and 3 s per search (a cut-off is
   reported: "searched the first 5,000 files").
2. Accepted type and size, exactly as upload: `.pdf .jpg .jpeg .png .webp`, 1 B to 4 MB (`checkFile`).
3. Not hidden or temporary (`.`-prefixed, `~$…`, `.crdownload`, `.part`), not in a hidden folder.
4. **Sensitive-name deny list**, never offered, even if asked: e.g. `password`, `passport`, `aadhaar`/`aadhar`, `pan card`,
   `bank statement`, `salary`, `payslip`, `medical`, `kyc`, `otp`, `cvv` (case and punctuation insensitive). A refusal
   is counted, never listed.
5. If a date was asked for: at least one date signal inside the range, with ±1 day tolerance for timezone and
   late-night work; tolerance hits score lower.

### 4.2 Signals
Filenames are normalised (lowercase, split on non-letters/digits and camelCase, Devanagari kept).

| Signal | Source | Points |
|---|---|---|
| Type words for the asked type (retailer invoice: `invoice inv bill tax-invoice` + `retailer store kirana shop` or a known retailer name of this organisation; order slip: `slip parchi order`; payment: `payment receipt utr upi neft`; product: `purchase supplier product stock`) | filename, PDF Title/Subject/Keywords | +3 (two kinds of word), +2 (one) |
| A known retailer name of this organisation in the filename | filename | +2 |
| **Words of another type** (e.g. `payment`, `receipt` when a retailer invoice is asked for) | filename, metadata | −4 (and shown as the reason when it is still listed) |
| Date in the filename in range (`27-11-2026`, `2026-11-27`, `27nov`, `27_11`) | filename | +3 (labelled *"date in file name"*) |
| PDF CreationDate in range | PDF metadata | +2 (*"created on … (from the PDF)"*) |
| `lastModified` in range | file system | +1 (*"modified today"*: **file date, not the invoice date**) |
| Tolerance-only date (±1 day) | any | half of the above |
| Content match (phase 2, §4.4) | local text layer | +2 type words, +3 the asked date as the invoice date |

### 4.3 Decision
- `score ≥ 4`, has at least one **type** signal, and leads the next by `≥ 3` → **one match**: confirmation with its
  evidence. A yes is still required.
- Otherwise, candidates with `score ≥ 2` → **choose** (top 5, ordered by score, then newest `lastModified`, then name;
  same input, same order). Ties are never broken silently: tied files are all listed.
- None → **no match**: "Aaj ka koi retailer invoice nahi mila (searched 2 folders, 1,240 files)." + offer the D-152 picker.
- `mode: "find"`: the same search and answer, and an upload only when the person then says or clicks upload. A payment
  or product invoice can be **found** but not uploaded while `UPLOADABLE_TYPES` excludes it (the reply says so).
- Before confirming, the browser hashes the candidate (sha256). The upload's existing duplicate check gives the D-149
  "already uploaded, opening it" path; the matcher never hides a duplicate, so the person learns it was uploaded before.

### 4.4 Document content (phase 2, off by default)
- **Local only:** a PDF's text layer read in the browser (needs a PDF text library such as pdf.js: a new dependency,
  to approve) for type words, the invoice date and retailer names. Scanned images have no text: OCR in the browser
  (tesseract.js, large) is **not proposed**.
- **Never automatic to an AI provider:** sending a candidate to Gemini or Cloud Vision to "check what it is" means
  uploading it to an external service; that happens only through the normal reading of the file the person confirmed,
  or, if ever wanted for discovery, with a separate explicit approval each time.

## 5. API and event contracts

### 5.1 Command → `discovery_requested` (extends `POST /api/commands`)
Request adds `context.timeZone` (IANA, e.g. `Asia/Kolkata`, validated against `Intl.supportedValuesOf`); default
`Asia/Kolkata`.

```json
{ "status": "discovery_requested",
  "transcript": "Aaj ka retailer invoice upload kar do",
  "reply": { "text": "Main aapke shared folders mein aaj ka retailer invoice dhoondh raha hoon.", "lang": "hinglish" },
  "action": { "id": "ua-…", "intent": "upload_document", "action": "discover_local_file", "documentType": "retailer_invoice",
              "source": "local_computer", "language": "hinglish", "orgId": "…", "userId": "…", "conversationId": "…",
              "requestId": "…", "issuedAt": "…", "expiresAt": "… (+10 min)",
              "criteria": { "mode": "upload", "date": { "phrase": "aaj", "from": "2026-11-27", "to": "2026-11-27",
                            "timeZone": "Asia/Kolkata", "certainty": "exact" } },
              "retailerHints": ["Verma Kirana Store", "…"],
              "token": "<payload>.<hmac>" } }
```

`retailerHints` are this organisation's own retailer names (already visible to the user) for filename matching, at most 50.

### 5.2 Page events → `POST /api/voice/upload-actions` (extends the D-152 enum)
`folder_access_requested | folder_access_granted | folder_access_denied | search_completed | candidate_confirmed |
candidate_rejected | fallback_picker | cancelled | timed_out`

`search_completed` carries **counts only**: `{ folders, filesVisited, candidates, decision: "one"|"several"|"none",
truncated }`. **Never** file names, paths or folder names.

### 5.3 Upload of the confirmed file (unchanged route)
`POST /api/batches` with `file` and `voiceAction`, plus `discovery` = the evidence labels only
(`["filename_date","type_words","modified_in_range"]`, from a fixed list), stored in the `document_uploaded` audit
entry. The answer is unchanged (`jobId`, duplicate 409, `readRefused`).

### 5.4 After upload
Unchanged: `integrateHref` → Retailer page → job progress events → animation and narration (D-151). New: a review
warning when `document_date` differs from the asked date.

## 6. Security and privacy model

- **Consent:** folder access only by the person's click, read-only, per folder, revocable in the app ("Stop sharing"
  forgets the handle) and in the browser's site settings. The app never asks for a whole drive or home folder; it
  suggests Documents or Downloads as a start, and the person chooses.
- **Locality:** the listing, metadata and content never leave the browser. The server receives only the confirmed file
  (the ordinary upload) and counts or labels. Nothing goes to an AI provider for discovery.
- **No silent upload:** every upload needs an explicit yes for a named file; a single "match" is still a question. A
  repeated command reuses the same action (same id), and the existing sha256 duplicate check and one-active-job rule
  still hold.
- **Scope:** the token binds org, user, type, date range and expiry. The upload route still enforces every rule; the
  token grants no new right. Folder handles are stored per `org:user`, so switching accounts in the same browser does
  not reuse another person's folders.
- **Sensitive files:** the deny list (§4.1) and the type and size filter. Only `.pdf` and images are ever considered.
- **No approvals:** discovery ends where D-152 ends: a draft for human review. Invoices, payments and credit are never
  approved by it.

## 7. Test cases (all automated; mocked STT, reader and file system; no paid calls)

**Intent and dates** (`document-date.test.ts`, `upload-intent.test.ts`):
1. "Aaj ka retailer invoice upload kar do" → upload, retailer_invoice, today.
2. "Kal ka payment invoice dhoondo" → find, payment_invoice, yesterday (stated); upload refused by policy.
3. "Mere computer mein retailer invoice search karo" → find, no date.
4. "Today's retailer invoice upload karo" / "Find the payment invoice from yesterday" → as expected.
5. Timezone: at 23:30 IST on 27 Nov (18:00 UTC) "today" is 27 Nov in `Asia/Kolkata`; at 00:30 IST on 28 Nov (still 27
   Nov in UTC) "today" is 28 Nov; a user in `America/New_York` gets their own day.
6. "kal" with a future verb ("kal bhejna hai") is not taken as a past date (asks instead).

**Matching** (`file-match.test.ts`, pure, fixture `FileFacts`):
7. One clear match (filename date + type words) → one; the evidence labels are shown.
8. Two invoices of today → choose, both listed, stable order.
9. Only `lastModified` today, no type words → not one; listed in choose with "modified today: file date, not the
   invoice date".
10. `payment_receipt_27-11.pdf` for a retailer invoice → negative, not offered as one.
11. Deny list (`aadhaar_card.pdf`, `bank statement nov.pdf`) → never offered, even when it matches the date.
12. Wrong type or size (`.docx`, 6 MB PDF, `.crdownload`) → filtered.
13. Nothing in range → none; the fallback is offered.
14. Limits: 6,000 files → truncated and reported; depth > 3 not visited.

**Folder access** (`folder-access.test.ts`, mocked `showDirectoryPicker` / IndexedDB):
15. No API (Firefox or Safari) → `webkitdirectory` fallback or single-file picker; never a crash.
16. Grant only on click; denied → explained, picker offered.
17. Permission lapsed → `requestPermission` on click; never silently.
18. Revoke → the handle is gone; the next search asks again.
19. Handles are separate per org:user.

**End to end** (`local-discovery.test.tsx` + `voice-upload.test.ts` routes):
20. Confirmed match → `POST /api/batches` with token → real job (mock reader) → `integrateHref` with job.
21. Rejected match → nothing uploaded; choose or fallback offered.
22. Duplicate candidate → 409 → existing document page.
23. Expired token during a long search → the upload is refused (410); the reply asks to say the command again.
24. `search_completed` payload contains no file name or path (privacy test on the request body).
25. Asked "today", read `document_date` 24/11 → a review warning; nothing blocked or approved.
26. Tenant isolation: another org's token → 403; retailer hints only from the caller's org.

## 8. Implementation sequence (after review)
1. `parseDocumentDate` + intent `mode` and date (pure) + tests.
2. `discovery_requested` + token criteria and lifetime + timezone context + tests.
3. `matchCandidates` (pure) + fixtures + tests.
4. `FolderAccess` + `LocalIndexer` (with the PDF metadata) behind the capability check + tests with mocked handles.
5. `useLocalDiscovery` connected to D-152's upload step; placeholder interaction via `ConfirmDialog` / choice list until
   the Figma design.
6. Post-read date warning.
7. Phase 2 (separately approved): local PDF text layer.

## 9. Decisions for you
- **Discovery trigger:** only when a date or a find verb is said ("aaj ka", "dhoondo"); otherwise the D-152 picker as
  today. Alternative: always search shared folders first.
- **Which folders to suggest first:** Downloads, Documents, or one you name (e.g. "Invoices").
- **Phase 2 local content** needs a new browser library (pdf.js). Approve or skip.
- **Firefox and Safari users** get one-off folder selection every time or the single-file picker; acceptable?
- **The ±1-day tolerance** for late-night files: keep or remove.
- **Payment invoices:** findable but not uploadable (current policy). Should they be uploadable?
