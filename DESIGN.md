# DESIGN.md — Conversational AI Agent for Distributor Operations

> **Status of this document:** v1.15 (2026-10-22). Agent Phase 2 document workflow implemented as a single-process prototype (§E.16, D-035); Phase 3 not started; voice stays disabled by default. Gnani key configured (not yet used). Gnani voice assistant implemented and verified offline with the mock provider (§E.13, §J.0.5); Gnani itself never called. In-page confirmation dialog verified in the browser (§J.0.4); review findings P-015–P-026 resolved; Backend-first phase implemented and verified offline (§E.12); frontend deferred (D-020). Gemini chosen as extraction provider (D-019); adapter prepared but **not active** (§E.11). Primary scope = First Use Case (§A.0); its workflow runs end to end on synthetic documents (§E.0). Workflow 1 first slice implemented and verified locally (§E.0). Extraction provider decision **pending** (D-014, §I.1).
> This file is the persistent source of truth for product, design, architecture and implementation decisions. Read it before any significant change; update it after.
>
> **Legend used throughout**
> - **[CONFIRMED]** — verified against code, documentation, or an explicit statement in the product brief.
> - **[ASSUMPTION]** — reasonable but unverified; must be validated before it is relied on.
> - **[OPEN]** — unknown; needs user input or investigation. Tracked in §I.
> - **[NOT IMPLEMENTED]** — designed/intended only. Nothing in this document is implemented yet unless marked **[IMPLEMENTED & VERIFIED]**.

---

## 0. Repository State (initial inspection 2026-10-18; updated for v0.3)

| Item | Finding |
|---|---|
| Working directory | `/Users/tanmayjena/Kirana Store AI ` (note: trailing space in folder name) |
| Files present | Initially **none**. Since v0.3: Next.js app under `src/` (see §E.0) |
| Version control | Git, branch `main`, tracking `origin/main` at `github.com/Tanmaay2345/B2B-distributer-agentic-solution` (**private** since 2026-10-18; first pushed 2026-10-18). Commits are authored per-commit as `tanmayjena <jenatanmay04@gmail.com>`; no global git identity is configured. |
| Dependencies / `package.json` | next 16.4.2, react 19.3.1, zod 4.6.7, @anthropic-ai/sdk 0.135.0; dev: typescript 5.9.3, vitest 5.0.5 |
| Existing documentation | None (this file is the first) |
| Existing interface (code) | Workflow 1 web UI (upload, review, confirm, order-entry drafts) — §E.0 |
| Existing interface (legacy billing software) | **Diamond Financial Accounting System** (Windows desktop app). One photo of the *Purchase Bill/Invoice* screen received 2026-10-18, stored at `docs/reference/legacy-ui/01-purchase-bill-empty.webp`. Documented in §C. Sale/Invoice screen **not yet seen**. |
| Gnani API documentation | **Not available in repo.** No keys, SDKs, or docs provided. |
| Supabase project | None configured |
| n8n instance | None configured |

**Consequence:** Every architectural item below is **[NOT IMPLEMENTED]**. The design system section (§C) is deliberately unpopulated with tokens because there is no interface to inspect (per brief: "Never invent design tokens").

---

## A. Product Vision

### A.0 PRIMARY SCOPE — First Use Case: Automating Sales Order Entry (brief received 2026-10-18) [CONFIRMED — brief]
This is the product's primary scope. Everything else in this document is either in service of it or explicitly later.

**Goal:** convert a salesperson's paper sales/order document into accurate, verified **draft orders, one per Kirana store**, without making distributors abandon their accounting software (Diamond).

**Users and stakeholders**
| Who | Role / interest |
|---|---|
| Employee / accountant (**primary user**) | Enters salesperson documents into accounting; approves every order |
| Distributor | Faster operations, fewer errors, visibility into orders |
| Salesperson | Collects/records what retailers bought or ordered |
| Kirana store owner | Expects correct products and quantities on their order |

**Workflow:** Upload → Understand (extract) → Group (by retailer; ask when unsure) → Review (document beside data) → Approve (validated, duplicate-safe) → Generate one draft per retailer (traceable to its source) → Prepare for accounting (reviewable; **no claim of Diamond entry** until a verified integration exists). Detailed flow: §B.0.

**Product principles** (binding for all design decisions)
1. Human-in-the-loop — the employee controls corrections and final approval.
2. Accuracy over autonomy — never trade financial accuracy for more automation.
3. Preserve the existing workflow — minimise learning burden.
4. Traceability — every draft traceable to the original document and the reviewed data.
5. Safe recovery — failed requests and retries never create duplicate orders.
6. Explicit uncertainty — missing or ambiguous information is surfaced, never invented.
7. Incremental automation — automate and validate one workflow before adding agents or integrations.

**In scope (first release):** upload, extraction, retailer/product grouping, review and correction, approval and validation, separate draft order creation, error handling, traceability, testing.
**Out of scope (later workflows):** voice order entry, WhatsApp modifications, n8n, autonomous background agents, credit management, automatic invoice posting or any financial transaction. (Supersedes the voice part of §A.4 Phase 1 — see D-018.)

**Fields are not assumed:** the candidate fields (retailer, product, quantity, unit, rate, discount, delivery instructions — §B.0.2) must be verified against real documents; layouts may differ between salespeople and distributors.

**Success criteria** and how each is measured: §J.0. Evaluate with **synthetic documents** first; real-document accuracy only after a provider is approved and real documents can be tested safely (D-014, §I.1).

### A.1 Problem [CONFIRMED — brief]
FMCG distributors employ salespeople who visit Kirana stores and record products sold/ordered (on paper, photos, or documents). They return to the office and hand this to an accountant, who manually re-keys the information into existing billing/accounting software with many fields. This is slow, repetitive, and error-prone.

**Refined (Workflow 1 brief, 2026-10-18) [CONFIRMED — brief]:** Salespeople visit **several** Kirana stores during the day. At the **end of the day** they return to the distributor's premises and hand over **paper documentation** covering all stores visited. The accountant re-keys every store's products into the billing software. Errors arise when copying product names, quantities, units, and other details. One paper bundle can therefore contain **multiple retailer transactions** that must become **separate orders**.

### A.2 Target users [CONFIRMED — brief]
- **Primary:** Distributor accounting / order-entry employees ("operators") who currently key orders into billing software.
- **Secondary (later phase):** Authorized employees who modify orders via WhatsApp.
- **Indirect:** Salespeople (produce source documents; not direct users in Phase 1) and distributor owners/admins (manage users, master data, permissions).

### A.3 Intended outcome [CONFIRMED — brief]
Operators enter, review, and modify orders through natural language and voice, inside an interface that feels like the one they already use, with less re-keying and fewer errors — while humans remain in control of every consequential action.

### A.4 Scope
> **Superseded in part by §A.0 / D-018 (2026-10-18):** the first release is document-to-order **without voice**. The list below is kept for history; voice moves to a later workflow.

**Phase 1 (Use Case A — Document-to-Order through Voice):**
- Upload photo/scan/document of a salesperson's order.
- AI extraction of retailer, products, quantities, units, and other available details.
- Voice (via Gnani) and text conversation to populate/correct the order form.
- Matching of retailers and products against verified master data.
- Clear uncertainty highlighting and manual editing.
- Backend validation; save as draft; hand-off to billing software via a verified integration route.

**Phase 2 (Use Case B — WhatsApp order modification):** via n8n. Explicitly later.

### A.5 Explicit non-goals [CONFIRMED — brief, unless marked]
- Not replacing the distributor's billing/accounting software.
- Not forcing operators to learn an entirely new workflow.
- Not autonomous order submission — AI never finalizes consequential/financial changes without human review and backend confirmation.
- Not inventing integrations: no assumed API endpoints for Gnani or the billing software.
- [ASSUMPTION] Not a salesperson field app in Phase 1 (salespeople keep their current capture method).
- [ASSUMPTION] Not handling payments, collections, GST filing, or inventory management in Phase 1.

---

## B. User Workflows

Implementation status is tracked per workflow; see §E.0.

### B.0 Workflow 1 — AI-Powered Sales Document Entry (current build target)

**Scope [CONFIRMED — brief 2026-10-18]:** Salesperson's paper documentation → document upload → information extraction → employee review and confirmation → populate **our application's** order-entry interface.
**Explicitly excluded now:** WhatsApp, n8n, full Gnani voice agent, writing into the legacy Diamond software. The structure must allow voice commands to be added to this same workflow later.

#### B.0.1 Salesperson end-of-day documentation workflow [CONFIRMED — brief]
1. Salesperson visits multiple Kirana stores, recording products sold on paper.
2. At day end, returns to the distributor and hands the paper to the accountant.
3. **Today:** accountant manually types each store's items into Diamond Financial Accounting System.
4. **Target:** accountant uploads a photo/scan/PDF; the system extracts, the accountant reviews/corrects, confirms, and the system fills our order-entry rows (one order per retailer).

#### B.0.2 Seven provisional reference fields [CONFIRMED as provisional — NOT verified against real documents or Diamond]
No real salesperson document has been seen yet [OPEN-Q6]. These seven fields are the provisional extraction target and must remain easy to change:

| # | Field | Level | Notes |
|---|---|---|---|
| 1 | Retailer / Kirana store name | per retailer group | Identifies the store; maps later to Diamond `ID Code` (§C.2, hypothesis) |
| 2 | Product name / item description | per line | Raw text kept; maps later to Diamond `I Code` |
| 3 | Quantity sold | per line | Number as written |
| 4 | Unit of measurement | per line | cases / boxes / packets / pieces / other |
| 5 | Selling rate | per line | Only if written on the paper |
| 6 | Discount or scheme | per line (or group) | Only if written |
| 7 | Delivery date / special instructions | per retailer group | Only if written |

Every field value carries one of four **presence states** (D-013):
- `present` — clearly read value.
- `unclear` — something is written but cannot be read confidently (handwriting, smudge); the raw reading/alternatives are kept for the accountant.
- `missing` — expected but nothing written.
- `not_applicable` — field does not apply (e.g. no scheme offered).
The system **never invents** a value to fill a `missing` or `unclear` field.

These seven fields do not imply every value is typed into Diamond; some (rates, taxes) may later come from the item master or Diamond's own calculation (D-011).

#### B.0.3 Step-by-step flow
| # | Step | System behaviour | Errors / recovery |
|---|---|---|---|
| 1 | **Upload** photo/scan/PDF | Validate type (JPEG, PNG, WEBP, PDF) and size; store privately under a random ID; compute SHA-256; show document + status `uploaded` | Unsupported/oversized → rejected with reason. Same file already uploaded → warn and link to existing batch (duplicate prevention). |
| 2 | **Extract** | Status `extracting`; extractor returns structured JSON (schema-validated) of **retailer groups**, each with its own product rows | Extractor error / invalid output → status `extraction_failed` with reason; retry; manual entry remains available. Never partially fabricated. |
| 3 | **Validate & flag** | Deterministic rules mark each field/row/group with issues: missing qty, unclear product, uncertain unit, ambiguous retailer association, etc. | Issues shown; blocking issues prevent confirmation. |
| 4 | **Review & correct** | Side-by-side document + editable review table per retailer; accountant can edit any value, mark field not applicable, move a row to another retailer, split/merge groups, add/delete rows | Every edit recorded with `source=manual`. |
| 5 | **Conversational confirmation** | Agent panel states the proposed action in plain words (e.g. "I extracted 3 retailers and 14 product rows. Ready to populate 3 order-entry forms. Proceed?") with **Approve / Request correction / Cancel** | Approve is disabled while blocking issues exist; agent explains what blocks it. |
| 6 | **Populate** | On approval, backend creates **one draft order per retailer group** and fills order-entry rows; UI shows them in the Diamond-like form with provenance markers | Populating is idempotent: repeating approval for the same batch revision does not create duplicate orders. |
| 7 | **(Later)** Legacy hand-off | Not implemented; requires verified integration (D-004) | UI states clearly: "Not yet entered in Diamond." |

#### B.0.4 Multiple Kirana stores rule [CONFIRMED — brief]
- Extraction output is a list of **retailer groups**; each product row belongs to exactly one group.
- Products from different retailers are **never** placed in the same order.
- If the document does not make the retailer↔product relationship clear, the extractor must put those rows in an **unassigned** bucket (or mark the group association `unclear`), and confirmation is **blocked** until the accountant assigns every row to a retailer.
- Two groups with the same/similar retailer name are flagged as a possible duplicate store for the accountant to merge or keep separate (no automatic merge).

#### B.0.5 Assumptions caused by the missing original document [ASSUMPTION]
- Documents are handwritten or printed order slips, possibly mixing Hindi and English, possibly several stores per page or one page per store.
- Units may be abbreviated (`cs`, `bx`, `pkt`, `pcs`) or omitted.
- Rates/discounts are often absent on the paper.
- Each uploaded file belongs to one salesperson-day ("batch"). Multi-file batches are not supported in the first build.
These assumptions must be revisited as soon as real samples arrive.

#### B.0.6 Gap analysis: first-use-case brief vs. implementation (2026-10-18)
| # | Brief requirement | State before this step | Gap | Resolution |
|---|---|---|---|---|
| G1 | Fields must be verified against actual documents; layouts vary | Extraction schema fixed to 7 fields + free-text `document_notes` | Unexpected fields (e.g. salesperson, slip no., payment collected) have no structured place | **Deferred** until real/synthetic layouts show what is needed (OPEN-Q21). Notes remain the catch-all. |
| G2 | Each draft preserves its relationship to the source document | Draft stored `batchId` and `sourceRowId` only; drafts built from **demo data were not labelled as demo** on the order forms | Draft not self-describing; demo drafts could be mistaken for real | **Resolved 2026-10-18:** `OrderDraft.source` (`DraftSource`) + source line and DEMO badge on every order form |
| G3 | Traceability of reviewed data; errors traceable to source | Edit log stored a text summary only | Original extracted value vs corrected value not kept structurally | **Resolved 2026-10-18:** `Field.original`, edit-log `kind` + structured `change`, `OrderLine.corrections`, `headerCorrections`; UI shows "AI read: …" under corrected values |
| G4 | Investigate Diamond API / file import before integration | Not investigated | Unknown | **Investigated 2026-10-18:** no public documentation found (§E.8). Next: vendor contact from the app's start screen (OPEN-Q3) |
| G5 | Success criteria measurable (accuracy, grouping, corrections, time, duplicates) | No metrics, no scorer | Cannot evaluate | **Resolved 2026-10-18:** `batchMetrics` (corrections, review time, orders) shown after approval; offline scorer `src/eval/score.ts` + `npm run eval` (§J.0) |
| G6 | Recovery from extraction, validation **and storage** failures | Extraction/validation failures tested; storage/DB failures untested | Unverified | **Resolved 2026-10-18:** failure-injection tests; fixed stuck-extraction recovery (P-010) |
| G7 | Use synthetic documents initially | Demo fixture ignores the file and always returns one sample | Cannot run the workflow on different synthetic documents | **Resolved 2026-10-18:** 5 synthetic slips (`eval/synthetic`), `synthetic` provider, verified end to end in the browser |
| G8 | Prepare drafts for the next accounting step | On-screen Diamond-style forms only | No print/export | **Proposed, not built** (new feature; needs OPEN-Q3 answer on Diamond import format first) |

### B.1 Use Case A — Document-to-Order through Voice

| # | User intention | System response | Decisions / errors / recovery |
|---|---|---|---|
| 1 | Start a new order from a salesperson's document | Operator opens "New order"; empty form mirroring familiar billing layout is shown | — |
| 2 | Upload photo/scan/PDF | File stored in org-scoped storage; extraction job starts; progress shown | **Error:** unsupported type / too large / unreadable → clear message, allow re-upload or manual entry. Upload never blocks manual entry. |
| 3 | See what was extracted | Extracted retailer + line items shown with source snippet/crop per field and confidence | **Error:** extraction fails/partial → show what was found, flag rest as missing; operator continues manually. |
| 4 | Match to master data | Backend matches retailer & products to verified catalog; each field labeled *matched*, *uncertain (candidates)*, or *unmatched* | Never auto-select among multiple close candidates; present choices. |
| 5 | Talk to the agent ("change Parle-G to 10 cases", "add 5 Maggi 70g", "retailer is Sharma Stores Andheri") | Gnani transcribes; agent converts intent into proposed form changes; changes applied to form **as visible, reversible edits** with "AI changed" markers | **Error:** low-confidence transcription or ambiguous instruction → agent asks a clarifying question instead of guessing. Voice failure → text input fallback. |
| 6 | Review and resolve uncertainties | Uncertain/missing fields block validation and are listed in a "Needs your input" panel | Operator can edit any field manually at any time; manual edits override AI and are marked as user-set. |
| 7 | Validate | Backend runs business rules (§F); returns errors/warnings per field | Errors must be fixed; warnings can be acknowledged. |
| 8 | Save draft | Backend persists; UI shows **Saved (draft)** only after backend confirms | **Error:** save fails → state stays "Unsaved changes", retry offered, no false success. |
| 9 | Submit to billing software | Requires explicit operator confirmation; performed via approved integration route (§E.8); state becomes **Submitted** only on confirmed result | **Error:** integration failure → order stays Validated, error shown with retry; duplicate-submission guard (§F.7). |

### B.2 Use Case B — Modify Order through WhatsApp (Phase 2)

| # | User intention | System response | Decisions / errors / recovery |
|---|---|---|---|
| 1 | Send written instruction on WhatsApp | n8n receives message, forwards to backend with sender phone number | Unknown sender → polite rejection, logged. |
| 2 | — | Backend maps phone → employee → organization; checks authorization | Unauthorized → reject, no data leaked. |
| 3 | — | Agent identifies target order and interprets change | Ambiguous order (several matches) → reply asking which, listing minimal identifiers. |
| 4 | — | Backend validates change against §F rules | Consequential financial change (thresholds [OPEN]) → route for review/confirmation rather than apply. |
| 5 | Confirm (if required) | Employee replies to confirm | Timeout → change expires, user notified. |
| 6 | — | Change applied via same order-processing workflow as UI | — |
| 7 | Receive feedback | Reply states exactly what was changed, **only after backend confirms** | Failure → reply states it was *not* applied and why. |

---

## C. Design System

**Status: PARTIALLY DOCUMENTED from one photo of the legacy software (2026-10-18).**

Per the brief, the product must preserve the familiarity of the distributor's **existing billing interface**. This section records what can be verified from evidence. Source photo: `docs/reference/legacy-ui/01-purchase-bill-empty.webp` (a phone camera photo of an LG monitor; **empty form**, no data entered).

> ⚠️ **Evidence limits.** The photo was taken at an angle with a camera, so exact colors, pixel sizes, and fonts **cannot** be measured from it. No color hex values, font sizes, or spacing tokens are recorded below — only qualitative observations. Accurate tokens require a native screenshot (Windows `PrtScn` / Snipping Tool) [OPEN-Q2].

### C.1 Legacy application — verified facts [CONFIRMED from photo]
| Item | Observed |
|---|---|
| Product name (title bar) | **Diamond Financial Accounting System** |
| Platform | Windows desktop application (Windows taskbar visible). Classic Windows-style MDI window: child form *"Purchase Bill/Invoice (Purchase)"* opens inside the main window. |
| Company loaded | `BEHARI LAL MOHAN LAL` (status bar, "Company :") — pilot distributor |
| Financial year | `Year :01/04/2026 - 31/03/2027` (Indian April–March FY) |
| System date shown | `Sat, Oct 17, 2026` |
| Date format | `DD/MM/YYYY` (Voucher Date `17/10/2026`) |
| Currency format | Two decimals, e.g. `0.00`, right-aligned; no currency symbol shown |
| Keyboard indicators | Status bar shows `Num On`, `Caps On`, `OVR` → keyboard-heavy data entry; overwrite mode exists |
| Menu bar | System · Transactions · Setup · Print · Display · Utilities · Phone Dir |
| Toolbar (left→right) | Cash Voucher · Journal Voucher · **Sale/Invoice** · Generate E-Invoice · **Purchase/Bill** (active in photo) · Accounts Setup · Display Ledger · Trial Balances · Display Accounts · Items Setup · Sch./Disp Report · Stock · Quit |

**Important observation:** The photographed screen is the **Purchase** bill (goods the distributor *buys*). The salesperson → Kirana store order in this product's use case is most likely entered on the **Sale/Invoice** screen, which has not been seen. The fields below are documented as observed on the Purchase screen; whether Sale/Invoice is identical is **[OPEN-Q15]**.

### C.2 Purchase Bill/Invoice screen — field inventory [CONFIRMED labels; roles are HYPOTHESES]
Layout is three zones: **header** (top), **line-item grid** (middle), **totals and actions** (bottom).

**C.2.1 Header**
| Label (exact) | Control | Observed value | Likely meaning / role [HYPOTHESIS] |
|---|---|---|---|
| Voucher Date | text/date | `17/10/2026` (defaults to today) | Date of entry |
| Voucher No. | numeric | `0` | Auto-numbered on save |
| ID Code | text + wide adjacent display box | empty | **Party (supplier/retailer) account code**; the wide box probably shows the party name after lookup |
| Bill Date | date | ` / / ` | Date printed on the party's bill |
| Bill No. | text | empty | Party's bill/invoice number (in a Sale screen, likely the salesperson's order/slip reference) |
| Purchase Type | dropdown | `SGST` | GST treatment: intra-state (CGST+SGST) vs inter-state (IGST) |
| Cash Detail | button | — | Opens cash/payment details |
| More Detail | button | — | Opens extra header fields (unknown) |

**C.2.2 Line-item grid** (columns left→right; grid scrolls horizontally, so more columns may exist off-screen, e.g. an SGST column)
| Column (exact) | Likely meaning [HYPOTHESIS] | Likely entered by operator vs computed |
|---|---|---|
| S.No. | Line number | Auto |
| I Code | Item code from Items Setup | **Entered** (or via item lookup) |
| Item Name | Item description | Auto-filled from I Code, or searched |
| Qnty | Quantity | **Entered** — key value from salesperson's slip |
| Net Rate | Rate after scheme/discount (or tax-inclusive rate) | Computed? |
| Rate | Unit rate | Auto from item master, editable? |
| Sc% | Scheme percent | **Entered** when a scheme applies |
| Sch Amt | Scheme amount | Computed from Sc% |
| Dsc % | Discount percent | **Entered** when applicable |
| Discount | Discount amount | Computed from Dsc % |
| Add/Less | Manual per-line adjustment | Entered (rare) |
| Amount | Line amount | Computed |
| Purchase Type | Per-line dropdown, value truncated as `PURC FRE…` | Unknown — possibly free-goods or tax category flag |
| Tax Amt | Total tax on line | Computed |
| CGST | Central GST amount | Computed |
| IGST | Integrated GST amount | Computed |
| CESS Amt | Cess amount | Computed |

Unit of measure is **not visible** as a column. Whether `Qnty` is in pieces, boxes, or cases (and how the item master defines it) is **[OPEN-Q16]**.

**C.2.3 Footer — narration, totals and actions**
| Label (exact) | Control | Likely meaning [HYPOTHESIS] |
|---|---|---|
| More Narration | text | Free-text remarks |
| Other Expenses | button | Extra charges (freight etc.) → feeds `Oth Exp` |
| Vat Type | dropdown, `Local Purch…` (truncated) | Local vs inter-state; legacy "VAT" naming |
| Sch.Amt. | total | Sum of scheme amounts |
| Dsc Amt | total | Sum of discounts |
| SGST AMT · CGST AMT · IGST AMT · CESS. Amt | totals | Tax totals |
| Total Amt | total | Sum before other expenses / rounding |
| Oth Exp | total | Other expenses |
| Round off | total | Rounding to whole rupee |
| G.Amt | total | **Grand amount** (bill total) |
| Buttons | Search · Close · Ok · Cancel · Add New · Edit · Delete · Next · Previous · Top · Bottom | `Ok` likely saves; Add New/Edit/Delete/navigation are record controls. Several appear disabled (greyed) in the empty state. |

### C.3 What the operator actually types from a salesperson's slip [HYPOTHESIS — to confirm by watching an operator]
Minimum per order: **party (ID Code)**, **date**, optional **bill/slip no.**, and per line: **item (I Code or name)**, **Qnty**, and when applicable **Sc%** / **Dsc %**. Rates, taxes, and totals are probably calculated by the software from the item master and GST settings. This is exactly the data our extraction + voice agent must produce (see §F).

### C.4 Visual language — qualitative only [CONFIRMED from photo, not measurable]
- Classic Windows desktop look: light grey form surfaces, sunken white input boxes, raised grey push buttons, grey grid lines, dark teal MDI background.
- Field labels in **bold blue** text, positioned to the left of their inputs (header) or above (grid column headers in black).
- Dense, data-first layout: many columns, small text, no whitespace-heavy design.
- Totals right-aligned in a column block at bottom-right; grand total (`G.Amt`) last.
- Disabled buttons shown greyed out.
- Fonts: system sans-serif; exact family unknown.

**Implication for our UI (see D-005, D-010):** mirror the three-zone layout, the exact labels (`ID Code`, `I Code`, `Qnty`, `Sc%`, `Dsc %`, `G.Amt`, …), column order, DD/MM/YYYY dates and 2-decimal amounts, and keep it dense and keyboard-first. Use our own accessible styling (contrast, focus states) rather than copying 1990s-era visuals pixel for pixel. Concrete tokens will be defined in code once a native screenshot is available and recorded here.

### C.4.1 Still needed
1. Native screenshots (not phone photos) of the **Sale/Invoice** screen: empty, filled with a real order, item lookup popup, party lookup popup, and a saved invoice.
2. The full set of grid columns (scroll right).
3. Tab/Enter order of fields and the keys operators use to pick items/parties.

### C.5 Principles that are confirmed regardless of tokens [CONFIRMED — brief]
- Mirror the existing field order, labels, and terminology of the legacy order-entry screen.
- AI assistance is layered onto the familiar form (populated fields, added rows, highlights) rather than replacing it with a chat-only UI.
- Every field must visibly communicate its provenance and state (see §D.1).
- Manual editing is always available.

### C.6 Accessibility requirements [ASSUMPTION — standard baseline, pending confirmation]
- Target WCAG 2.2 AA.
- Status must never be conveyed by color alone (icon + text label for AI-filled / uncertain / user-edited).
- Full keyboard operability, preserving legacy tab order where documented.
- Voice is optional; every voice action has a keyboard/mouse equivalent.
- Live regions announce agent responses and validation results to screen readers.

### C.7 Responsive behavior [ASSUMPTION]
Primary target is desktop office workstations. Tablet support is secondary. Mobile is out of scope for Phase 1 operator UI.

---

## D. Interaction Specifications

Status per item: Workflow 1 parts of D.1–D.3, D.6–D.9 are **[IMPLEMENTED & VERIFIED locally]** as described in §E.0; voice (D.4) and agent-driven form edits (D.5) are **[NOT IMPLEMENTED]**. Visual treatment uses our own tokens (`src/app/globals.css`), not measured Diamond tokens.

### D.1 Field provenance & state model
Each form field and line item carries:

| Attribute | Values |
|---|---|
| `source` | `extracted` (from document) · `voice` / `chat` (agent action) · `manual` (operator typed) · `system` (derived, e.g. price from master) |
| `match_status` | `matched` · `uncertain` (has candidates) · `unmatched` · `n/a` |
| `confidence` | numeric, shown as a coarse label (high / review / low), never as false precision |
| `needs_input` | boolean — blocks validation |

Display rules:
- AI-set values are marked distinctly from user-set values.
- The most recent agent change is highlighted and has a one-click **undo**.
- A change history panel lists "What the AI changed" (field, old → new, source, time).

### D.2 Document upload
- Accepts images (JPEG/PNG/HEIC [OPEN]) and PDF. Size limit [OPEN].
- Original document stays viewable side-by-side with the form; clicking a field highlights its source region when available.
- Multiple pages / multiple documents per order [OPEN].

### D.3 Extraction
- Asynchronous, with progress state: `uploading → extracting → matching → ready` or `failed`.
- Output is structured (retailer, date, line items: raw text, product guess, qty, unit, free goods, rate, discount if present).
- Raw extracted text is retained alongside normalized values for audit.

### D.4 Voice interaction (Gnani)
- Push-to-talk (default) [ASSUMPTION — reduces accidental capture in noisy offices]; continuous mode [OPEN].
- Live transcript displayed before execution; agent restates interpreted change for consequential actions.
- Languages: Hindi, English, Hinglish, and regional languages per pilot [OPEN-Q5] — subject to Gnani's verified language support.
- Agent replies in text always; spoken (TTS) reply optional [OPEN, depends on Gnani capabilities].
- Fallback: if Gnani unavailable, text chat continues to work.
- **Implemented 2026-10-19 (§E.13):** push-to-talk (click to start, click to stop, auto-stop at 25 s), transcript shown before anything changes, request-worded confirmation for every change, typed fallback. Spoken replies (TTS) and continuous listening are not built.

### D.5 Form population by agent
- The agent never writes directly to the database. It emits **structured proposed operations** (e.g., `set_field`, `add_line`, `update_line`, `remove_line`, `select_retailer`) that the backend validates and the UI applies.
- Removal of lines and changes to price/discount require explicit confirmation [ASSUMPTION — see §F.9].

### D.6 Manual editing
- Every field editable at any time. Manual edit sets `source=manual` and the agent must not overwrite manual values without asking.

### D.7 Validation & review
- Validation is server-side authoritative; client-side checks are convenience only.
- "Needs your input" panel lists all blocking issues with jump links.

### D.8 Order lifecycle states (displayed prominently)
`Draft (unsaved)` → `Draft (saved)` → `Validated` → `Submitted` → (`Failed submission` → retry) · plus `Cancelled`.
A state badge is shown only after backend confirmation of that state.

### D.9 Error states
| Error | Behaviour |
|---|---|
| Network loss | Keep local edits, show offline banner, block submit |
| Extraction failure | Manual entry continues; retry extraction |
| Voice/STT failure | Text fallback; show reason |
| Validation failure | Field-level errors, no state change |
| Integration failure | Order remains `Validated`; retry; never shown as submitted |
| Session/auth expiry | Preserve draft; re-auth then resume |

---

## E. System Architecture

Technology choices marked accepted come directly from the brief (see D-002). Only what §E.0 lists is implemented.

### E.0 Implementation status — Workflow 1 (verified 2026-10-18)

**Run locally:** `npm install`, then `npm run dev` (port 3000; `.claude/launch.json` uses 3100). Tests: `npm test`. Typecheck: `npm run typecheck`.
Extraction provider is chosen by `EXTRACTION_PROVIDER` (see `.env.example`); **default is `disabled`** (D-017). On the developer machine a git-ignored `.env.local` sets `fixture` (demo mode).

| Step (brief §7) | Status | Where |
|---|---|---|
| 1. Document upload | **Implemented & verified** (UI + HTTP): JPEG/PNG/WEBP ≤ 5 MB, PDF ≤ 20 MB; type detected from file bytes, not name | `src/app/page.tsx`, `POST /api/batches`, `BatchService.upload` |
| 2. Secure document storage | **Implemented for local dev only (D-012)**: random-UUID file names, `0600` files in `0700` dir under git-ignored `.data/`, never in `/public`, served only via `GET /api/batches/:id/document` with `no-store`, `nosniff`. **No authentication yet** — not production-safe. | `src/server/adapters/local.ts` |
| 3. Structured extraction | **Implemented**: `Extractor` port; `ClaudeExtractor` (`claude-opus-5-5`, vision/PDF, zod-validated structured output, server-side refusal fallback `"default"`). **Real Claude extraction NOT yet run** (no credentials). `FixtureExtractor` = labelled demo data. Runs in background after upload (`after()`), UI polls. | `src/server/extractors/*`, `src/domain/extraction.ts` |
| 4. Validation & uncertainty | **Implemented & unit-tested**: presence states (D-013), blocking vs warning rules | `src/domain/validation.ts` |
| 5. Review & correction | **Implemented & verified in browser**: edit any field, mark missing/N/A, move row between retailers, add/delete rows and retailers; every edit audited with revision | `src/components/review.tsx`, `src/domain/review.ts` |
| 6. Explicit confirmation | **Implemented & verified**: deterministic assistant message (D-016) with Approve / Request correction / Cancel; Approve disabled while blocking issues exist; approval bound to the reviewed revision | `AgentPanel`, `src/domain/orders.ts` |
| 7. Populate order-entry rows | **Implemented & verified**: one draft order per retailer, rendered in Diamond's three-zone layout with Diamond labels; banner states "not entered in Diamond"; I Code / ID Code shown as "not matched" | `buildOrderDrafts`, `OrderForms` |
| 8. Tests | **184 passing** (v1.1 adds `review-fixes.test.ts`; v1.2 adds `confirm-dialog.test.tsx`) (v1.0 adds backend, voice and HTTP/auth suites) (see §J.1.1, §J.0; 22 Gemini adapter tests with a fake client, no network); UI tests run in jsdom (`// @vitest-environment jsdom`) | `src/domain/domain.test.ts`, `src/server/service.test.ts` |

**Added in v0.6 (verified 2026-10-18):** draft traceability (source document, revision, provider, demo flag, original AI readings), per-batch metrics, retry for stuck extractions, storage/DB failure tests, synthetic document set + `synthetic` provider, accuracy scorer and `npm run eval`. End-to-end browser run on synthetic slips s02 (3 stores → 3 drafts), s03 (unassigned row blocked approval until assigned) and s04 (illegible quantity + missing unit corrected, drafts show "AI read" notes).

**Explicitly not implemented:** authentication/organizations, Supabase adapters, product/retailer master matching (I Code / ID Code), editing orders after population, re-population after changes, Diamond hand-off (D-004), voice (Gnani), WhatsApp/n8n, image down-scaling for photos > 5 MB, multi-file batches.

**Code layout:** `src/domain` (pure rules, no I/O) → `src/server` (ports, adapters, `BatchService`, error→HTTP mapping) → `src/app/api` (thin route handlers) → `src/app`, `src/components` (UI). Future voice/LLM commands must call the same `ReviewOp` whitelist and `ProposedAction`, not write data directly.

### E.1 High-level components
```
┌────────────── Next.js (TypeScript) web app ───────────────┐
│ Order form (legacy-familiar) │ Document viewer │ Agent    │
│ Provenance/uncertainty UI    │ Upload          │ panel    │
└───────────────┬───────────────────────────────┬───────────┘
                │ server actions / API routes   │ audio
                ▼                               ▼
┌──────────── Backend (Next.js server / route handlers) ─────┐
│ Auth & org context │ Order service │ Validation engine     │
│ Matching service   │ Extraction orchestrator │ Agent orchestrator │
│ Integration adapter (billing software) │ Audit log         │
└───────┬───────────────┬──────────────────┬─────────────────┘
        ▼               ▼                  ▼
   Supabase         Gnani API          LLM / vision model
 (Postgres, Auth,   (voice; per         (extraction + intent;
  Storage, RLS)      verified docs)      provider [OPEN])
        ▲
        │ (Phase 2)
   n8n ⇄ WhatsApp
```

### E.2 Frontend responsibilities
- Render legacy-familiar order form; field provenance and state; document viewer; agent conversation panel; audio capture.
- Apply backend-validated operations; never treat optimistic UI as saved.

### E.3 Backend services
- **Order service:** CRUD for order drafts, state transitions, idempotency.
- **Validation engine:** deterministic rules from §F.
- **Matching service:** retailer and product resolution against master data (§F.1–F.3).
- **Extraction orchestrator:** sends document to extraction model, normalizes output.
- **Agent orchestrator:** converts transcripts/text into structured operations using tool-calling; enforces that only whitelisted operations exist.
- **Integration adapter:** pluggable interface for the billing software route chosen in D-004.
- **Audit log:** append-only record of every change (who/what/source/before/after).

### E.4 Database entities (proposed) [ASSUMPTION]
| Entity | Key fields (indicative) |
|---|---|
| `organizations` | id, name, settings |
| `memberships` | user_id, organization_id, role |
| `employees` | id, org_id, name, phone (for WhatsApp), status |
| `retailers` | id, org_id, name, aliases[], address, area, GSTIN?, external_code (billing software id) |
| `products` | id, org_id, name, brand, variant/pack size, aliases[], HSN?, external_code |
| `product_units` | product_id, unit (piece/box/case/…), conversion_to_base, is_default |
| `price_lists` / `product_prices` | product_id, unit, rate, effective_from, retailer/segment scope [OPEN] |
| `documents` | id, org_id, storage_path, uploaded_by, status, raw_extraction (jsonb) |
| `orders` | id, org_id, retailer_id, status, source_document_id, created_by, external_ref, idempotency_key, version |
| `order_lines` | id, order_id, product_id, raw_text, qty, unit, rate, scheme_pct, scheme_amt, discount_pct, discount_amt, add_less, line_type (legacy per-line "Purchase Type" — meaning [OPEN]), cgst, sgst, igst, cess, source, match_status, confidence |
| `orders` (legacy-mapped header fields) | voucher_date, bill_no (slip ref), bill_date, gst_type (SGST/IGST), vat_type, narration, other_expenses, round_off, grand_total, external_ref (= legacy Voucher No.) |
| `order_events` | id, order_id, actor (user/agent/system), source, op, before, after, ts |
| `agent_sessions` / `agent_messages` | conversation transcripts and resulting operations |
| `integration_jobs` | order_id, target, status, request, response, attempts |

### E.5 AI orchestration
- LLM receives current form state + master-data candidates + user utterance; responds via tool calls limited to the operation whitelist (§D.5).
- Backend validates each operation (existence of product/retailer IDs within org, unit validity, rules) before applying.
- Model provider and model selection are [OPEN-Q7]. If Claude is used, prefer current Claude models with structured tool use.

### E.6 Gnani integration [verified from docs 2026-10-19 — see §E.12 item 5 and §E.13]
- Intended role: speech-to-text (and possibly TTS / voice-agent features) for Indian languages.
- Endpoint, auth, formats, languages and errors were verified from docs.gnani.ai on 2026-10-19 (§E.12 item 5). Pricing, limits and data retention are still open (OPEN-Q28…Q31).
- Integration must be server-mediated (API keys never exposed to browser) unless Gnani documents a supported client-token flow.

### E.7 Document extraction
- Proposed: vision-capable LLM producing structured JSON, followed by deterministic matching (D-007, proposed). Alternative OCR services remain under consideration.

#### E.7.1 Extraction adapter as implemented (verified by code inspection 2026-10-18)
| Piece | File | Role |
|---|---|---|
| Port | `src/server/ports.ts` → `Extractor` | `extract({ bytes, mimeType }) → ExtractionOutput`; exposes `provider`, `model`, `demo` |
| Output contract | `src/domain/extraction.ts` → `ExtractionOutputSchema` (zod) | `{ is_sales_document: boolean, retailer_groups: [{ retailer_name, delivery_date_or_instructions, rows: [{ product_name, quantity, unit, selling_rate, discount_or_scheme }] }], unassigned_rows: [row], document_notes: string[] }`; every field is `{ status: present\|unclear\|missing\|not_applicable, value: string\|null, raw: string\|null }`. Values stay strings; the domain parses numbers/units (`toReviewState`). |
| Provider selection | `src/server/container.ts` → `createExtractor` | `EXTRACTION_PROVIDER` env: `disabled` (**default when unset or empty**, D-017), `fixture`, or `claude`. Unknown value → startup error. |
| Disabled adapter | `src/server/extractors/disabled.ts` | No network, no data sent; every extraction fails with "Automatic extraction is turned off…" so the accountant uses manual entry. |
| Real adapter | `src/server/extractors/claude.ts` | Anthropic SDK `client.beta.messages.parse`, model `claude-opus-5-5`, `max_tokens: 16000`, `effort: "high"` (thinking always on for this model), structured output via `betaZodOutputFormat`, beta `server-side-fallback-2026-07-01` with `fallbacks: "default"` (a policy decline may be re-run on a server-chosen fallback model, billed at that model's rates). Sends the whole file base64-encoded: images as `image` blocks, PDFs as `document` blocks. Re-validates output with zod; maps auth/rate-limit/bad-request/missing-credential errors to `ExtractionError`. SDK default retries (2) apply to 408/409/429/5xx and connection errors. |
| Demo adapter | `src/server/extractors/fixture.ts` | Returns fixed sample data **without reading the file**; batches flagged `demo: true` and labelled in UI. No network. |
| Orchestration | `src/server/service.ts` → `runExtraction` | Reads stored bytes → extractor → `toReviewState` → validation. Triggered once after upload (`after()`) and only again via the manual "Retry extraction" button. |

**Runtime state (verified 2026-10-18):** `.env.local` sets `EXTRACTION_PROVIDER=fixture`; every extraction ever run used the fixture (`.data/db.json`: provider `fixture`, `demo: true`). No Anthropic credentials exist on this machine (no `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/profile, `ant` CLI not installed). `ANTHROPIC_BASE_URL` is set in the shell environment to `api.anthropic.com` (inherited by the dev server; the SDK honours it). **Conclusion: the integration is real code but has never been called; runtime is mocked.**

Changing providers later means adding one class implementing `Extractor` and one branch in `createExtractor`; the domain, review UI, validation and tests depend only on `ExtractionOutputSchema`.

**Exact provider contract (re-verified 2026-10-18, `src/server/ports.ts`):**
```ts
interface ExtractorInput { bytes: Uint8Array; mimeType: "image/jpeg" | "image/png" | "image/webp" | "application/pdf" }
interface Extractor {
  readonly provider: string;      // stored on the batch and on every draft
  readonly model: string | null;  // stored likewise; null for non-model providers
  readonly demo: boolean;         // true = output not read from the document (UI shows DEMO)
  extract(input: ExtractorInput): Promise<ExtractionOutput>; // must satisfy ExtractionOutputSchema
}
// Expected failures: throw ExtractionError(message) — the message is shown to the employee.
// Any other thrown error is logged and replaced by a generic message.
```
Registered providers: `disabled` (default), `fixture` (demo), `synthetic` (test slips only), `gemini` (real, paid on billed projects — **prepared, never run**, chosen provider per D-019), `claude` (real, paid — never run; kept as an alternative). Both LLM adapters share the same instructions (`src/server/extractors/prompt.ts`).
Input guarantees from upload: type verified from file bytes; ≤ 5 MB images, ≤ 20 MB PDFs; one file per call.

**Missing configuration before any real extraction (none of this exists yet):**
1. Provider decision (D-014) and written approval to send documents to it.
2. Credentials: an API key for a dedicated project/workspace, stored only in the server environment (never in the repo or browser).
3. Spend controls on the provider account (limit/alerts) — verify what each provider's console offers.
4. Data-handling settings: confirm retention and training terms for the chosen account type (§E.7.2); zero-retention options if required.
5. Model and cost parameters reviewed: model ID, `max_tokens`, effort/reasoning level, refusal-fallback behaviour.
6. Usage logging per batch (`response.usage`) — not built.
7. Image downscaling for photos > 5 MB (P-005) — not built.
8. For a non-Claude provider: a new adapter + SDK dependency (the Claude adapter is the only one written).
- Must handle handwritten notes, printed order sheets, and mixed Hindi/English [ASSUMPTION — confirm with real samples, OPEN-Q6].

### E.7.2 Extraction provider comparison (researched 2026-10-18; **decision made 2026-10-19: Gemini, D-019**)
Requirements that matter most for our slips: handwriting, **Hindi/Devanagari + English mix**, grouping rows by store (reasoning, not just OCR), structured output, privacy, cost per slip, integration effort.

| Provider / product | Type | Handwriting + Hindi | Structured, grouped output | Price (official page, 2026-10-18) | Privacy (official statement) | Integration effort |
|---|---|---|---|---|---|---|
| Anthropic Claude API — Opus 5.5 / Sonnet 5.5 / Haiku 5.5 | Multimodal LLM | Image + PDF input (vision docs). Hindi handwriting accuracy **unmeasured** | JSON-schema structured output; can group by store | Per 1M tokens in/out: Opus 5.5 $4/$20 · Sonnet 5.5 $2/$10 · Haiku 5.5 $0.10/$0.50 (≤100k prompt) | "By default, we will not use your inputs or outputs from our commercial products… to train our models" (privacy center, 19 Aug 2026). Retention period: verify | **Lowest** — adapter already written and tested against the schema (never called) |
| OpenAI API — gpt-6-astra / gpt-6.1-sol / gpt-6-luna | Multimodal LLM (vision/structured output per model: **verify in docs**) | Unmeasured | Expected (verify) | Per 1M tokens in/out (standard, short context): astra $10/$50 · 6.1-sol $2/$10 · luna $0.10/$0.50. Data-residency endpoints +10% | "data sent to the OpenAI API is not used to train or improve OpenAI models (unless you explicitly opt in)"; abuse-monitoring logs exist — verify retention | Medium — new adapter + SDK |
| Google Gemini API — Gemini 4 Argon / 3.8 Flash | Multimodal LLM (vision/structured output: **verify**) | Unmeasured | Expected (verify) | Per 1M in/out: 4 Argon $2/$10 until 30 Nov 2026, then **$4/$20**; 3.8 Flash $0.75/$3.75 until 31 Dec 2026, then **$1.50/$7.50**. Batch/Flex half price | Paid tier: "Content not used to improve our products". **Free tier: content IS used to improve products — never use the free tier for real slips** | Medium — new adapter + SDK |
| Google Cloud Document AI — Enterprise OCR | OCR service | **Hindi handwriting officially supported** (processor language table) | Text + layout only; grouping must be our code or an LLM step. Generative extraction officially English-only | $1.50 per 1,000 pages (1k–5M), first 1,000 free; Form/Custom extractor $30 per 1,000 | Cloud data terms — verify | High — OCR + our own grouping logic or a second LLM call |
| Azure AI Document Intelligence — Read | OCR service | Printed Hindi supported; **handwriting languages exclude Hindi** | Text/layout; grouping is ours | Read $1.50 per 1,000 pages; prebuilt $10; custom/generative extraction $30 per 1,000 | Verify | High |
| AWS Textract | OCR service | **Not suitable:** Hindi not supported; handwriting English only (FAQ) | Forms/tables/queries | DetectDocumentText $0.0015/page; tables $0.015; forms $0.05 (US West example; Mumbai price: verify) | Verify | High — and fails the language requirement |

Sources (all official, read 2026-10-18): platform.claude.com/docs/en/about-claude/pricing, privacy.claude.com (model training article), developers.openai.com/api/docs/pricing and /guides/your-data, ai.google.dev/gemini-api/docs/pricing, cloud.google.com/products/document-ai/pricing and processor language list, azure.microsoft.com pricing for Document Intelligence and learn.microsoft.com OCR language support, aws.amazon.com/textract/pricing and FAQs.

**Cost per slip cannot be compared fairly from price tables alone:** each LLM tokenises images differently and bills reasoning tokens as output. The only reliable comparison is to run the same synthetic set through each candidate and record `usage` and accuracy.

**Recommendation (pending approval):**
1. Exclude Textract and Azure (no Hindi handwriting). Keep Document AI OCR as a fallback idea only (it needs separate grouping logic).
2. Run one controlled evaluation on the 5 **synthetic** slips with 2 LLM candidates: Claude (adapter exists; start with Sonnet 5.5, compare Opus 5.5 if accuracy is short) and one non-Anthropic model (e.g. Gemini 3.8 Flash paid tier) for an independent baseline. Upper bound for Claude Opus 5.5 at current settings: 5 slips × ≤ $0.35 ≈ **≤ $1.75**; typical cost lower — to be measured.
3. Decide on measured accuracy (zero wrong-store rows is the hard requirement), cost per slip and privacy terms, then test sanitized real slips (§I.2).

### E.7.3 Gemini adapter (prepared 2026-10-19; NOT active)
**File:** `src/server/extractors/gemini.ts` (imports `server-only`; build fails if any client component imports it). Selected only by `EXTRACTION_PROVIDER=gemini`.

**Recommended model: `gemini-3.8-flash`** (override with `GEMINI_MODEL`, e.g. `gemini-4-argon`). Verified from official Google docs on 2026-10-19:
| Item | `gemini-3.8-flash` (recommended) | `gemini-4-argon` (escalation option) | Source |
|---|---|---|---|
| Status | Stable, updated Sept 2026 | Stable, updated Oct 2026 | ai.google.dev/gemini-api/docs/models/… |
| Inputs | Text, image, video, audio, **PDF** | same | model pages |
| Structured outputs | Supported | Supported | model pages |
| Thinking levels | low, medium, high ("minimal" errors) | low, medium, high | model pages |
| Price per 1M tokens in/out (paid, standard) | $0.75 / $3.75 until 31 Dec 2026, then **$1.50 / $7.50**; thinking tokens billed as output | $2 / $10 until 30 Nov 2026, then **$4 / $20**; not on free tier | gemini-api/docs/pricing (read 2026-10-18) |
| Image input cost | 258 tokens per 768×768 tile (≤384 px: 258); PDF: 258 tokens per page | same | image-understanding, document-processing docs |
| Size limits | inline request ≤ 20 MB total; PDF ≤ 50 MB / 1000 pages | same | same |
| Image formats | PNG, JPEG, WEBP, HEIC, HEIF | same | image-understanding |
| Rate limits | per **project** (not per key), RPM/TPM/RPD; Free tier vs Tier 1 (billing linked, $250 cap, $10 spend per 10 min) and higher tiers; exact limits shown in AI Studio | same | gemini-api/docs/rate-limits |

Why Flash first: much cheaper, has every capability we need; escalate to Argon only if measured accuracy on synthetic slips is short (decided by `npm run eval`, not by assumption).

**Data handling (Gemini API Additional Terms, effective 23 Mar 2026):**
- **Unpaid quota** (no billing on the key's Cloud project, incl. AI Studio free usage): Google uses prompts *and files* to improve its products and **human reviewers may read them**; Google says not to submit sensitive, confidential or personal information. → **Never send real slips through an unpaid key.**
- **Paid quota:** prompts/files/responses are not used to improve products; processed under the Data Processing Addendum; **logged for a limited period for abuse detection**; may be stored transiently or cached in any country.
- Adapter sets `store: false` (Interactions API: "whether to store the response and request for later retrieval") and sends files **inline** (no Files API upload that would keep a copy).

**Request (official Interactions API shape, verified in docs and SDK `@google/genai` 2.30.0 types):** `client.interactions.create({ model, system_instruction, input: [text, {type: "image"|"document", data: base64, mime_type}], response_format: {type: "text", mime_type: "application/json", schema}, generation_config: {thinking_level: "medium", max_output_tokens: 16000}, store: false })` → `status`, `output_text`.
Note: Google's current docs show only the Interactions API for structured output (not `generateContent`); the SDK is new — pin the version and re-verify on upgrades.

**Usage capture (v0.9):** after each request the adapter keeps `lastUsage` (input, output, thinking, total tokens from the Interactions `usage` field), recorded even when the output is later rejected, because those tokens are billed.

**Safety behaviour (all covered by tests with a fake client):** missing key → clear error, no client created; model id validated; files whose base64 exceeds the inline limit refused before any call; output must be JSON **and** pass `ExtractionOutputSchema` (anything else rejected, never repaired); `incomplete`/`budget_exceeded`/`failed` statuses rejected; HTTP 401/403/429/400/5xx and network errors mapped to safe messages; the key is redacted from every message and log line. JSON schema sent to Gemini (`GEMINI_RESPONSE_SCHEMA`) is checked against the domain schema field-for-field and uses only documented schema features.

### E.8 Billing software integration [OPEN-Q1, OPEN-Q3]
Candidate routes, to be chosen only after verification:
1. Official API of the billing software.
2. Supported import format (e.g., XML/CSV/Excel voucher import).
3. Export file the operator imports manually (lowest-risk interim route).
4. Database-level or UI-automation integration — **only** if supported/sanctioned; high risk.

Until verified, the system's terminal state is a validated draft plus an export the operator can use.

**Investigation 2026-10-18 (G4):** Web searches for "Diamond Financial Accounting System" found **no public vendor site, documentation, API, or import format**. Results were unrelated diamond-industry accounting products and other FMCG billing packages; none matched the product in the photo. Evidence available: the app's start screen (photo, §C) shows a panel labelled Version / Author / Email / Phone, i.e. vendor contact details exist inside the software. The toolbar shows *Generate E-Invoice*, so it already exchanges data with the GST e-invoice system (format unknown).
**Status: integration route unknown.** Nothing in this application claims or attempts Diamond entry. **Next diagnostic step:** read the vendor contact from that panel (or Help/About) and ask (1) whether vouchers can be imported (Excel/CSV/XML) and in which format, (2) whether an API exists, (3) which database engine stores the data and whether reading/writing it is supported. Until then G8 (export) stays unbuilt to avoid inventing a format.

### E.9 Authorization
- Supabase Auth for users; all tables carry `org_id`; Postgres Row Level Security enforces org isolation.
- Roles [ASSUMPTION]: `admin` (manage users/master data), `operator` (create/edit/submit orders), `viewer`. Submission permission configurable.
- Server uses service role only inside trusted backend code; never in the browser.

### E.10 Future n8n integration (Phase 2)
- n8n handles WhatsApp transport and routing only; business logic, authorization, and validation remain in the backend.
- n8n calls a signed/authenticated backend webhook; backend responds with the confirmed result text n8n sends back.
- WhatsApp provider (Meta Cloud API vs. BSP) [OPEN].

### E.12 Backend architecture — backend-first phase (proposed and **implemented 2026-10-19**, D-020…D-025)
**Strategy (D-020):** build and verify the backend first; the frontend is redesigned later. The existing review UI keeps working but receives no new features.

**1. Existing architecture reused:** pure domain (`src/domain`: extraction schema, presence states, validation, review ops, batch state machine, order drafting) · ports/adapters (`src/server`: storage, repository, extractors incl. Gemini) · thin Next.js route handlers · local JSON repository (D-012; no Supabase project exists, so no second database is introduced) · idempotent approval and revision checks (D-015).

**2. Service boundaries and data flow**
```
Upload ─► DocumentStorage ─► Extractor (Gemini | offline) ─► ExtractionRecord (immutable)
                                                         └─► ReviewState (corrected values, revisioned)
Manual edit (IDs) ───────────────┐
Voice: audio ─► SpeechToText (Gnani | mock) ─► transcript ─► CommandInterpreter (rules | Gemini)
                                                         ─► structured action (names, no IDs)
                                 ▼
                ActionService: validate (allowlist, schema) ─► resolve targets (deterministic)
                  ─► preview (dry-run on a copy) ─► proposal | clarification_required | validation_error
                  ─► confirm/apply (revision check, idempotent) ─► ReviewState + AuditEvent (one atomic write)
Approve (explicit) ─► one DraftOrder per retailer (existing) ─► AuditEvent
```
Speech recognition and LLM interpretation never touch storage; only `ActionService` mutates, and only through the review-op allowlist.

**3. API contracts** (all JSON responses: `{ ok: true, data }` or `{ ok: false, error: { code, message, details?, fieldErrors? } }`; clarification is a *successful* response with `data.status = "clarification_required"`).
| Purpose | Endpoint |
|---|---|
| Upload source document | `POST /api/batches` (multipart `file`) → `{ batchId }`; extraction runs in background |
| Batch state, issues, proposed approval, drafts, metrics | `GET /api/batches/:id` (`batch.status` is the job state: uploaded / extracting / extraction_failed / in_review / populated / cancelled) |
| Raw extraction result (immutable) | `GET /api/batches/:id/extraction` |
| Retry extraction / manual entry / cancel | `POST /api/batches/:id/extract` · `/manual` · `/cancel` |
| Manual correction by IDs | `POST /api/batches/:id/edits` `{ op, expectedRevision, requestId? }` → field edits applied (`status: "applied"`, `replayed`); destructive ops (delete/move line, remove retailer) → `status: "proposal_created"` (confirm via proposals endpoint); same `requestId` + different op → 409 `IDEMPOTENCY_KEY_REUSED` |
| Preview a structured action (manual or voice) | `POST /api/batches/:id/actions/preview` `{ action, via }` → proposal / clarification / validation error |
| Confirm or reject a proposal | `POST /api/batches/:id/proposals/:proposalId/confirm` · `/reject` |
| Transcribe voice audio | `POST /api/voice/transcriptions` (multipart `audio`, `language?`, `requestId?`, `batchId?` — names on that document become recognition hints) → `{ transcription }`; WAV > 30 s → 413 `AUDIO_TOO_LONG` |
| Interpret a command (text or transcription) | `POST /api/batches/:id/commands` `{ text } | { transcriptionId }`, `requestId?`, `context?: { focusedRowId? }` → `proposal_created` (`replayed` on retry) / `clarification_required` (with the understood `action`) / `unsupported` / `answer` / `approval_requested` |
| Approve corrected data → drafts per retailer | `POST /api/batches/:id/confirm` `{ revision }` |
| Order with audit history | `GET /api/orders/:id` |
| Batch audit history | `GET /api/batches/:id/audit` |
| Propose rollback of a change | `POST /api/batches/:id/audit/:eventId/revert` → proposal (needs confirmation) |

**4. Data model changes** (logically separate collections; Supabase-ready shapes, all rows carry `orgId`)
`batches` (+`orgId`, `createdBy`) · `extractions` (new, immutable raw provider output) · `orders` (+`orgId`) · `auditEvents` (new, append-only: actor, via, action, entity, target, before, after, requestId, revision, timestamp) · `proposals` (new: pending/applied/rejected/expired/superseded, base revision, resolved op, preview) · `transcriptions` (new: transcript text and provider request id — **audio is not stored**). Retailer master records do not exist yet (OPEN-Q19); retailers are the groups inside a batch. Legacy rows without `orgId` are read as the dev organisation.

**5. Gnani — verified from docs.gnani.ai (2026-10-19)**
- Product: Gnani **Speech APIs** (Prisma v2.5 STT). Separate from Gnani **Agent Builder** (telephony voice agents) — not used; STT is not a conversational agent, interpretation is ours.
- REST STT: `POST https://api.vachana.ai/stt/v3`, `multipart/form-data`, header `X-API-Key-ID: <key>`; fields `audio_file` (WAV, MP3, OGG, FLAC, AAC, M4A; 8–44.1 kHz; ≤ 60 s per the overview but **≤ 30 s per the API reference** — we enforce 30 s (OPEN-Q38)), `language_code` (10 languages incl. `en-IN` which accepts English-Hindi mixed audio, `hi-IN`), `format` (`verbatim` | `transcribe` = inverse text normalisation: spoken numbers → digits), optional `bias_list` (≤ 100 single letter-only words) + `bias_score`. Response `{ success, request_id, timestamp, transcript }` — **no confidence score**. Errors 400 / 429 / 500 / 503. Realtime WebSocket (`wss://api.vachana.ai/stt/v3/stream`, PCM16 8/16 kHz) and Batch exist; not needed now. Only a Python SDK exists → our adapter uses documented REST via `fetch`.
- Credentials: one Gnani API key (`GNANI_API_KEY`, server-side). The older `asr.gnani.ai` interface (token + access key + certificate) seen on GitHub differs — confirm which applies to your account.
- **Unresolved (OPEN-Q28…Q31):** pricing; rate/concurrency limits; data retention and training use of audio/transcripts; key format/how to obtain; browser recording format (Chrome records WebM, which is **not** supported — frontend must record OGG/M4A/WAV or convert).

**6. Security, failure handling, testing**
- Actor on every request (D-023): dev mode uses a default dev user/org or `x-dev-user-id`/`x-dev-org-id` headers; production without a real auth provider rejects requests (fail closed). Every service call checks `orgId`; other orgs' records return NOT_FOUND (no existence leak). Supabase Auth + RLS replace this when a project exists.
- Allowlist of actions/fields; zod validation on every endpoint; deterministic target resolution; dry-run validation before proposals; voice actions **always** need confirmation; significant manual actions (remove/move line, rename retailer, revert) need confirmation; revision checks + idempotent confirm/edit/transcribe (requestId); no automatic finalisation, invoicing, payments or credit changes (none exist).
- Provider failures (Gemini, Gnani, interpreter) return typed errors and leave data unchanged; offline providers stay available.
- Tests: mock STT/interpreter/extractor, synthetic data only; no network.

**7. Implementation sequence:** (1) actor + org scoping, audit events, response envelope → (2) action layer: resolver, preview/confirm proposals, idempotent edits, revert → (3) voice: STT port (mock + Gnani prepared), interpreter port (rules + Gemini prepared), commands endpoint → (4) remaining endpoints (extraction record, audit, order) → (5) tests, build, DESIGN.md.

**8. Implementation status (verified 2026-10-19, offline only — no external calls)**
| Area | Status | Files |
|---|---|---|
| Actor + org scoping (dev auth, fail-closed in production) | Implemented & tested | `src/server/auth.ts`, `src/server/route.ts`, `BatchService.forActor` |
| Response envelope `{ok, data \| error}` | Implemented & tested; existing UI updated to unwrap it and re-verified in browser | `src/server/http.ts`, `src/components/api.ts` |
| Separate collections: extractions, auditEvents (append-only, atomic with the change), proposals, transcriptions | Implemented (local JSON adapter) | `src/server/ports.ts`, `src/server/adapters/local.ts` |
| Shared action layer: allowlist (`ActionSchema`, `.strict()`), deterministic resolver, dry-run preview, clarification | Implemented & tested | `src/domain/actions.ts` |
| Proposals: preview → confirm/reject, TTL 15 min, stale/expired detection, exactly-once confirm | Implemented & tested | `src/server/service.ts` |
| Manual edits through the same op allowlist + audit + `requestId` idempotency | Implemented & tested | `/edits` |
| Rollback: revert proposal for field corrections (refused if the value changed again, or for structural changes) | Implemented & tested | `/audit/:eventId/revert` |
| Voice: STT port + Gnani REST adapter (**prepared, never called**) + mock; interpreter port + rule-based (offline, default) + Gemini interpreter (**prepared, never called**) | Implemented & tested with fakes | `src/server/voice/*` |
| Endpoints (17 API routes) | Built; live smoke test on dev server (synthetic slip, separate test org) passed | `src/app/api/**` |
| Draft orders: per retailer, carry `orgId`, audit `draft_order_created` | Implemented & tested | existing + service |
| Not built (deliberately): full frontend redesign (a minimal voice panel exists, §E.13); editing drafts after approval; Supabase adapters/RLS; real auth; retailer master data; audio storage; Gnani realtime/batch; TTS | — | — |

Live smoke test (dev server, org `smoke-org`, synthetic s02): upload → job state `in_review` → extraction record → typed command "Change the surf excel quantity for Annapurna Stores to 12" → `proposal_created` with the exact structured action and `requiresConfirmation: true` → disallowed field `credit_limit` → 422 `VALIDATION_FAILED` → other org confirm → 404 → confirm → applied; second confirm → `alreadyDecided: true` → voice transcription → 503 `FEATURE_DISABLED` (default) → approval → 3 drafts (2/3/1 lines) → order audit and batch audit with actor/channel.

### E.13 Gnani voice assistant (implemented 2026-10-19, offline-verified; Gnani **not called**)
**Pipeline (reuses §E.12, nothing rebuilt):** browser records WAV (D-028) → `POST /api/voice/transcriptions` (Gnani adapter or mock; org-scoped, rate-limited, idempotent per `requestId` + audio hash) → `POST /api/batches/:id/commands` with `transcriptionId` and the selected line → interpreter (rules offline by default; Gemini prepared) → **intent** → server validation and target resolution → proposal / clarification / answer / approval request → employee confirms in the existing dialog → existing `/proposals/:id/confirm` or `/confirm` applies → screen updated from the server's response.

**Intents** (`Interpretation` in `src/server/voice/ports.ts`):
| Brief command | Intent | Server behaviour |
|---|---|---|
| "Change cooking oil quantity to 12 for Sharma Store." | `action` update_order_line | Resolve retailer then line; validate bounds; proposal (always confirmed) |
| "Show all products that need review." | `query` needs_review | Read-only list from `validateReview` (line issues + unassigned) |
| "Move Tata Salt to Sharma Store." | `action` move_order_line | Proposal; confirmation explains from/to |
| "Remove this product from the order." | `action` remove_order_line with the **focused line** | Selected line id checked against the batch, else clarification |
| "Undo my last change." | `undo` | D-029: revert / move back / remove added line, as a proposal |
| "Tell me which information is missing." | `query` missing_info | Read-only list of missing required values |
| "Approve this order." | `approve` | D-029: `approval_requested` only; never approves |
Invoices, billing, payments, credit, posting or "send" are refused (`unsupported`) even inside another command. Ambiguous or unknown names → `clarification_required` with candidates; the employee picks one (D-030).

**Safety mapping:** server validation on every action (allowlist + zod + bounds) · org boundary on transcription, batch hint, command, proposal · clarification instead of guessing · every voice/text change and every approval needs explicit confirmation · retries: transcription and command `requestId` replay, exactly-once confirm · audit: applied changes (with `via: "voice"`, transcript, proposal id) and **rejections** (`command_rejected` with outcome `unsupported` / `clarification_required` / `invalid` / `undo_not_possible` / `approval_blocked`, plus `proposal_rejected`) · separate draft per retailer unchanged · no finalisation, invoices, payments or credit · provider timeout (30 s) / 429 / 5xx / network / empty transcript → `SPEECH_FAILED` with a reason, nothing stored, nothing changed.

**Gnani adapter** (`src/server/voice/gnani.ts`, server-only, used only with `SPEECH_PROVIDER=gnani`): documented REST call; `format=transcribe` (digits); `bias_list` = up to 100 single letter-only words from the open document's retailer/product names (`bias_score` 1.0); 30 s timeout → `TIMEOUT`; key only in `X-API-Key-ID`, redacted from logs, never returned. `.env.local` has empty `SPEECH_PROVIDER`, `GNANI_API_KEY`, `SPEECH_LANGUAGE`, `COMMAND_INTERPRETER` lines for the user to fill in; `.env.example` documents them.

**UI** (`src/components/voice-assistant.tsx`, minimal; Figma later): states Ready to listen · Listening · Transcribing · Understanding the command · Clarification required · Confirmation required · Applying the change · Completed successfully · Failed — retry available. Shows the transcript ("Heard: …") and a one-line explanation; typed-command fallback; "Try again" resends with the same `requestId`; selected line shown as "this product". The screen changes only when the server returns the updated view after a confirm; cancel rejects the proposal; failures leave the screen as it was.

**Limits:** English rule grammar only (Hindi/Hinglish needs the Gemini interpreter, OPEN-Q34); no spoken reply (TTS); no streaming; real microphone and real Gnani untested (OPEN-Q37, OPEN-Q40).

### E.14 Browser audio pipeline and how to test it (verified 2026-10-20)
**Actual pipeline (code: `src/components/voice-assistant.tsx` `startMicRecording`, `src/lib/wav.ts`, `src/server/service.ts` `transcribeOnce`):**
| Step | What happens | Measured / verified |
|---|---|---|
| 1. Capture | `getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })`; the browser's own automatic gain control stays at its default (on in Chrome) | Browser processing: echo cancellation, noise suppression and AGC can alter speech; not yet measured with a real voice |
| 2. Sample rate | Web Audio `AudioContext` runs at the **device rate** (44.1 kHz on this Mac, often 48 kHz) | 44,100 Hz observed in the built-in browser |
| 3. Buffering | `ScriptProcessorNode` (4,096 frames, ≈ 93 ms at 44.1 kHz), channel 0 only (mono), float samples collected in memory | Recording starts only after the microphone opens and "Listening…" shows; words spoken before that are lost |
| 4. Resampling | `encodeWav`: average of the input samples per output sample (box filter) → **16 kHz** | Tone tests: 300–3,000 Hz within 0.5 dB; 6 kHz −2 dB; 7.5 kHz −3 dB; content above 8 kHz is **folded back** (aliased) at only −6 dB (10 kHz) to −10 dB (12 kHz). Weakness: sibilants ("s", "sh") can leak as noise into the band; a proper low-pass filter is a possible improvement (OPEN-Q42) |
| 5. Encoding | 16-bit signed PCM, clipped to ±1, 44-byte RIFF/WAVE header, mono | Level preserved: −20 dBFS tone in → −20 dBFS peak / −23.1 dBFS average measured by the server |
| 6. Length | Auto-stop at 25 s; "Discard recording" cancels without sending | 24.9 s auto-stop observed (v1.5); discard sent nothing (v1.11) |
| 7. Upload | `multipart/form-data` to `/api/voice/transcriptions` with `requestId` and `batchId` | — |
| 8. Server | Type sniffed from bytes (WebM refused), WAV header parsed, > 30 s refused, **no transcoding**; bytes passed unchanged to the speech provider with `format=transcribe`, `language_code=en-IN`, optional `bias_list` | Audio is never stored |

**What caused the Stage A/B errors — evidence, not assumption:** the Stage A and B clips were generated by macOS `say` directly as 16 kHz mono WAV and sent by the script; they **never passed through the browser recorder or a microphone**, and they were clean (peak −1 to −6 dBFS, `npm run voice-eval -- --check`). So "30 for" → "34", "colagate", "ashirvad attack" and the dropped words came from Gnani's recognition of synthetic speech (and possibly the synthetic voices' speed), not from the browser pipeline. Whether real microphone audio does better or worse is **unknown** until Stage C.

**Testing your own microphone without paid calls:**
1. Start the app with the offline mock (does not change `.env.local`): `SPEECH_PROVIDER=mock npm run dev`
2. Open `http://localhost:3000` in your normal Chrome or Edge (the Claude app's built-in browser blocks the microphone), upload a synthetic slip (e.g. `eval/synthetic/images/s02-three-stores.png`), allow the microphone when asked.
3. Press "Speak a command", say a command, press "Stop and send". The mock does not recognise speech; it replies with a **recording check**: duration, sample rate, channels, bit depth, peak and average level, and warns if the recording is almost silent or clipped. Nothing is changed.
4. In development the panel shows "download to listen": the exact WAV that would be sent. Listen to it to judge clipping, noise, echo suppression artefacts and cut-off words.
5. Typed commands still work in this mode and exercise everything after transcription (parsing, confirmation, quantity check, undo).
No external request is made in these steps.

**Stage C procedure (prepared, NOT executed; needs your approval because it calls Gnani):**
1. Using steps 1–4 above, record the ten sentences in `eval/voice/cases.json` (exact wording; v10 in Hindi), download each recording and save it as `eval/private/voice-own/v01.wav` … `v10.wav` (git-ignored; never committed).
2. Offline check, no request: `npm run voice-eval -- --own --check` (format, length 0.5–30 s, not silent, not clipped).
3. Only after approval: `npm run voice-eval -- --own --allow-paid --max-calls 20 --compare-bias` → at most 20 requests, ≈ 25–60 s of audio, ≈ ₹0.50 at the quoted rate (≤ ₹10 if billed per minute). Same four-layer scoring as Stage B, so results are directly comparable (synthetic voice vs your voice through the browser pipeline).
4. Your voice is personal data: the recordings stay on this machine in a git-ignored folder; delete them afterwards if you prefer. Gnani's retention of submitted audio is still unknown (OPEN-Q30).

### E.15 Deterministic voice agent — Phase 1 (implemented 2026-10-22, offline-verified; D-034)
**Scope of Phase 1:** one task type, "Process today's distributor slips and prepare draft orders for each retailer", run by fixed orchestration code. No model plans or chooses tools: the rules interpreter only recognises the request (`{ kind: "task", task: "process_documents", day: "today" }`). Phase 2 (deeper document-workflow integration) and Phase 3 (real microphone and speech provider) are not started.

**Layers (files):**
| Layer | File | Responsibility |
|---|---|---|
| Speech-to-text | existing `src/server/voice/*`, `/api/voice/transcriptions` | unchanged; the agent accepts a `transcriptionId` |
| Intent | `src/server/voice/offline.ts` (rules), `gemini-interpreter.ts` (prepared) | new `task` intent; the single-document assistant redirects it |
| Task model + state machine | `src/domain/agent.ts` (pure) | states, allowed transitions, `transition()` (throws on anything else), task/document/pending types, `dayIn()` |
| Orchestration | `src/server/agent/orchestrator.ts` (`AgentService`) | fixed steps, questions, checkpoints, claims, cancellation, retry, recovery, final report |
| Tools | `src/server/agent/tools.ts` | closed allowlist, strict argument schemas, known-id guard, backed by `BatchService.forActor` |
| Existing services | `src/server/service.ts` | org scoping, action layer (proposals), D-033 number confirmation, extraction, approval, audit — unchanged except `extractionInfo()` and the `task` intent case |
| Persistence | `ports.ts`, `adapters/local.ts` | `agentTasks` collection; revision-checked insert/update with audit events in the same write |
| API | `src/app/api/agent/tasks/**` | start/list, get, plan, answer, change, approve, cancel, retry |
| UI | `src/components/agent-panel.tsx` on the documents page | shows state, documents, retailers, plan, questions, changes, approval, outcome, activity log |

**States:** `interpreting → gathering → planning → awaiting_plan_confirmation → executing → (awaiting_clarification ⇄ awaiting_change_confirmation) → awaiting_approval → approving → completed | partially_completed | failed`; `cancelled` from any non-terminal state; `failed`/`partially_completed → gathering` = retry. Working states hold a 2-minute lease; a working task whose lease expired is shown as **interrupted** and can be retried (it first records `failed (interrupted)`, then re-gathers).

**Steps:**
1. **Gather** (`list_documents`): this organisation's documents uploaded on today's date in Asia/Kolkata (D-034). If none but earlier documents are still open, it asks "Process those instead? yes/no".
2. **Plan**, shown before anything runs: which documents need reading and with which reader, whether that is paid, which documents are checked, which are skipped (already approved or cancelled) and why, and that approval comes last.
3. **Execute:**
   - Reading uses `extract_document`, only for documents that need it. With reading disabled (the default), a document is listed for manual entry and its status is not changed. A paid reader runs only when the plan confirmation carries `allowPaidExtraction: true`.
   - Each document is then checked with `read_document`, recording its retailers, lines and blocking issues.
4. **Clarify:** one question per answerable blocking issue (quantity, unit, product name, retailer name).
   - The answer is validated (one number for quantities).
   - A valid answer becomes `propose_change`: an id-only action through the shared action layer.
   - The employee then confirms with the exact number (D-033) or declines.
   - "skip", a declined change, or 3 invalid answers leave the item for manual review.
5. **Approve:** only documents with no blocking issues are offered, each with the revision shown. The employee selects documents and confirms in a dialog. Each document goes through the existing approval (`approve_document` → `confirm(batchId, revision)`): one draft per retailer, never combined; a document that changed meanwhile is refused.
6. **Report:** the outcome is built only from backend-confirmed document states: approved (draft counts), needs attention (manual entry, unresolved issues, not selected) and failed (reading or approval).

**Tool contracts** (all arguments strict; ids must have been returned to this task earlier):
| Tool | Arguments | Backed by | Changes data? |
|---|---|---|---|
| `list_documents` | `{}` | `list()` | no |
| `read_document` | `{ batchId }` | `view()` | no |
| `extract_document` | `{ batchId }` | `runExtraction()` (existing status guard) | document extraction state |
| `propose_change` | `{ batchId, action: update_order_line {product:{id}, field, new_value} \| update_retailer {retailer:{id}, field: retailer_name, new_value}, requestId }` | `previewAction()` | creates a proposal only |
| `confirm_change` | `{ batchId, proposalId, confirmedValue? }` | `confirmProposal()` (D-033 exact number) | yes, after the employee's decision |
| `reject_change` | `{ batchId, proposalId }` | `rejectProposal()` | closes the proposal |
| `approve_document` | `{ batchId, revision }` | `confirm()` (existing approval) | creates drafts, after the employee's approval |

**Security controls:**
- Every tool runs as the requesting user through the existing org scoping, and another organisation's ids return NOT_FOUND.
- Tasks are visible only to their creator.
- Refused before running, and audited as `agent_tool_rejected`: unknown tool names, malformed or extra arguments, name-based targets, and ids not returned earlier.
- One active task per user.
- No finalisation, invoices, payments or credit: the financial guard still applies to the request.
- The client never chooses tools: it can only answer, confirm, decline, approve, cancel or retry.

**Reliability:**
- Every request carries the task revision it saw; a stale one gets `STALE_REVISION` and leaves the task unchanged.
- **One active task per user** is enforced inside the storage lock on every write: on insert (P-035) and whenever an update would make a task active again, e.g. a retry (P-037). **Single server process only** — see "Concurrency boundary" below.
- A working task renews its 2-minute lease at every checkpoint (P-037); only a task that stopped saving for 2 minutes is treated as interrupted.
- Before any tool runs, each step saves its move into a working state with a 2-minute lease (`begin`, the **claim**, revision-checked), so of two concurrent requests only one runs, and the work in progress is visible.
- **Cancellation is deterministic (P-036):** cancelling a working task records a request; the worker finishes the operation in progress, starts nothing new and closes the task with what it actually did. Cancelling a waiting task closes it at once. Cancelling an interrupted task re-reads the documents first. Every report lists each document's completed work (`done`).
- `requestId` makes retried starts and steps return the same task without acting twice.
- Progress is saved after every document.
- Cancelling withdraws an open proposal (also when the worker closes a requested cancellation).
- Retry re-reads the documents: approved ones are skipped and approval is idempotent per revision.
- An unexpected error is saved on the task as `failed` with the reason.

**Concurrency boundary (verified 2026-10-22):** the JSON adapter serialises every read-modify-write through an in-memory promise queue (`exclusive`) **inside one Node.js process**; it has no file lock, no transaction and no database constraint. Within one process the rules above hold (tested with simultaneous requests and with forced overlaps). **Across processes there is no guarantee:** in a test with two processes inserting a task into the same file at the same moment, *both were told "ok" and only one task remained* in all 5 rounds — the later write silently replaced the earlier one. So running two server processes on one data file can lose any write (tasks, audit events, batches), not only break the one-active-task rule. Enforcing the rules across processes needs a real database: a transaction (or row lock) around check-and-write, a partial unique index such as one active task per (org, user), and conditional updates on `revision` — e.g. the planned Supabase/Postgres adapter. Until then: **run exactly one server process per data directory.**

**Known residual behaviour (documented, not changed):**
- A cancel arriving while the task waits for a change confirmation withdraws the proposal *before* its own save is confirmed; if a worker claims the task at that moment, the worker's confirmation finds the proposal closed and reports "not changed" (consistent, no data applied).
- A cancellation requested while the *last* document is being approved ends the task as `cancelled` although all its work finished; the report lists every completed step and nothing as "not done".
- A worker slower than 2 minutes inside a single tool call (a very slow real extraction) can still be treated as interrupted; Phase 2's background reading addresses this.

**Audit:** in the same append-only trail as everything else:
- `agent_task_started`, then `agent_state_changed` (from, to, detail) at each transition.
- `agent_tool_called` (tool, ok, error code) for every tool call; on a document these also appear in that document's own audit.
- `agent_tool_rejected` for refused calls.
- The underlying services still write their own events: extraction, proposals, the D-033 refusals, field changes, `draft_order_created`.

**Limitations (Phase 1):**
- Steps run inside the request (no background worker): long real extractions would block the request (Phase 2).
- Answers are typed or come from separate commands. Spoken answers mid-task and spoken replies are not built.
- Only the answerable blocking issues are asked about. Unassigned lines, duplicate retailers and similar issues are reported for manual review.
- No product or retailer master data (OPEN-Q19), so names are checked only against the slip itself.
- The same retailer on two slips gets two drafts. This is flagged by neither the agent nor approval yet (OPEN-Q43).
- The orchestrator holds the task in one process (local JSON adapter); a shared database is needed for several server instances.

### E.16 Agent Phase 2 — document-processing workflow (implemented 2026-10-22, offline-verified; D-035)
**Prototype only.** Single server process, local JSON storage, offline/mock readers. Not production-ready (see limits below).

| Stage | Implementation | Where |
|---|---|---|
| 1 List & select | The plan lists every gathered document with its action (`read` / `wait` / `check` / `skip`) and a note; the employee ticks documents; plan confirmation carries `batchIds`. Refused (task unchanged): empty, duplicate, unknown, another organisation's, or already finished ids. Unselected documents are not touched and are reported "Not selected" | `plan()`, `confirmPlan()`, plan route |
| 2 What needs reading | uploaded / previously failed / stuck → read; **already being read by another operation → wait for it (polling, no second read)**; already read or corrected → check only; approved / cancelled → skip | `plan()`, `execute()`, `waitForReading()` |
| 3 Read & track | Existing `runExtraction` via the `extract_document` tool. Per-document status: `pending → reading → ready / needs_review / extraction_failed / needs_manual_entry`, later `approved` / `approval_failed`. In the app, steps that read run **in the background** after the request has claimed the task (D-035); the panel polls every 2 s | `fork()`, `readDocument()`, container `background: true` |
| 4 Failed documents | Per document, without restarting the task: **Retry reading** (if the document was read meanwhile, the result is used — never read twice; still being read → wait) and **Enter manually** (existing `startManualEntry`, new `start_manual_entry` tool). The source file is kept; the failure reason is shown. Re-opening a finished task respects the one-active-task rule | `recoverDocument()`, `/documents/:batchId` route |
| 5 Review | Review data per retailer: product, quantity, unit, rate, scheme, delivery, line ids, link to the document. Questions: missing/unclear quantity, unit, product or retailer name (blocking); **line not linked to a retailer** (answer must match a retailer on that slip — none invented; → move proposal); **unrecognised unit** (warning: "keep" or a known unit); **duplicate line** (warning: "keep" or "remove" → remove proposal) | `reviewDocument()`, `next()`, `answerField()` |
| 6 Corrections | Questions' answers → `propose_change` (ids only); **typed corrections** for a chosen document → `run_command` → the existing per-document command parser. Always a proposal; quantities need the exact number (D-033), possibly-misheard ones must be typed; replies that are not a change are shown as a notice and change nothing; stale proposals are refused by the existing rules | `correct()`, `/correct` route |
| 7 Approve | Unchanged mechanism: only documents without blocking issues are offered; the employee confirms in a dialog; each goes through `confirm(batchId, revision)` (blocking validations re-run, changed documents refused, idempotent per revision) | `approve()` |
| 8 Report | `outcome.documents[]`: per document `result` (approved / needs_attention / failed / not_selected / skipped), `read` (by this task), `corrections`, `orderIds`, `reason`, `link`. Drafts keep `source.batchId` | `reportRows()`; panel "Result per document" |

**Background processing (D-035):** no queue or durable worker existed. Smallest viable implementation, no new infrastructure: the agent service runs the reading step in the same process after the request has saved the task in a working state (the claim). While it runs, a **heartbeat renews the lease** (every 30 s, lease 2 min), also during one long read; progress is saved after each document; a read longer than **3 min** is reported as timed out (the extraction may still finish; "Retry reading" then uses its result); any error is recorded on the task (`failed` with the reason). **Guarantees:** within one live process, work is not duplicated (claims, revision checks, the extraction status guard) and never disappears silently. **Not guaranteed:** durability — if the process stops, the work stops; the task then shows "Interrupted" and cancel/retry re-read the real document states (no corrupted data, but the user must act). A durable queue needs a database (Postgres/Supabase job table with row locks, or a queue service) — not built without approval.

**Extraction provider used:** the offline **synthetic** reader (answer keys of the 5 synthetic slips, `EXTRACTION_PROVIDER=synthetic`) and test **mock/fixture** readers. These are **not** real reading. Real reading (Gemini) remains prepared, unapproved and disabled; the plan refuses paid reading unless explicitly allowed.

**Remaining limits:** single process only (JSON storage, in-memory background work); not durable across restarts; English rule parser; no product/retailer master data (names come only from the slip); repeated retailers across slips stay separate and unflagged (OPEN-Q43); possible duplicate retailers within a slip are reported, not asked; manual entry hands over to the document page (the agent does not collect lines itself); no spoken answers mid-task; P3 (a request refused after its claim records its requestId) still open.
### E.11 Environment configuration and secrets (2026-10-19)
**Purpose of `.env.local`:** machine-specific server configuration and secrets for local development. Next.js loads it on the server; `npm run eval` loads it via `node --env-file-if-exists`. It is git-ignored (`.gitignore`: `.env*.local`), has never been committed (checked `git log --all`), and is created with owner-only permissions (`600`). `.env.example` (committed) documents the same variables with no values.

| Variable | Required? | Controls | Default |
|---|---|---|---|
| `EXTRACTION_PROVIDER` | Optional | Which extractor runs: `disabled`, `fixture`, `synthetic`, `gemini`, `claude` | `disabled` |
| `GEMINI_API_KEY` | **Required only when** `EXTRACTION_PROVIDER=gemini` | Authenticates to the Gemini API (sent by the SDK in the `x-goog-api-key` header) | none |
| `GEMINI_MODEL` | Optional | Gemini model id | `gemini-3.8-flash` |
| `ANTHROPIC_API_KEY` | Required only when `EXTRACTION_PROVIDER=claude` | Anthropic auth | none |
| `DATA_DIR` | Optional | Local storage folder for uploads and the JSON database | `.data` |
| `SPEECH_PROVIDER` | Optional | `disabled`, `mock`, `gnani` | `disabled` |
| `GNANI_API_KEY` | Required only when `SPEECH_PROVIDER=gnani` | Gnani Speech API key (`X-API-Key-ID` header) | none |
| `SPEECH_LANGUAGE` | Optional | Default spoken language (BCP-47) | `en-IN` |
| `COMMAND_INTERPRETER` | Optional | `rules` (offline) or `gemini` (uses `GEMINI_API_KEY`) | `rules` |
| `AUTH_MODE` | Optional | `dev` enables the local dev identity; unset in production rejects all requests | `dev` outside production; none in production |
No other variables are read by the application (verified by searching `process.env` on 2026-10-19). No `NEXT_PUBLIC_` variables exist.

**Server-side security requirements**
1. Keys are read only in `src/server/container.ts` and passed to adapters; adapters run only in API route handlers (server). The Gemini adapter imports `server-only`.
2. Never prefix a secret with `NEXT_PUBLIC_` (that would embed it in browser JavaScript).
3. API responses expose only `provider` and `model` names, never keys; adapter errors are mapped to fixed messages with the key redacted.
4. Never print `.env.local` contents; tooling shows variable names only.
5. Verified 2026-10-19: production build's browser bundles (`.next/static`) contain none of `GEMINI_API_KEY`, `GEMINI_MODEL`, `x-goog-api-key`, Google API hosts, `ANTHROPIC_API_KEY` or `server-only`.

**How to configure the Gemini key locally (you do this; never paste the key into chat or a prompt):**
1. Open `.env.local` in your editor (it already contains an empty `GEMINI_API_KEY=` line).
2. Paste the existing key after `=`, with no quotes or spaces; save. Leave `EXTRACTION_PROVIDER` unchanged for now.
3. Restart the dev server if it is running. Nothing calls Gemini until `EXTRACTION_PROVIDER=gemini` or `npm run eval -- --provider gemini --allow-paid` is used.
If a key is ever pasted somewhere public (chat, commit, screenshot): revoke/rotate it in Google AI Studio / Cloud console immediately.

**Current state (2026-10-19, re-checked v0.9):** `GEMINI_API_KEY` **is set** in `.env.local` by the user (verified without displaying it: non-empty, 30–60 characters, no quotes/whitespace, URL-safe characters). `.env.local` is git-ignored, untracked, never committed, permissions `600`. `GEMINI_MODEL` empty → default `gemini-3.8-flash`. No `GOOGLE_API_KEY`/`GEMINI_API_KEY` in the shell environment (the SDK would otherwise auto-detect them; `GOOGLE_API_KEY` takes precedence) — the adapter passes the key explicitly anyway. Active provider on this machine = `synthetic` (offline); application default = `disabled`; **Gemini: configured, never called, not active.**
**Gnani key (2026-10-19, v1.5):** `GNANI_API_KEY` **is set** in `.env.local` by the user (checked without displaying it: one line, no duplicates, 134 characters, letters/digits/underscore only, no quotes or whitespace, different from the Gemini key). `SPEECH_PROVIDER` is empty, so the app uses `disabled` and Gnani cannot be called. Offline check with a fake network: selecting `gnani` builds the Gnani adapter, the key is sent only as `X-API-Key-ID` to `https://api.vachana.ai/stt/v3`, and error messages/logs never contain it. The key value is absent from `src`, `DESIGN.md` and the build output. Validity can only be proven by the approved controlled test (OPEN-Q40).
Key-format note: the key does not start with `AIza` (classic Google API key prefix). Google's key docs (read 2026-10-19) describe newer service-account-bound "authorization keys" and state that **unrestricted standard keys are rejected**. Validity can only be proven by a real call; a rejection surfaces as "Gemini rejected the server's credentials" (HTTP 401/403 mapping).

**Steps required before the first real Gemini call**
1. Confirm whether the existing key's Google Cloud project has **billing enabled** (paid quota). If not, its traffic is "Unpaid Services": only fictional synthetic slips may ever be sent (OPEN-Q27).
2. Set a budget/alert on the Cloud project and note its rate-limit tier (AI Studio).
3. Put the key in `.env.local` (above).
4. User approval for a **synthetic-only** paid test: `npm run eval -- --provider gemini --allow-paid` (5 fictional slips; expected cost well under $1 at Flash promotional prices — to be measured).
5. Review accuracy (zero wrong-store rows required), token usage, and errors; record in §J.0.
6. Only then: decide on `EXTRACTION_PROVIDER=gemini` for the app, and separately on sanitized real slips (§I.2) — each needs explicit approval.

---

## F. Business Rules and Data Integrity

Most rules below are **[OPEN]** pending the distributor's actual practices; the structure is proposed.

### F.0 Legacy data model evidence [from §C.2, roles are HYPOTHESES]
The legacy Diamond screen implies these business concepts our system must represent:
- **Party identified by `ID Code`** (an account code), not by free-text name → retailer matching must resolve to the legacy party code.
- **Item identified by `I Code`** → product matching must resolve to the legacy item code (`products.external_code`).
- **GST split**: CGST + SGST (intra-state) or IGST (inter-state), plus CESS; selected per bill via `Purchase Type`/`Vat Type` and possibly per line.
- **Scheme (`Sc%` / `Sch Amt`) and discount (`Dsc %` / `Discount`)** are separate per-line concepts, plus a free `Add/Less` adjustment.
- **Round off** to produce `G.Amt`.
- **Voucher No.** is assigned by the legacy software → our order is not the legal invoice; the legacy voucher is. Our `orders.external_ref` should store it once known.
- **E-invoicing** exists (`Generate E-Invoice` button) → once an invoice is generated in the legacy system, edits may be legally constrained [OPEN-Q17].

Default stance until confirmed: our system captures **party, date, slip no., item, quantity, scheme %, discount %**; the legacy software stays the authority for rates, taxes, rounding, and totals. We may *preview* computed amounts, but must label them as estimates until reconciled with the legacy result.

### F.1 Product matching
- Match on name, aliases, brand, pack size/variant; consider common abbreviations and Hindi transliterations.
- Outcomes: one confident match → `matched`; several plausible → `uncertain` with ranked candidates (operator chooses); none → `unmatched`.
- Never create new products from extraction automatically.
- Operator-confirmed matches may be saved as new aliases (with audit) [PROPOSED].

### F.2 Units and conversions
- Each product has a base unit and allowed units with conversion factors (e.g., case = N pieces) [OPEN: actual unit sets].
- Quantity must be in an allowed unit for that product; conversions computed server-side.
- Ambiguous units ("10" with no unit) → flagged `needs_input` unless a per-product default unit is configured.

### F.3 Retailer identification
- Match on name, aliases, area/locality, phone, GSTIN when present.
- Same-name retailers in different areas → always `uncertain` until confirmed.

### F.4 Pricing constraints [OPEN-Q8]
- Prices come from master data (billing software is likely source of truth); AI must not invent prices.
- Price/discount overrides require explicit operator action and are audited.
- Schemes, free goods, trade discounts, GST treatment — rules unknown.

### F.5 Monetary representation [PROPOSED]
- Store money as integer paise or fixed-precision `numeric`; never floating point.

### F.6 Validation rules (initial set) [PROPOSED]
- Retailer resolved; at least one line; every line has resolved product, positive quantity, valid unit.
- No duplicate product+unit lines unless explicitly allowed (merge suggestion).
- Quantities above a configurable threshold trigger a warning.
- Credit limit / outstanding checks [OPEN — data source unknown].

### F.7 Duplicate prevention
- Idempotency key per submission; integration adapter must reject repeated submission of same order version.
- Warn on probable duplicate order (same retailer, similar lines, same day, or same source document hash).

### F.8 Draft states
See §D.8. Transitions only via backend; each transition logged in `order_events`. Optimistic concurrency via `version`.

### F.9 Confirmation requirements [PROPOSED]
Explicit human confirmation required for: submission to billing software; deleting lines or orders; price/discount changes; any WhatsApp-originated change above thresholds [OPEN]; switching the order's retailer after lines exist.

### F.10 Permissions
- Org isolation is absolute (RLS). Role checks on every mutating endpoint. WhatsApp sender must map to an active employee with the required role.

---

## G. Decisions Log

| ID | Date | Context / problem | Options considered | Decision | Reasoning | Consequences / trade-offs | Status |
|---|---|---|---|---|---|---|---|
| D-001 | 2026-10-18 | Need continuity across sessions and preserved rationale | Scattered docs; ADR folder; single root file | Single root `DESIGN.md` as source of truth | Mandated by brief; easiest to keep in context | Must be kept in sync with code; may need splitting if it grows large | **accepted** |
| D-002 | 2026-10-18 | Choose stack | — (directed by brief) | Next.js + TypeScript frontend; Supabase (DB, auth, org-level access); Gnani for voice; n8n for future WhatsApp | Directed by product brief | Locks in Postgres/RLS model; Gnani capabilities still unverified | **accepted** |
| D-003 | 2026-10-18 | AI acting on financial records | Autonomous agent; human-in-the-loop | Human-in-the-loop: AI proposes, backend validates, human confirms consequential actions; UI/agent never claims completion before backend confirmation | Directed by brief; data integrity | Slightly slower flows; higher trust | **accepted** |
| D-004 | 2026-10-18 | How to hand orders to billing software. *Update 2026-10-18:* software identified as **Diamond Financial Accounting System**, a Windows desktop app; no API, import format, or database access verified yet. | API; import file; manual export; DB/UI automation (e.g. keyboard-macro typing into the Windows app) | Not decided. Interim: validated draft + export | Integration capabilities of Diamond unknown | Phase 1 may end at an export or a "copy-ready" view until route verified. Desktop UI automation is possible in principle but fragile and must not be chosen without vendor/user approval. | **proposed** |
| D-005 | 2026-10-18 | How to "preserve familiar interface". *Update 2026-10-18:* legacy Purchase screen inspected (§C.2); it is a dense three-zone form (header / item grid / totals). | (a) Web form mirroring legacy screen; (b) overlay/automation of actual legacy app; (c) generic new UI | Proposed (a): web order form mirroring the Diamond Sale/Invoice layout, labels, and column order | (b) depends on unverified integration with a desktop app; (c) violates brief | Need the Sale/Invoice screen to finalize | **proposed** |
| D-010 | 2026-10-18 | Terminology in our UI | Our own friendly labels; exact legacy labels; both | Use the **exact legacy labels** (`ID Code`, `I Code`, `Qnty`, `Sc%`, `Dsc %`, `G.Amt`, …) as visible labels, with accessible full names as tooltips/aria-labels | Operators already know these terms; reduces training | Abbreviations are less self-explanatory for new users | **proposed** |
| D-011 | 2026-10-18 | Who computes rates, taxes, totals | Our system computes everything; legacy software computes; both and reconcile | Legacy software remains the authority for rates, GST, rounding, and `G.Amt`; our system captures inputs and shows labeled estimates | Avoid financial discrepancies; tax rules live in legacy item master | Our preview totals may differ until reconciled; need item master (rates/GST) sync to show estimates | **proposed** |
| D-012 | 2026-10-18 | Build Workflow 1 with no Supabase project or API keys yet available | Wait for credentials; build against Supabase blindly; build with ports/adapters and local dev adapters | Next.js (App Router) + TypeScript monolith. Pure domain logic in `src/domain` (no I/O). Ports for **document storage**, **batch repository**, and **extractor**. First adapters: private local filesystem storage and JSON-file repository under `.data/` (git-ignored). Supabase adapters added once a project exists. | Lets the full workflow be built and tested now; keeps D-002 (Supabase) intact as the production target | Local adapters are single-user and **not production-safe** (no auth, no RLS). Must be swapped before any real distributor data is used. | **accepted** (for Workflow 1 dev) |
| D-013 | 2026-10-18 | Distinguish missing / unclear / not-applicable values (brief §3) | Nullable values; confidence score only; explicit presence state | Each extracted field is `{ status: present \| unclear \| missing \| not_applicable, value, raw?, note? }` | Brief requires distinguishing these; confidence numbers alone are misleading | Slightly more verbose schema | **accepted** |
| D-014 | 2026-10-18 *(**superseded 2026-10-19 by D-019**; previously re-confirmed pending 2026-10-18; user has not approved a paid provider or real-data processing; see §I.1)* | Extraction provider (OPEN-Q7) | Claude vision with structured output; OCR service + LLM; manual only | `Extractor` interface. First implementation: Claude (Anthropic API) vision with JSON-schema-validated output. A **fixture extractor** exists only for automated tests and an explicitly labeled demo mode. | Handles handwriting/mixed scripts; one call returns grouped structure | Requires `ANTHROPIC_API_KEY`; real accuracy unknown until real samples (OPEN-Q6). Demo mode must never be mistaken for real extraction. | **superseded** (by D-019) |
| D-017 | 2026-10-18 | What happens when no extraction provider is configured (P-007) | Default `claude`; default `fixture`; default `disabled` | Default is `disabled`: no network calls, clear message, manual entry. External/paid providers need explicit `EXTRACTION_PROVIDER` opt-in | Prevents accidental paid calls or data disclosure when a key is added later; `fixture` as default could be mistaken for real data | Fresh installs show "extraction turned off" until configured | **accepted** |
| D-018 | 2026-10-18 | First-use-case brief narrows the first release | Keep voice in Phase 1 (old §A.4); remove voice from first release | First release = document-to-order with human review, **no voice**, no WhatsApp/n8n, no autonomous agents, no financial posting. Supersedes the voice bullet of §A.4 Phase 1. D-002 (Gnani for voice) stays accepted for the later voice workflow. | Brief §7 scope boundaries; principle 7 (incremental automation) | Voice work deferred; review UI must remain fully usable by keyboard/mouse alone | **accepted** |
| D-019 | 2026-10-19 | Which provider performs real extraction (replaces D-014) | Claude (adapter existed); Gemini; OCR services (§E.7.2) | **Google Gemini**, model `gemini-3.8-flash` by default (configurable), via the official `@google/genai` SDK Interactions API, server-side only, `store: false`, inline input. Claude adapter kept as an alternative; `disabled` stays the default. | User decision 2026-10-19 (reuses an existing Gemini key); Gemini meets the verified capability needs (image+PDF input, structured output) at low cost | Accuracy on Hindi handwriting unmeasured; unpaid-quota keys expose content to Google product improvement and human review; Interactions API is new (API drift risk) | **accepted** (provider choice); **activation pending** user approval of the first paid synthetic test |
| D-020 | 2026-10-19 | Build order | Frontend-first; backend-first | **Backend-first**: verify services, contracts and safety before designing the new UI; keep the existing review UI working without new features | User decision | Voice/proposal features are API-only until the frontend phase | **accepted** |
| D-021 | 2026-10-19 | How manual edits and voice commands change data | Separate paths; LLM writes; one action layer | **One action layer**: strict allowlist (`ActionSchema`) → deterministic target resolution → dry-run preview → proposal → explicit confirm → review ops → audit. LLM/STT never write. Spoken/typed commands always need confirmation; move/remove/revert need confirmation even when manual | Safety, testability, one audit trail | Two calls (preview + confirm) per natural-language change | **accepted** |
| D-022 | 2026-10-19 | Voice provider architecture | Gnani Agent Builder; Gnani STT + own interpreter | **Gnani Prisma v2.5 REST STT** for speech (adapter prepared, `format=transcribe`), separate `CommandInterpreter`: offline rule grammar now (default), **Gemini** prepared for production (names only, flat JSON → strict schema) | Gnani STT is transcription only (no intent, no confidence score); Agent Builder targets phone agents | Rule grammar understands only fixed English shapes; production needs Gemini interpreter approval | **accepted** (activation pending approval and credentials) |
| D-023 | 2026-10-19 | Access control before Supabase exists | Wait for Supabase; no auth; dev identity + org scoping | `Actor {userId, orgId}` on every request; dev identity only when `AUTH_MODE=dev` (default outside production); production fails closed; every record has `orgId`; cross-org access returns NOT_FOUND | Authorization enforced and tested now; Supabase Auth + RLS slot in later | Not real authentication; must be replaced before any deployment (OPEN-Q32) | **accepted** (interim) |
| D-024 | 2026-10-19 | API response shape | Raw objects; envelope | `{ ok: true, data }` / `{ ok: false, error: { code, message, details?, fieldErrors? } }`; clarification is a success with `data.status` | Predictable frontend handling | Existing UI helper updated | **accepted** |
| D-025 | 2026-10-19 | Where history lives | In-batch log only; separate audit store | Separate append-only `auditEvents` written in the same atomic save as the change (actor, via, action, entity, target, before, after, revision, requestId, proposalId, time). In-batch `edits` remain as the domain change log for the existing UI | Security audit independent of business records; rollback needs structured before/after | Two histories with different purposes (documented) | **accepted** |
| D-026 | 2026-10-19 | How the review UI asks for confirmation of destructive changes | Browser-native `confirm()`; in-page dialog | **In-page `ConfirmDialog`** (role `alertdialog`, focus starts on the safe choice, Escape cancels, focus trapped and returned) with server-provided wording (`preview.question`, `preview.confirmLabel`) phrased as a request, never past tense. Also used for "Cancel upload" (buttons "Keep upload" / "Cancel upload") | Native dialog showed past-tense text ("Deleted …") and could not be accepted by browser automation, so the confirm path was untestable end to end; accessibility and wording control | Small component to maintain; future frontend reuses the same `preview.question` | **accepted** |
| D-027 | 2026-10-19 | What "Cancel upload" does (documenting verified behaviour) | Hard delete; soft cancel | **Soft cancel**: status → `cancelled` (terminal); review data, stored file, extraction record and audit trail are kept; no orders exist; edits, commands and approval are refused (409 `INVALID_STATE`); repeating the cancel is an idempotent success (`alreadyCancelled: true`, no change, no second audit event — P-026); the same file may be uploaded again as a new document. One `cancelled` audit event | Traceability (nothing silently deleted); matches the dialog text | Cancelled documents stay in storage (retention policy for documents not yet defined) | **accepted** |
| D-028 | 2026-10-19 | How the browser records voice for Gnani (which rejects WebM) | MediaRecorder WebM + server conversion (needs ffmpeg); MediaRecorder OGG/MP4 (browser-dependent); Web Audio raw samples → WAV | Web Audio → 16 kHz mono 16-bit WAV in the browser (`src/lib/wav.ts`), stop at 25 s; server checks the WAV header and refuses > 30 s (`AUDIO_TOO_LONG`) before any provider call | Works the same in every modern browser, no new dependency, documented Gnani format | ~0.5 MB for 15 s; deprecated `ScriptProcessorNode` (fine for short clips; AudioWorklet later) | **implemented** |
| D-029 | 2026-10-19 | Meaning of "undo", "approve" and questions by voice | Generic history rollback; approve by voice | Questions = read-only answers from the same validation as the screen. Undo = this user's **own latest** correction only (field → exact restore; move → move back; added line → remove); if that one cannot be undone it says so and never skips to an older change. "Approve" never approves: it returns what approval would do (or what blocks it) and the employee approves through the normal `/confirm` with the shown revision | Safe, predictable, reuses existing approval and audit | Undo of a delete is not automatic (add the line again) | **implemented** |
| D-030 | 2026-10-19 | How "this product" and clarification answers become exact targets | Let the interpreter guess; send ids to the interpreter | The UI sends the selected line id as `context.focusedRowId`; the server checks it belongs to the batch, otherwise asks. A picked clarification candidate is previewed by id through `/actions/preview` (recorded as a manual choice) | The interpreter never sees ids; every target is server-validated | The final change of a clarified command is audited as `manual`, the original command as `command_rejected` (clarification) | **implemented** |
| D-031 | 2026-10-19 | Audio for the first real Gnani test | Record the user; record staff; synthetic speech | macOS system voices (Indian English, Hindi) speaking fictional commands, sent by a guarded script before any in-app use | Free, repeatable, no personal data, no microphone needed | Synthetic voices are cleaner than real office speech; Stage C (real voice) is still needed | **proposed — awaiting approval** |
| D-032 | 2026-10-20 | How the offline parser reads update commands | More regex sentence shapes; LLM only | Explicit slots: split at "to"; exactly one field word on the left; product from "<P> <field>" or "<field> of <P>"; retailer after for/at/in on either side; for quantity/rate exactly one number (digits or well-formed number words) and nothing ambiguous after it; words after the number without "for" accepted as a retailer **only** if they resemble a retailer on the open document, and then flagged. The interpreter may attach **notes** (e.g. "thirty for" heard as "34") that the server puts first in the confirmation. Names are still resolved only by the server against the batch | Deterministic, testable, refuses rather than guesses; uses the authorized document context | English only; unusual phrasing is refused (Gemini interpreter remains the route for free speech, OPEN-Q34) | **implemented** |
| D-033 | 2026-10-20 | How spoken/typed quantities are confirmed | A generic Apply click; read-back by voice; typed only | Proposals for a spoken/typed quantity or rate carry `valueCheck {field, value, before, mustRetype}`. The server applies them only with `confirmedValue` equal to the proposed number (else 409 `CONFIRMATION_REQUIRED`, audited as `confirmation_refused`). The dialog shows the number in a field; when the interpreter flagged it as possibly misheard the field is empty and must be typed. A different number goes through `POST …/proposals/:id/correct` (validated, same channel and transcript, old proposal superseded), then is confirmed with that number. Manual edits, moves, removals and undo are unchanged | The number is the risky part (Stage B: "30 for" → "34" twice); server-enforced so no client can skip it | One more field to look at in the dialog | **implemented** |
| D-034 | 2026-10-22 | How the voice agent decides what to do | LLM planner choosing tools; deterministic orchestration | Deterministic orchestration (§E.15): fixed steps, closed tool allowlist backed by existing services, the interpreter only recognises the request. Defaults chosen because the review questions were not answered: one approval confirmation listing several documents with a separate result per document; "today" = Asia/Kolkata; same retailer on two slips stays two drafts; paid reading always needs explicit permission in the plan | Predictable, testable, no invented actions or ids; reuses every existing safeguard | Less flexible than a model-driven agent; new task types need code | **implemented (Phase 1)** — defaults open for your review |
| D-035 | 2026-10-22 | How long agent steps (reading documents) run | Inside the request (Phase 1); in-process background; durable queue/worker (needs a database) | In-process background run owned by the agent service, started after the claim; lease heartbeat, per-document checkpoints, read timeout, failures recorded on the task; durable queue deferred | No new infrastructure; requests return immediately; never silent | Not durable: a process stop interrupts the work (shown as "Interrupted"; cancel/retry reconcile); single process only | **implemented (prototype)** |
| D-015 | 2026-10-18 | Prevent duplicate orders on repeated approval / re-upload | Disable button only; DB unique constraint; idempotency key | Server-side idempotency: populate is keyed by `(batchId, reviewRevision)`; a batch can be populated once per revision and re-approval returns existing orders. File SHA-256 detects re-upload of the same document. | Client-side guards are not sufficient | Re-population after edits requires a new revision and explicit replace confirmation (not yet built) | **accepted** |
| D-016 | 2026-10-18 | How the "conversational confirmation" works before Gnani/LLM chat exists | LLM-generated chat; deterministic agent messages from a proposed-action object | Backend builds a structured `ProposedAction` (what will be created) and a deterministic plain-language message from it; user replies via Approve / Request correction / Cancel. Later voice/LLM layers will produce and consume the same `ProposedAction`. | Accurate, testable, no hallucinated summaries; voice can be layered on later | Less natural phrasing for now | **accepted** |
| D-006 | 2026-10-18 | How the agent changes data | Free-form LLM writes; structured tool-call operations validated by backend | Whitelisted structured operations, backend-validated, audited | Prevents hallucinated writes; enables undo and provenance | More upfront schema work | **proposed** |
| D-007 | 2026-10-18 | Extraction approach | Vision LLM structured output; OCR + LLM; dedicated OCR service | Vision LLM → structured JSON → deterministic matching (to be validated on real samples) | Handles handwriting/mixed scripts flexibly | Cost/latency; must benchmark on real documents | **proposed** |
| D-008 | 2026-10-18 | Multi-tenancy | Separate DBs; schema-per-tenant; shared tables + RLS | Shared tables with `org_id` + Supabase RLS | Native to Supabase; simplest ops | RLS policies must be tested rigorously | **proposed** |
| D-009 | 2026-10-18 | Money representation | float; integer paise; numeric | Integer paise or fixed `numeric` | Avoid rounding errors in invoices | Conversion at boundaries | **proposed** |

---

## H. Problems and Resolutions

| ID | Date | Problem | Expected vs actual | Root cause (confirmed / hypothesis) | Attempts | Resolution | Regression test |
|---|---|---|---|---|---|---|---|
| P-001 | 2026-10-18 | Project folder name has a trailing space (`Kirana Store AI `) | Clean path | **Confirmed:** folder created with trailing space | Scaffolded manually (create-next-app derives the package name from the folder); all scripts quote paths | Still open: no failures observed so far; rename remains the user's decision | Quote all paths in scripts |
| P-002 | 2026-10-18 | Clicking a **missing** field (e.g. Surf Excel unit) opened the editor with status "Missing" and no input box; typed text was lost | Editor opens ready to type a value | **Confirmed** (browser test): `FieldCell.open()` copied the field's current status into the editor | Considered: keep status, show input always | Editor now opens in "Value" mode for missing/unclear fields (N/A stays N/A) | Manual browser re-test passed; no automated UI test yet (no component test setup) |
| P-003 | 2026-10-18 | Several dropdowns/fields had identical accessible names ("Retailer for row 1" in every group) | Unique names for screen readers and automation | **Confirmed**: labels used row index only | — | Labels now prefixed with group context ("Retailer 2, row 3, retailer") | Verified via DOM inspection |
| P-004 | 2026-10-18 | Wide review/order tables widened the whole page (horizontal page scroll) | Tables scroll inside their box | **Confirmed**: grid column `3fr` has an automatic minimum width from content | — | `minmax(0, 3fr)` + `overflow-x: auto` on table containers | Verified in browser (scrollWidth = clientWidth) |
| P-005 | 2026-10-18 | Phone photos are often > 5 MB; Claude image input limit is 5 MB | Typical photos accepted | **Confirmed constraint**, not a bug | Options: client-side compression, server-side resize (adds an image library), PDF scan | **Unresolved.** Uploads > 5 MB are rejected with an explanatory message. Next step: decide on client-side downscaling | `upload` size test |
| P-006 | 2026-10-18 | Real Claude extraction has not been executed | Verified accuracy on real slips | **Confirmed gap**: no Anthropic credentials configured and no real salesperson document available (OPEN-Q6) | — | **Unresolved.** Next step: configure credentials, run on real samples, record accuracy here | — |
| P-007 | 2026-10-18 | ~~If `EXTRACTION_PROVIDER` is unset, the app defaults to the paid `claude` provider~~ **Resolved 2026-10-18** | A paid/external provider should require explicit opt-in | **Confirmed** by code (`container.ts`). Today no call can happen because no credentials exist, but adding a key later would silently enable external calls in any environment without `.env.local` | Options: default to `fixture`; default to a `disabled` provider that fails extraction with "not configured" | **Resolved (user-approved 2026-10-18):** new `DisabledExtractor` is the default; `claude` requires explicit `EXTRACTION_PROVIDER=claude` (D-017) | `src/server/container.test.ts`: unset → disabled and extraction fails with `ExtractionError`; paid provider only on explicit opt-in; unknown provider rejected |
| P-008 | 2026-10-18 | Below 1000 px width the document panel covered the review form; clicks on fields hit the image | Single-column layout scrolls normally | **Confirmed** in browser: `.doc-viewer { position: sticky }` also applied in the single-column layout | — | Sticky only in the two-column layout (`@media (min-width: 1001px)`) | Browser re-test: fields clickable at 800 px; no automated UI test |
| P-009 | 2026-10-18 | Editing an unclear quantity pre-filled the partial reading ("1" from "1?") with the cursor at the end; typing "10" saved **110** | Typed value replaces the content | **Confirmed** in browser (edit log shows "Set quantity to 110"). A silent wrong quantity — direct accuracy risk | Options: keep prefill but select it; no prefill | Unclear fields open **empty** with the AI reading as placeholder; existing values are selected on focus so typing replaces them | Browser re-test: 110 → typed 10 → saved 10. **Regression tests added 2026-10-18** (`src/components/review.test.tsx`, jsdom + Testing Library): replace 10→5, unclear → 10 (not 110), repeated edits, clearing (rejected, then explicit Missing), "1 0" rejected, Escape cancels. Mutation check: restoring the old prefill/no-select behaviour fails 4 of the 6 tests |
| P-010 | 2026-10-18 | If the final save after extraction failed (or the server restarted mid-extraction) the batch stayed "extracting" forever | Recoverable | **Confirmed** by reasoning, reproduced in a failure-injection test | Options: retry from "extracting" any time (risks duplicate concurrent runs); time-out based | Extraction older than 5 minutes is "stale": Retry and manual entry become available (`EXTRACTION_STALE_MS`) | `service.test.ts`: stuck extraction not retryable before 5 min, retryable after |
| P-011 | 2026-10-19 | Gemini's current docs show structured output only via the new Interactions API (`client.interactions.create`, `response_format`), not the older `generateContent`/`responseMimeType` style | Use a stable, documented call shape | **Confirmed** from official docs and SDK 2.30.0 type definitions (not from memory) | Older call shape would be unverified | Adapter follows the documented Interactions API; SDK version pinned in package-lock | Adapter tests assert the exact request shape; re-verify on SDK upgrades |
| P-012 | 2026-10-19 | Spoken "cooking oil" did not match "Fortune Oil 1L" (50% word overlap) | Match at ≥ 50% with confirmation | **Confirmed** by the first backend test run: partial scores were multiplied by 0.99, pushing exactly-half matches below the 0.5 threshold | Lower threshold; separate exact rank | Exact matches ranked separately; partial = share of spoken words (≥ 0.5); non-exact matches always listed as a confirmation reason | `backend.test.ts` "turns the spoken example…" |
| P-013 | 2026-10-19 | `AUTH_MODE=` (empty) disabled the dev identity in development | Empty means "use default" like other variables | **Confirmed** by test: `??` treated "" as a value | — | `||` instead of `??` (fail-closed behaviour in production unchanged) | `http.test.ts` auth tests |
| P-014 | 2026-10-19 | Records created before v1.0 have no `orgId` | Every record owned by an organisation | **Confirmed** (local dev data) | Migrate files; treat as dev org | Read as `dev-org` (`LEGACY_ORG_ID`); new records always carry `orgId` | authorization tests; existing UI shows legacy dev data |
| P-015 | 2026-10-19 | **[HIGH, review]** A proposal rejected while its confirmation is in flight is still applied; the user is told "rejected", the data changes and the stored status becomes "applied" | Reject and confirm are mutually exclusive | **Confirmed** by a forced-interleaving probe: `confirmProposal` writes the proposal inside `saveBatch` without checking its stored status; `rejectProposal` only guards its own write | — | **Resolved 2026-10-19:** the confirm write is conditional on the stored proposal still being `pending` (`proposalExpectedStatus`, atomic in the repository); a losing confirm reports `PROPOSAL_CLOSED`, a losing reject reports the real outcome | `review-fixes.test.ts` P-015 (forced interleaving both ways); mutation check: removing the guard fails the test |
| P-016 | 2026-10-19 | **[HIGH, review]** Direct manual edits (`/edits`) bypass the action layer's value bounds and confirmation rules: quantity 99,999,999 is accepted and nothing blocks it at approval; delete/move need no confirmation although D-021 says significant changes do | One validation path for all changes | **Confirmed** by probe: bounds live only in `planAction`; `applyReviewOp` accepts any positive number | Move bounds into the review-op layer; route destructive ops through proposals or record the UI click as the confirmation | **Resolved 2026-10-19:** bounds (quantity 1–100,000, rate ≤ 10,000,000, > 0) enforced inside the review ops for every path; extracted out-of-range values are blocking issues (`QUANTITY_TOO_LARGE`, `RATE_TOO_LARGE`); destructive manual ops (delete/move line, remove retailer) are never applied directly — `/edits` returns a proposal that must be confirmed (OPEN-Q35 decided) | `review-fixes.test.ts` P-016; live API check |
| P-017 | 2026-10-19 | **[HIGH, review]** Two simultaneous uploads of the same file both succeed (two documents → possible duplicate orders) | Second upload refused as duplicate | **Confirmed** by probe: SHA-256 duplicate check and insert are separate steps | — | **Resolved 2026-10-19:** the repository refuses inserting a batch whose document hash is already active in the same organisation (unique constraint inside the atomic write); the losing upload's file is deleted | `review-fixes.test.ts` P-017; mutation check; live concurrent-upload check (200 + 409) |
| P-018 | 2026-10-19 | **[MEDIUM, review]** Reusing a `requestId` for a *different* edit silently skips it while the call reports success | Same key + different payload → error | **Confirmed** by probe: replay detection compares only the key | Store a request fingerprint; reject mismatches (409) | **Resolved 2026-10-19:** request fingerprints stored on audit events, proposals and transcriptions (audio SHA-256); same key + different payload → 409 `IDEMPOTENCY_KEY_REUSED`; identical retry → replay without re-applying | `review-fixes.test.ts` P-018; live check |
| P-019 | 2026-10-19 | **[MEDIUM, review]** Reverting a correction of an *unclear* value restores status "unclear" but the raw reading becomes the corrected value ("12" instead of "1?") | Exact previous state restored | **Confirmed** by probe: review ops cannot set `raw`; revert reuses `set_row_field` | Add a restore-snapshot op used only by revert | **Resolved 2026-10-19:** revert uses an internal `restore_field` op (not accepted by the public API) that restores status, value and raw reading; restoring the first AI reading also restores `source: extracted`; stale reverts are still refused | `review-fixes.test.ts` P-019 |
| P-020 | 2026-10-19 | **[LOW, review]** Structural changes (move/add/remove line) have no audit target, so an order's audit omits that a line was moved into it; proposal reject/expire and transcriptions are not audit events | Complete per-order history | **Confirmed** by probes | Return a structured change for structural ops; audit proposal decisions | **Resolved 2026-10-19:** structural ops return a structured change (target + before/after), so order audits include moves/additions/removals; proposal lifecycle is audited (`proposal_created`, `proposal_rejected`, `proposal_expired`, `proposal_superseded`), atomically with the proposal write. Transcriptions are not batch-bound and stay out of the batch audit (linked through the proposal's `transcriptionId`) | `review-fixes.test.ts` P-020 |
| P-021 | 2026-10-19 | **[LOW, review]** Other observations: concurrent transcriptions with the same `requestId` can both call the provider; uploads are fully read before the size check; proposals/transcriptions are never cleaned up; no rate limiting on command/voice endpoints (cost exposure once providers are enabled); the `mock` speech default script does not resolve to a real line | — | By code reading (not probed) | — | **Resolved 2026-10-19:** concurrent transcriptions with one `requestId` share one provider call; uploads refused early from `Content-Length`; proposals/transcriptions purged after 30 days (audit kept); per-user rate limit (default 20/min, in-process) on transcription and interpretation → 429 `RATE_LIMITED`; mock speech echoes the test sentence | `review-fixes.test.ts` P-021 |
| P-022 | 2026-10-19 | A malformed multipart upload body produced a generic 500 | Client error 400 | **Confirmed** during the live review check: `request.formData()` throws and was not mapped | — | **Resolved:** `readForm()` maps parse failures to 400 `BAD_REQUEST` for both upload endpoints | `http.test.ts` "request parsing" |
| P-023 | 2026-10-19 | Review page widened sideways (content 1152 px in a 1009 px window) | No page-level horizontal scroll | **Confirmed** in browser: a screen-reader-only label (`.visually-hidden`, absolutely positioned) in table headers escaped the tables' scroll boxes (missed by P-004) | — | **Resolved:** scroll boxes (`.group-body`, `.order-form .zone`) are `position: relative` | Browser: scrollWidth = clientWidth at 1024 px and 375 px |
| P-024 | 2026-10-19 | After closing the confirmation dialog, keyboard focus was lost (went to the page body) | Focus returns to the control that opened it | **Confirmed** in browser: the trigger button was disabled while the request ran, so it had already lost focus | — | **Resolved:** the page remembers the trigger and restores focus once the dialog closes and work finishes; falls back to the review heading if that control no longer exists | Browser: Escape-cancel returned focus to the Delete button; delete-confirm moved focus to the review heading |
| P-025 | 2026-10-19 | Native `confirm()` used past-tense wording and its OK could not be exercised by the test browser (any key resolved as Cancel) | Clear question; full browser test of cancel and confirm | **Confirmed** in browser | Keep native + stub in tests; in-page dialog | **Resolved** by D-026 | `confirm-dialog.test.tsx` (12 tests) + browser runs §J.0.4 |
| P-026 | 2026-10-19 | A retried "Cancel upload" request returned 409 `INVALID_STATE` instead of an idempotent success | Retry reports "already cancelled" as success | **Confirmed** by API check | Return error with a special code; return success with a flag | **Resolved 2026-10-19:** `cancel` returns `{ status: "cancelled", alreadyCancelled }`; a repeat (sequential or concurrent — a lost write race is re-read) changes nothing and writes no second audit event; cancelling after approval is still refused | `review-fixes.test.ts` P-026 (4 tests; mutation check: removing the guard fails 2); live API: 2 sequential + 3 concurrent repeats → 200, one `cancelled` event |
| P-027 | 2026-10-19 | Existing voice tests used a fake WAV ("RIFF" + 4 zero bytes + "WAVE" + text), which the new duration check correctly rejects | Test audio is valid WAV | **Confirmed** by the test run (10 failures) | Relax the check for unknown WAV (rejected: weakens the real guard) | Shared `src/lib/wav.ts`; tests use `textAsWav` (valid PCM header, text in the data chunk); the mock provider reads the data chunk | voice/backend/review-fixes tests |
| P-028 | 2026-10-19 | "Change Surf Excel … for Raju General Store" said "not found on this document" although Surf Excel is on the document (under Annapurna Stores) | Say where it is and let the employee pick it | **Confirmed** in browser | — | Resolver re-checks the whole document and offers the line with its retailer; the UI previews the picked line by id (retailer dropped) | `assistant.test.ts` "a product named under the wrong retailer" |
| P-029 | 2026-10-19 | After a voice confirmation dialog closed, keyboard focus went to the page body | Focus returns to the command box | **Confirmed** in browser: the text box was disabled while the request ran (same cause as P-024) | — | The panel refocuses the command box once the request finishes | browser check (§J.0.5 #3) |
| P-030 | 2026-10-19 | Dev server kept serving old command logic after code edits | New code after save | **Confirmed**: the service instance is cached across hot reloads (dev only) | — | Restart the dev server after server-side changes (no production impact) | — |
| P-031 | 2026-10-19 | With microphone permission denied the panel showed the raw browser text "Permission denied Nothing was changed." | Plain guidance | **Confirmed** in browser | — | `microphoneMessage()` maps NotAllowed/NotFound/NotReadable (and related) errors to plain sentences; explanation punctuation fixed | `voice-assistant.test.tsx` "microphone problems" |
| P-032 | 2026-10-19 | The offline mock echoed real microphone samples as an 88,000-character "transcript" | Mock refuses audio it cannot read | **Confirmed** in browser (synthetic tone) | — | Mock throws `EMPTY_TRANSCRIPT` ("cannot recognise real speech") for binary audio; text-encoded test WAVs still work | `voice.test.ts` "mock speech provider with real audio" |
| P-033 | 2026-10-20 | Gnani Stage A transcript "change colagate quantity to 34 raju general store" was not understood; "Set the quantity of Colgate to 30 for Raju General Store" was mis-slotted | Each part in its own slot; unclear input refused or questioned | **Confirmed** by probing the old rules: (1) the value was "everything after *to*", so without "for" it became "34 raju general store"; (2) the first rule treated "of" as a retailer preposition, giving product "the", retailer "Colgate", value "30 for Raju General Store"; (3) compound number words ("thirty four") stayed text; (4) the parser ignored the document's retailer names. The server would have refused all of these values, so no wrong data was possible, but the employee got no useful answer | — | Slot parser (D-032) | `parser.test.ts` |
| P-034 | 2026-10-20 | Gaps found in the safety review after Stage B: (1) a spoken quantity was applied by a generic "Apply" click — the server did not check that the employee confirmed that number; (2) a misheard number could only be cancelled and re-spoken, not corrected; (3) a recording could not be discarded while listening; (4) with the offline mock, real recordings gave no information about the audio | Explicit number confirmation, correction, discard, diagnosable recordings | **Confirmed** by code review | — | D-033: server-enforced `confirmedValue`, `/correct` endpoint, number field in the dialog (empty when possibly misheard), "Discard recording", mock recording check, development download | `quantity-safety.test.ts`, `voice-assistant.test.tsx`, `voice.test.ts` |
| P-035 | 2026-10-22 | **P1 (audit):** two simultaneous agent starts both succeeded — two active tasks for one user | Exactly one active task per user | **Confirmed** by probe and code: `start()` listed the user's tasks, then inserted in a separate step; storage only checked the task id | Check-then-insert in the service (not atomic) | Storage-level atomic insert `insertAgentTask(task, events, requestId, now)`: the active-task check (`isActiveTask`: not finished, not interrupted) and the insert with its audit event happen in one `exclusive` section; refused inserts write nothing; a concurrent start with the same requestId returns that task. **Limit:** the JSON adapter serialises within one server process only — two processes sharing the file are not protected (needs a database constraint/transaction) | `agent-concurrency.test.ts` "P1"; HTTP: 5 simultaneous starts → one 200, four 409, one task, one start event |
| P-036 | 2026-10-22 | **P2 (audit):** cancelling while a document was being read reported "Nothing further was done" although the read completed (document `in_review`) | The outcome lists what was actually done | **Confirmed** by probe and code: (1) cancel built its outcome from its own earlier snapshot and saved first; the worker's next save then failed, so its progress was never stored; (2) a step's first save (the claim) persisted the *waiting* state, so a cancel during the step could not see that work was running | Changing the message only (rejected: the state was wrong too) | Each step now saves its move into a working state with a lease **before** any tool runs (`begin`). Cancel on a working task records `cancelRequested` (`agent_cancel_requested`); the worker finishes the operation in progress, starts nothing new, merges what it did into the stored task and closes it as `cancelled` (approving → cancelled added to the state machine). Every report uses per-document `done` entries (read, changed, drafts created). Cancel while waiting → immediate, with the same accurate report; cancel of an interrupted task re-reads the documents first; a cancel after the work finished is refused and the result stands | `agent-concurrency.test.ts` "P2"; UI test for "Cancelling…" → final outcome |
| P-037 | 2026-10-22 | Found in the final P1/P2 verification: (R1) **retrying an old task while a newer task was active left two active tasks** — the one-active-task rule was enforced only on insert, not when a retry re-activated a task (a plain sequence, not only a race; an existing test even asserted it); (R5) the lease was set only on state changes, so a long run that kept saving (≈ 4.5 min in the probe) was shown as **interrupted** and could be taken over by a retry, cancel or new start; (R2) when the worker closed a requested cancellation, the "cancellation requested" note was missing from the task's activity log (the audit event was present) | Invariant holds on every write; a working task is never mistaken for an interrupted one; log matches audit | **Confirmed** by probes (2 active tasks; `interrupted: true` while working) | — | `saveAgentTask(…, now)` refuses, inside the storage lock, to save a task that would be active while the owner has another active task (`TASK_ACTIVE`, nothing written); every checkpoint of a working task renews its lease; the worker adds the cancel-request note when merging. The test that asserted two active tasks was corrected | `agent-concurrency.test.ts` "found in final verification"; mutants M7–M9 fail without each fix |

---

## I. Known Constraints and Open Questions

### I.1 Extraction provider risks (decision pending, recorded 2026-10-18)

**Privacy**
- Using any hosted vision model means sending the full uploaded image/PDF (retailer names, products, quantities, rates, possibly phone numbers or salesperson names) to that provider. Nothing is redacted or cropped first.
- Must verify before real data is sent: the provider's commercial data-use terms (training use, retention period, zero-data-retention availability), processing region vs. any Indian data-protection obligations (DPDP Act applicability — legal review, not an engineering call), and whether the distributor consents.
- The server-side fallback (`fallbacks: "default"`) could route a declined request to another model; verify it stays within the same provider and terms.
- Locally, uploads are stored unencrypted under `.data/` with no authentication (D-012).
- **Rule until approved:** no real retailer documents go to any external provider. Evaluation uses synthetic slips (fake store and product names, written by the team).

**Cost** (prices verified 2026-10-18 from `platform.claude.com/docs/en/about-claude/pricing`; token figures are estimates to verify)
- `claude-opus-5-5`: $4 per million input tokens, $20 per million output tokens. Alternatives on the same page: Sonnet 5.5 $2 / $10; Haiku 5.5 $0.10 / $0.50 (≤100k-token prompts). Prices can change; re-check before budgeting.
- Input per call ≈ image tokens + prompt/schema. Vision docs (2026-10-18): high-resolution tier ("Claude 4.7 and later") caps an image at ~4,784 tokens; a 1000×1000 image ≈ 1,296. **Verify that Opus 5.5 uses the high-res tier** and measure the prompt/schema size.
- Output per call = JSON (grows with row count) **plus thinking tokens**, which are billed as output and are always on for Opus 5.5. Upper bound per attempt is set by `max_tokens: 16000` → at most $0.32 output per attempt, plus input (~6k tokens ≈ $0.024 if the estimate holds). Typical cost is unknown until measured on synthetic slips via `response.usage`.
- Multipliers: manual retries, SDK automatic retries (verify whether failed requests are billed), refusal fallbacks (billed at the fallback model's rate).
- Limiting levers: lower `max_tokens`; lower `effort`; cheaper model (accuracy trade-off, user decision); per-day/per-org extraction cap in the app (not built); spend limits on the provider account/workspace (verify what the Console offers); a dedicated API key per environment; logging `usage` per batch (not built).

**Accuracy**
- Never measured: no real or synthetic slip has been processed by a real model (P-006). Risks: handwriting, Hindi/English mixing, abbreviations, smudges, rows attributed to the wrong store, numbers misread (7↔1, 0↔6).
- Mitigations already built: presence states (unclear ≠ guessed), blocking validation, unassigned-row bucket, mandatory human review and revision-bound approval.
- Needed before go/no-go: a labelled synthetic test set (e.g. 10–20 slips covering single/multi-store, unclear quantities, missing units) and field-level accuracy targets (OPEN-Q24).

### I.2 Preparing a sanitized real salesperson slip (procedure for a later controlled test)
Goal: test real handwriting and layout **without exposing real retailer data**. Do this only after distributor consent and provider approval.
1. **Consent:** get the distributor's written OK to use a slip for testing.
2. **Choose slips** that represent reality: one single-store slip, one multi-store slip, one messy slip (corrections, abbreviations, Hindi).
3. **Redact physically before photographing** (preferred over digital editing): photocopy the slip, then cover store names, phone numbers, GSTIN, addresses and any person names on the copy with paper strips and write a neutral code on top (e.g. "STORE-A", "STORE-B"). Keep products, quantities, units, rates and layout untouched — they are what we test.
   If redacting digitally instead: paint over with solid opaque boxes and **flatten/export a new image** (not a layer or annotation that can be removed).
4. **Photograph** like the accountant would: phone camera, daylight, whole page, no flash glare; ≤ 5 MB (current limit).
5. **Strip metadata:** remove EXIF (location/GPS, phone model) — e.g. on macOS export from Preview with location removed, or re-save the image without metadata. Verify nothing identifying remains in the file name.
6. **Store locally only** in `eval/private/` (git-ignored since 2026-10-18; never committed or pushed), never in the shared repo or chat tools.
7. **Write the answer key** by hand (same format as `eval/synthetic/cases.json`: per store, rows of product/qty/unit/rate/discount, with `unclear`/`na` where appropriate) — this is what accuracy is measured against.
8. **Run** the evaluation only for the approved provider, with `--allow-paid`, and record results in §J.0. Delete the provider-side copies if the provider offers it.

| ID | Question / unverified assumption | Blocks | Owner |
|---|---|---|---|
| OPEN-Q1 | ~~Which billing software?~~ **Partly answered 2026-10-18:** Diamond Financial Accounting System (Windows desktop), at distributor BEHARI LAL MOHAN LAL. Still needed: version, vendor/developer contact, database engine. | §E.8, D-004 | User |
| OPEN-Q2 | Native screenshots (not phone photos) of the **Sale/Invoice** screen (empty, filled, item lookup, party lookup, saved), full grid columns, and keyboard tab order | §C design tokens, D-005 | User |
| OPEN-Q3 | Does Diamond support any import (Excel/CSV/XML/Tally-style), an API, or documented database access? Can its vendor add one? | D-004 | User / vendor |
| OPEN-Q15 | Are salesperson orders entered on the **Sale/Invoice** screen (expected) rather than the Purchase/Bill screen shown? Are its fields the same? | §C.2, §B.1 | User |
| OPEN-Q16 | Unit of measure for `Qnty` (pieces / boxes / cases)? Where is it defined (Items Setup)? Do salespeople write different units than the software uses? | §F.2 | User |
| OPEN-Q17 | Meaning of the per-line `Purchase Type` dropdown (`PURC FRE…`) and the `Vat Type` options; how free goods are entered; when E-Invoice is generated and whether edits are allowed afterwards | §F.0, §F.4 | User |
| OPEN-Q18 | Which fields does the operator actually type vs. let the software calculate (esp. Rate, Net Rate)? Best answered by watching/recording one real entry | §C.3, D-011 | User |
| OPEN-Q19 | Can we get an export of the item master (I Code, name, rate, GST %, unit) and party master (ID Code, name, area) from Diamond? Needed for matching | §F.1, §F.3 | User |
| OPEN-Q4 | Which Gnani APIs and docs are available (STT, TTS, voice agent; streaming vs batch; languages; auth; pricing/limits)? | §D.4, §E.6 | User |
| OPEN-Q5 | Languages operators will speak (Hindi, English, Hinglish, regional?) | Voice config | User |
| OPEN-Q6 | Sample salesperson documents (handwritten? printed? formats?) for extraction benchmarking | D-007 | User |
| OPEN-Q7 | Which LLM/vision provider is approved for extraction and agent orchestration? *Proposed:* Claude (`claude-opus-5-5`) per D-014 — awaiting approval and credentials. | §E.5, §E.7 | User |
| OPEN-Q8 | Pricing rules: price lists, retailer-specific rates, schemes, free goods, discounts, GST | §F.4 | User |
| OPEN-Q9 | Source of master data (products, retailers, units) and how it's synced from billing software | §F.1–F.3 | User |
| OPEN-Q10 | Thresholds for "consequential financial change" requiring review | §F.9, Use Case B | User |
| OPEN-Q11 | Roles/permissions model at distributors | §E.9 | User |
| OPEN-Q12 | WhatsApp provider for Phase 2 | §E.10 | Later |
| OPEN-Q13 | Should the project be initialized as a git repository (recommended) and should the folder's trailing space be removed? | Tooling | User |
| OPEN-Q14 | Data residency / privacy requirements for retailer and financial data (hosting region) | Supabase region, LLM provider | User |
| OPEN-Q20 | Supabase project (URL, keys) for replacing the local adapters; who are the first users and roles? | D-012 production readiness | User |
| OPEN-Q21 | Is per-retailer header data needed beyond the seven fields (e.g. salesperson name, beat/route, slip number → `Bill No.`)? | §B.0.2, order header | User |
| OPEN-Q22 | Should Scheme % / Discount % be filled from the slip's discount text automatically (e.g. "5%" → Dsc %), or always by the accountant? Currently left blank and shown as slip text | §F.0, D-011 | User |
| OPEN-Q23 | **Answered 2026-10-18:** user is making the repo **private** before the first push; push proceeds only after privacy is verified. Original question: the target GitHub repo is **public**. The commit contains the distributor's name (`BEHARI LAL MOHAN LAL` in DESIGN.md §C.1) and a photo of their accounting screen. Make the repo private, or remove/redact these before the first push? | First push | User |
| OPEN-Q24 | Accuracy acceptance targets for extraction (field-level %, max tolerated wrong-store assignments = 0?) and the synthetic test set to measure them | D-014 go/no-go | User |
| OPEN-Q25 | ~~Default when no provider is configured?~~ **Answered 2026-10-18: `disabled`** (D-017). | P-007 | User |
| OPEN-Q26 | Manual-entry baseline: how long does an accountant take today per slip / per retailer (needed to judge the time criterion)? | §J.0 | User |
| OPEN-Q27 | Is the existing Gemini key's Cloud project billing-enabled (paid quota)? Unpaid usage lets Google use content and human reviewers read it. Determines whether anything beyond synthetic slips may ever be sent | First real Gemini call (§E.11) | User |
| OPEN-Q28 | Gnani pricing, rate/concurrency limits, free/trial tier (not in docs.gnani.ai) | Gnani activation | User / Gnani |
| OPEN-Q29 | Gnani data handling: retention of audio/transcripts, training use, processing location (not in the public docs) | Any real voice use | User / Gnani |
| OPEN-Q30 | Which Gnani interface/credentials apply to your account: current `api.vachana.ai` API key, or the older `asr.gnani.ai` token + access key + certificate (GitHub) | Gnani adapter | User / Gnani |
| OPEN-Q31 | Frontend recording format: Chrome records WebM (unsupported by Gnani) — record OGG/M4A/WAV in the browser, or convert server-side (adds a dependency)? | Frontend voice | Frontend phase |
| OPEN-Q32 | Real authentication and organisation membership (Supabase Auth + RLS) before any deployment; the dev identity is not authentication | Deployment | User |
| OPEN-Q33 | Should approved draft orders be editable (same action layer and audit), or stay immutable until a Diamond hand-off exists? Currently immutable | Post-approval edits | User |
| OPEN-Q34 | Hindi/Hinglish voice commands: the offline rule grammar is English-only; production interpretation needs the Gemini interpreter (approval + testing on synthetic commands) | Voice in Hindi | User |
| OPEN-Q35 | ~~Manual destructive edits~~ **Answered 2026-10-19: server-side confirmation required** (implemented, P-016). Original: Manual destructive edits (delete/move line, remove retailer) from the review UI: require a server-side proposal + confirmation like voice, or treat the UI click as the confirmation and record it? D-021 currently says confirmation is required, but `/edits` does not enforce it (P-016) | P-016 fix | User |
| OPEN-Q36 | ~~Roles~~ **Answered 2026-10-19: every organisation member may approve for now** (revisit with real auth, OPEN-Q32). Original: Roles inside an organisation: may every member approve drafts, or only designated approvers? No roles exist yet | Authorization | User |
| OPEN-Q37 | Real microphone test: record a few commands in Chrome/Edge/Safari on the target office PCs (quiet and noisy) and check WAV size/duration and permission prompts. Needs a person speaking; no provider call needed with `SPEECH_PROVIDER=mock` (transcript will be meaningless), so it is best combined with the approved Gnani test | Voice | User |
| OPEN-Q38 | Gnani maximum audio length: docs say 60 s (overview) and 30 s (API reference). We enforce 30 s server-side and stop recording at 25 s. Confirm with Gnani or in the controlled test | Voice | Gnani / controlled test |
| OPEN-Q39 | "Undo" twice re-applies the change (undoing the undo). Acceptable, or should undo walk further back through history? | Voice UX | User |
| OPEN-Q40 | Controlled Gnani test: Stages A–B done (§J.0.6) — key works, latency fine, but "30 for" → "34" is reproducible, end to end 5/9, one wrong proposal with boosting. Decide next step (OPEN-Q41) before Stage C | Voice | User approval |
| OPEN-Q41 | ~~How to make spoken quantities safe~~ **Partly answered 2026-10-20 (D-033):** every spoken/typed number must be confirmed or typed, and can be corrected before applying. Still open: test real voices (Stage C) to separate synthetic-voice effects from Gnani errors; add spelling variants to `bias_list` (e.g. "Ashirvad") | Voice safety | User |
| OPEN-Q42 | Browser resampling uses a simple average (box filter): content above 8 kHz aliases into the band at −6 to −10 dB. Replace with a proper low-pass (windowed-sinc) before decimation? Measure first with real recordings (Stage C) | Voice audio quality | Decide after Stage C |
| OPEN-Q43 | Agent: should the same retailer on two slips of the same day be flagged (or combined) before approval? Currently two separate drafts, not flagged | Agent Phase 2 | User |

---

## J. Testing and Acceptance Criteria

Status: **[NOT IMPLEMENTED]** — targets are proposed and need numeric confirmation from the user where marked.

### J.0 First-use-case success criteria and how they are measured (2026-10-18)
| Criterion (brief §8) | Measure | Tooling | Status |
|---|---|---|---|
| Retailer identification accuracy | matched retailers / expected | `npm run eval` (`scoreExtraction`) | Harness ready; **no real model measured yet** |
| Product name / quantity / unit / price accuracy | per-field correct / total on matched rows (normalised: numbers, Devanagari digits, unit synonyms) | `npm run eval` | Harness ready |
| Correct grouping by retailer | correctly grouped rows / expected; **wrong-store rows** (row under a different existing store — target 0) | `npm run eval` | Harness ready |
| Corrections required | review edits per batch | `batchMetrics().corrections`, shown after approval, stored as `source.correctionCount` | Implemented |
| Time vs manual entry | review seconds (extraction completed → approval) | `batchMetrics().reviewSeconds` | Implemented; **manual baseline not yet measured** (OPEN-Q26) |
| Duplicate / incorrect orders | orders per approval; idempotency tests | tests "duplicate submissions" | Implemented & tested |
| Traceability to source | every draft has `source` + corrections | tests "traceability" | Implemented & tested |
| Recovery from extraction / validation / storage failures | failure-injection tests | tests "extraction failures", "storage and database failures" | Implemented & tested |

**Eval run 2026-10-18 (v0.7, `npm run eval`):**
| Provider | s01 | s02 | s03 | s04 | s05 | Totals |
|---|---|---|---|---|---|---|
| `synthetic` (answer keys) | 1/1 stores, 4/4 rows | 3/3, 6/6 | 2/2, 4/4 | 2/2, 3/3 | 1/1, 2/2 | 100% retailers, rows, grouping; 0 wrong-store; 100% qty/unit/rate/scheme |
| `fixture` (ignores document) | 0/1, 2/4, 2 wrong-store | 0/3, 1/6 | 0/2, 0/4 | 0/2, 0/3 | 0/1, 1/2, 1 wrong-store | 0% retailers, 21.1% rows, 0% grouping, 3 wrong-store |
| `disabled` | error | error | error | error | error | 5 errors (expected) |
| `claude` | refused without `--allow-paid` | | | | | not run |

**What the eval measures:** for each synthetic slip, whether each expected store is found (exact name after normalisation), whether each expected product row is found, whether it sits under the right store (or correctly unassigned), wrong-store placements, and per-field agreement for quantity, unit, rate and discount/scheme — using the same normalisation as the app (Devanagari digits, unit synonyms, case/punctuation).
**What it does not measure:** real handwriting or real layouts (the slips are font-rendered and clean); accuracy of any AI model (no model has been run — the 100% only proves the harness and the answer keys agree); fuzzy/near-miss names (a one-letter difference counts as wrong, no partial credit); the delivery/instructions field; extra notes; latency and cost; how much the employee's review effort is reduced; behaviour on large or multi-page documents; statistical confidence (5 slips is a smoke test, not a benchmark).

Synthetic set (`eval/synthetic/cases.json`, images via `npm run synthetic:render`, macOS only): s01 single store clean · s02 three stores · s03 row not attributable to a store · s04 illegible quantity, missing unit, N/A scheme, rates · s05 Devanagari store name and digits. All store names fictional. Baselines on 2026-10-18: `synthetic` provider 100% (harness check only); `fixture` provider (ignores the document) 0% grouping, 3 wrong-store rows — confirms the scorer detects errors. **Real accuracy requires an approved provider (D-014) and `--allow-paid`; the eval script refuses paid providers otherwise.**

### J.0.1 Offline vs real evaluation results (v0.9)
`npm run eval` writes to **`eval/results/offline/`** when no AI read the images (`synthetic`, `fixture`, `disabled`) and to **`eval/results/real/`** when a real model did. Each file records `kind`, provider, model, `syntheticOnly: true`, per-slip scores, errors and token usage. Earlier result files (all offline) were moved into `offline/`. `--case <id>` limits a run to one slip. Real runs print token totals and a **conservative** paid-tier cost estimate (input × input price + (output + thinking) × output price; may double-count if Google's output count already includes thinking — check against AI Studio Dashboard → Usage).

### J.0.2 Controlled Gemini test plan — AWAITING APPROVAL (no call made)
| Item | Plan |
|---|---|
| Command | `npm run eval -- --provider gemini --allow-paid --case s02-three-stores` (exactly **1 request**) |
| Model | `gemini-3.8-flash` (stable; image + PDF input; structured outputs supported — model page, 2026-10-19) |
| Charge | **Unknown until the user confirms the billing tier (OPEN-Q27).** Free tier: $0 but Google may use the content and humans may review it (acceptable only because the slip is fictional). Paid tier: list price $0.75 / $3.75 per 1M input / output tokens (incl. thinking) until 31 Dec 2026 → estimated ≈ $0.01–0.03, hard upper bound ≈ $0.06 (2.6k input + ≤16k output). |
| Document sent | `eval/synthetic/images/s02-three-stores.png` (1110×876 px, ~1.0 MB, SHA-256 prefix c936052c…): a generated, fictional slip with 3 fictional stores (Annapurna Stores, Raju General Store, New Bharat Kirana), 6 product rows using real FMCG brand names, salesman "A. Kumar (test)", date 17/10/2026 |
| Data transmitted to Google | that PNG (base64), the shared extraction instructions (~2.3k chars), the user prompt, the JSON response schema, model id and generation settings, `store: false`; the API key in the `x-goog-api-key` header; normal request metadata (IP address, SDK version). **Nothing else**: no `.data/` uploads, no repo files, no real retailer data. |
| Expected output | 3 retailer groups in order with 2 / 3 / 1 rows; quantities 4, 2, 24, 1, 3, 5; units pkt, cs, pcs, box, box, bag; rates 135, 48, 245 present, others missing; schemes "1+1 free" and "5%"; instructions "Deliver before 10 am" and "Collect old crates" |
| Success criteria | Hard: valid schema output; 3/3 retailers; 6/6 rows; **0 wrong-store rows**; no invented values (missing stays missing). Soft: quantity and unit 100%, rate and scheme ≥ 5/6. Any failure is recorded in §H, not hidden. |
| If it fails | Error is shown and saved in `eval/results/real/`; the app is unaffected (provider stays `synthetic`/`disabled`); manual entry always works. |
| After | Report results and tokens; ask before running the other 4 slips; ask separately before ever setting `EXTRACTION_PROVIDER=gemini`. |

### J.0.3 Backend-phase tests (v1.0, 2026-10-19; all offline with mocks/fakes)
| Required scenario | Where |
|---|---|
| Valid voice commands (spoken example → exact structured action → proposal → confirm) and typed commands | `backend.test.ts` "valid voice command…" |
| Ambiguous retailer / product, product at several retailers, unknown names, unsupported sentences | `backend.test.ts` "ambiguity → clarification" |
| Invalid quantities (negative, zero, text, too large), unknown unit by voice, blanking required fields | `backend.test.ts` "validation of values and fields" |
| Disallowed fields, extra keys, financial/finalising actions | same |
| Wrong order: proposal via another document, foreign ids, stale proposal, after approval, expiry | `backend.test.ts` "targeting the wrong order" |
| Duplicate requests: racing confirmations, retried edits (`requestId`), retried transcription (no second provider call) | `backend.test.ts` "duplicate requests and retries" |
| Unauthorized access across organisations (12 operations) and per-org duplicates | `backend.test.ts` "authorization…"; auth guard in `http.test.ts` |
| Gnani failures (401/403/429/400/5xx/network/empty/invalid body), request shape, key redaction | `voice/voice.test.ts` |
| Speech errors at service level, WebM/unknown audio, unsupported language | `backend.test.ts` "speech and extraction failures" |
| Gemini extraction failure → audit event, no extraction record, manual entry | same + `gemini.test.ts` |
| Gemini command interpreter (fake client): mapping, unsupported, invalid output, API errors, names-only prompt | `voice/voice.test.ts` |
| Separate drafts per retailer after voice changes; empty retailer blocks approval | `backend.test.ts` "separate drafts…" |
| Audit trail completeness, immutable extraction record, rollback (revert) and refused reverts, order audit | same |
| Response envelope, error mapping without internals | `http.test.ts` |

### J.0.4 Browser verification of confirmations (2026-10-19, built-in browser, dev server, synthetic slips; data checked through the API after each step)
| # | Flow (real clicks / keys) | Expected | Observed |
|---|---|---|---|
| 1 | Delete line → dialog → mouse **Cancel** | No data change | Dialog: "Delete the line "Vim Bar 150g" for Shree Ganesh Kirana? It will be removed from this order."; revision and all 4 lines identical; audit `proposal_created`, `proposal_rejected` |
| 2 | Keyboard: focus Delete, Enter → dialog (focus on Cancel) → **Escape** | No data change; focus back on Delete | As expected |
| 3 | Delete line → mouse **Delete line** | Only that line removed | Revision 1→2; only "Vim Bar 150g" removed; other 3 lines identical; audit `delete_row` (target row); focus to review heading |
| 4 | Retailer dropdown → Unassigned → Tab to **Move line**, Enter | Only that line moved | Revision 2→3; only "Tata Salt 1kg" moved to Unassigned (qty/unit unchanged); approval blocked by `UNASSIGNED_ROWS`; audit `move_row` |
| 5 | Assistant **Cancel** → dialog → mouse **Keep upload** | Nothing changes; nothing sent | Status, revision, review data, file, extraction record, audit count all unchanged (no request sent); focus back on Cancel |
| 6 | Assistant **Cancel** → mouse **Cancel upload** | Soft cancel (D-027) | Status `in_review`→`cancelled`; revision unchanged; review data, file (hash verified) and extraction record kept; no orders; exactly one audit event `cancelled` (actor dev-user, manual); UI shows "Cancelled" and hides editing |
| 7 | After cancel: edit, command, approve (API) | Refused | All 409 `INVALID_STATE` |
| 7b | After cancel: repeat cancel — 2 sequential + 3 concurrent requests (v1.3, after P-026 fix) | Idempotent success, no change | All 200; `alreadyCancelled: true`; still exactly one `cancelled` audit event; revision and data unchanged |
| 5b/6b | Re-run of Keep upload and Cancel upload on a fresh synthetic document after the P-026 change (real clicks) | As 5 and 6 | Keep: nothing changed, no request; Cancel: status `cancelled`, data/file/extraction kept, one audit event |
| 8 | Re-upload the same file after cancel | Allowed (dialog promise) | New document created |
| 9 | Earlier native-dialog run (before D-026), Escape and Enter | — | Both resolved as Cancel (no data change); OK could not be exercised → replaced (P-025) |

**Limitations:** buttons were reached by coordinates/keyboard in the built-in browser (not a scripted end-to-end suite — no Playwright yet); one screenshot did not show the dimmed backdrop although its computed style and click-blocking were verified (later screenshots show it); only Chromium-based browser tested.

### J.0.5 Voice assistant tests and verification (v1.4, 2026-10-19; offline, outbound network blocked)
Automated (242 tests in 14 files at v1.4; 246 at v1.5, all passing; `tsc` and `next build` pass; no Gnani/Gemini key text in `.next/static`):
| Required scenario | Where |
|---|---|
| Whole flow with the mock provider: audio (valid WAV) → transcription → interpretation → proposal → confirm → change, for all seven brief commands | `src/server/voice/assistant.test.ts` "the seven supported commands" |
| Quantity update by voice, audited with `via: "voice"` and the proposal id; nothing changes before confirmation | same, test 1 |
| Ambiguous retailer ("Sharma Store") and product ("oil"), unknown product, product named under the wrong retailer (offers where it is), "this product" with no / foreign selection | same, "ambiguity…" and "a product named under the wrong retailer" |
| Invalid quantities (negative, zero, text, too large) → `VALIDATION_FAILED`, `command_rejected` audit, no change | same |
| Destructive command cancelled → proposal rejected (audited), data unchanged, later confirm refused | same, test 4 |
| Undo: own field change, own move; another user's change is never undone | same, tests 5 and 5b |
| "Approve this order": blocked document explained (audited), clean document waits for the normal approval step; one draft per retailer | same, test 7 |
| Financial / posting requests refused | same |
| Retries: same transcription `requestId` → one provider call; same command `requestId` → same proposal, no second interpretation; key reused for another command → 409; double confirm applies once | same, "retries…" |
| Other organisation: transcription, document (incl. `batchId` hint) and proposal → `NOT_FOUND` | same |
| WAV over 30 s refused before the provider is called; provider timeout / unavailable / empty → `SPEECH_FAILED` with reason | same, "audio and provider failures" |
| Gnani adapter: documented fields, key only in `X-API-Key-ID`, `bias_list`, timeout message, key never in errors | same, "Gnani adapter" |
| Phrasing variants for the seven commands; unsupported sentences | `src/server/voice/voice.test.ts` |
| WAV encoding (16 kHz mono PCM16, clipping), duration parsing, bias list rules | `src/lib/wav.test.ts` |
| UI: states shown, screen updated **only** with the server's view after a confirmed change; cancel → reject, no update; failure → retry with the same `requestId`; recording → transcription → command with selected line; clarification pick → preview by id; answers; approval through `/confirm` | `src/components/voice-assistant.test.tsx` |

Browser (built-in browser, dev server with `SPEECH_PROVIDER=mock` and a scratch `DATA_DIR`, synthetic slip s02; values checked through the API after each step):
| # | Flow | Observed |
|---|---|---|
| 1 | Typed "Change Colgate quantity to 30 for Raju General Store" | Dialog "Change the quantity of "Colgate 100g" from "24" to "30"?"; API still 24 while open; Apply → 30, "Completed successfully", audit `proposal_created` + `set_row_field` |
| 2 | Click a line, then "Remove this product from the order." | Panel shows the selected line; dialog names "Dettol Soap 75g" at Raju General Store; Cancel → 6 lines, revision unchanged, `proposal_rejected` audited |
| 3 | "Undo my last change." | Dialog "Undo the change to the quantity of "Colgate 100g": restore "24""; Apply → 24 with source back to AI; focus returns to the command box |
| 4 | Audio through the API (mock provider, WAV with the text as data): move, wrong-retailer product, invalid quantity, two questions, approve, invoice request, "this product" without selection | Proposal / clarification / `VALIDATION_FAILED` / answers / `approval_requested` / unsupported / clarification; revision unchanged throughout |
| 5 | Product under the wrong retailer → candidate button → dialog → Cancel | Candidate "Surf Excel 1kg — Annapurna Stores"; dialog for that line; nothing changed |
| 6 | "Approve this order." → dialog → Cancel | Dialog says draft orders only, nothing invoiced/posted/paid; status stays `in_review`, 0 orders |
| 7 | 375 px width | No horizontal page scroll; controls wrap |

**v1.5 additions (2026-10-19):**
| # | Flow | Observed |
|---|---|---|
| 8 | Built-in browser microphone | Device present, permission **denied** by the browser pane → panel shows "Microphone access is blocked… type the command instead. Nothing was changed." (P-031) |
| 9 | Real recorder with a synthetic 440 Hz tone in place of the microphone, stopped by hand after ~3 s | WAV `audio/wav`, RIFF/WAVE, 16 kHz, mono, 16-bit, 2.9 s, 92 KB, expected amplitude; upload carried `batchId` and `requestId`; states Listening → Transcribing → Understanding → Failed (mock cannot read real audio, P-032) |
| 10 | Same, not stopped | Recording stopped itself; uploaded WAV 24.9 s; server accepted it; mock refused real audio with a clear message; revision unchanged |
| 11 | Text-encoded WAV through the API: "Set Good Day quantity to 3" | Transcribed by mock → proposal (quantity still 2) → retry returned the same proposal → confirm → 3; second confirm `alreadyDecided`; audit `proposal_created` and `set_row_field` with `via: voice` |

**Not verified:** real microphone capture (browser automation cannot speak; the recorder is covered by unit tests of the encoder and an injected recorder in UI tests) — OPEN-Q37; any real Gnani or Gemini call (not approved).

### J.0.6 Controlled Gnani test — Stage A (1 call) and Stage B (20 calls) done; Stage B FAILED the pass criteria; Stage C not run
**Goal:** prove the key works and measure, on fictional commands only: transcript accuracy (word error rate) for product/retailer names, whether `bias_list` helps, whether the seven brief commands are understood after transcription, latency, error behaviour, and real cost.

**Test material (prepared, offline):** `eval/voice/cases.json` + `eval/voice/clips/v01–v10.wav` — 10 commands generated with macOS voices Rishi, Tara, Aman (Indian English) and Lekha (Hindi), 16 kHz mono WAV, 1.0–4.6 s each, **21.6 s in total**. Each command lists its expected entities (exact quantity, product, retailer as on the slip) and the words that must be heard. Quantities covered: 30 (v01), 300 spoken as "three hundred" (v08), 13 (v09). v08 and v09 were re-generated on 2026-10-20 to cover 300 and 13; v01 is unchanged, so its real Stage A transcript (`eval/voice/known-transcripts.json`) can be replayed offline. Names come from synthetic slip s02 (fictional). No person is recorded; no real customer data. Listen with `afplay eval/voice/clips/v01.wav`.

**Stage A — one call (key check).** You set nothing in `.env.local` (`SPEECH_PROVIDER` stays empty). Command:
`npm run voice-eval -- --allow-paid --max-calls 1 --case v01`
→ 1 request, 3.5 s of audio. Stop here if the result is `AUTH` (key rejected) or anything unexpected.

**Stage B — full set, with and without word boosting.**
`npm run voice-eval -- --allow-paid --max-calls 20 --compare-bias`
→ 20 requests (10 clips × 2), 43.3 s of audio (see "Final Stage B plan" below).

**Stage C (optional, separate approval) — your own voice in the app.** Set `SPEECH_PROVIDER=gnani` in `.env.local`, restart the dev server, open a synthetic document in your normal Chrome/Edge at `http://localhost:3100`, allow the microphone, speak at most 5 commands (≤ 5 requests, each ≤ 25 s). Then switch off (below).

**Expected cost:** Gnani publishes no official price list for this API (OPEN-Q28). A Gnani blog quotes STT at **₹30 per audio hour** (unverified for your account). A + B = 45.4 s of audio ≈ **₹0.40**; worst case if every request is billed as a full minute: 21 minutes ≈ **₹10.50**. Stage C adds at most 5 requests (≤ ₹2.50 worst case). Check your Gnani dashboard balance before and after Stage A to learn the real billing unit.

**Safeguards:** the script refuses to run without `--allow-paid`; `--max-calls` (default 1, maximum 20) is checked before anything is sent; it stops at the first `AUTH`, `RATE_LIMITED`, `UNAVAILABLE` or `TIMEOUT` (no retries); only the 10 synthetic clips can be sent; the key is read from `GNANI_API_KEY`, sent only as `X-API-Key-ID`, never printed or saved; results go to `eval/results/voice/real/` (git-ignored) and contain transcripts, timings and Gnani request ids only. The app itself stays `disabled` during Stages A–B.

**Scoring (v1.9, `src/eval/voice-score.ts`)** — four layers per clip, reported separately for baseline and word boosting on the **same audio bytes**:
| Layer | Measures | Counts as an error |
|---|---|---|
| 1. Transcription | WER against the reference text; exact transcript; **quantity heard exactly** (the only number in the transcript equals the expected one); **product words heard**; **retailer words heard** | "34" for "30", two numbers, "colagate" for "Colgate", a different retailer |
| 2. Parsing | intent and slots from the rule parser | wrong intent, wrong quantity slot, "this product" not recognised |
| 3. Entity resolution | parsed names resolved against the slip (pure `planAction`/`resolveRetailer` on an in-memory copy): product line, retailer, proposed quantity | clarification, wrong line or retailer, wrong proposed value |
| 4. End to end | the app would propose exactly the intended change (or answer the intended question) | any of the above that changes the proposal |
| Strict | end to end **and** every number and name heard exactly | a misspelling rescued by fuzzy matching ("hide and sik") |
A command the parser accepts is **not** a success unless it also resolves to the intended line, retailer and quantity: replaying Stage A's "change colagate quantity to 34 raju general store" scores quantity ✗, product ✗, retailer ✓, parsed ✓, resolution "clarification (product, not_found)", end to end ✗. Also recorded per request: latency, errors, Gnani request id. v10 (Hindi) is scored on transcription only (OPEN-Q34).

**Pass criteria (proposed, per mode):** key accepted; quantity heard exactly 3/3; end to end ≥ 8/9; no wrong proposal (a proposal whose product, retailer or quantity differs from the intended one — clarifications are acceptable, wrong proposals are not); no request over 5 s. Word boosting is worth enabling if it improves product/retailer words heard without lowering any other score. A fail does not block the offline features — it decides whether to tune `bias_list`, use the Gemini interpreter, or revisit the provider.

**Stage A result (run 2026-10-19 17:17 UTC, approved by the user; exactly 1 request, no bias list):**
| Clip | Reference | Gnani transcript | Latency | WER | Interpreter |
|---|---|---|---|---|---|
| v01 (Rishi, en-IN, 3.5 s) | "Change Colgate quantity to 30 for Raju General Store." | "change colagate quantity to 34 raju general store" | 1.9 s | 33% | Wrong: `new_value` = "34 raju general store" |
Findings: (1) **key accepted** — the credential and request format work; (2) "thirty for" was heard as **"34"** — a wrong number that looks plausible, which confirms that every voice change must be shown and confirmed before it applies (D-021); here the server would have refused the value anyway (not a plain number → `VALIDATION_FAILED`, audited); (3) "Colgate" → "colagate" (brand name without `bias_list`); "colagate" still matches nothing, so the employee would be asked; (4) dropping "for" broke the rule grammar's retailer pattern. Cost: to be read from the Gnani dashboard (≈ ₹0.03 at the quoted ₹30/hour; ₹0.50 if billed per minute). Result file: `eval/results/voice/real/2026-10-19T17-17-49-450Z.json` (git-ignored). **Stage B not run** (awaits approval).

**Final Stage B plan (v1.9, 2026-10-20) — awaiting approval:**
- Command: `npm run voice-eval -- --allow-paid --max-calls 20 --compare-bias`
- Requests: exactly **20** = 10 clips × (baseline, word boosting). The script refuses to start if the run would need more than `--max-calls`; the hard maximum is 20; it stops at the first credential, rate-limit, service or timeout error (no retries).
- Audio: only the 10 synthetic WAV files in `eval/voice/clips` (macOS synthetic voices, fictional names), 21.6 s per pass, **43.3 s in total**. No microphone, no real person, no customer data; the app stays `SPEECH_PROVIDER` = disabled.
- Word boosting: `bias_list` = 19 letter-only words from the slip's retailer and product names, `bias_score` 1.0.
- Cost: ≈ **₹0.36** at the quoted ₹30/audio hour; worst case if each request is billed as a full minute: 20 min ≈ **₹10**. Check the Gnani dashboard after Stage A for the real billing unit.
- Offline checks done: dry run 9/9 end to end on the reference text; replay of the real Stage A transcript gives end to end 8/9 with the v01 quantity and product errors counted (in a replay both modes use the same recorded transcript, so the bias comparison is only meaningful in the real run).

**Stage B result (run 2026-10-20 09:03 UTC, approved by the user; exactly 20 requests, 43.3 s of synthetic audio, 0 errors, latency 0.33–1.27 s; file `eval/results/voice/real/2026-10-20T09-03-37-873Z.json`, git-ignored):**
| Clip | Baseline transcript | Boosted transcript | End to end (base / boost) |
|---|---|---|---|
| v01 Colgate → 30, Raju General Store | "change colagate quantity to 34 raju general store" | "change colgate quantity to 34 raju general store" | ✗ clarification / ✗ **wrong proposal: Colgate 100g, Raju General Store, 34** |
| v02 needs review | exact | exact | ✓ / ✓ |
| v03 move Hide and Seek → Annapurna | "move hide stores" | "move hide stores" | ✗ / ✗ (words lost) |
| v04 remove this product | exact | exact | ✓ / ✓ |
| v05 undo | exact | exact | ✓ / ✓ |
| v06 missing information | "information is missing" | same | ✗ / ✗ (start lost) |
| v07 approve | exact | exact | ✓ / ✓ |
| v08 Aashirvaad Atta → 300, New Bharat Kirana | "set ashirvad attack quantity to 300 for new bharat kirana" | same | ✗ / ✗ (product not found → clarification) |
| v09 Dettol Soap → 13, Raju General Store | "… detole soap to 13 …" | exact | ✓ (rescued, not strict) / ✓ strict |
| v10 Hindi | "कोलगेट की क्वांटिटी 30 कर दो" (तीस → 30) | same | transcript only |

| Layer (correct/applicable) | Baseline | Boosted |
|---|---|---|
| Mean WER | 20.2% | 18.2% |
| Transcript exact | 4/10 | 5/10 |
| Quantity heard exactly | 2/3 | 2/3 |
| Product words heard | 0/4 | 2/4 |
| Retailer words heard | 3/4 | 3/4 |
| Intent parsed | 7/9 | 7/9 |
| Product resolved | 1/4 | 2/4 |
| Retailer resolved | 3/4 | 3/4 |
| Quantity proposed | 1/3 | 1/3 |
| End to end | 5/9 | 5/9 |
| Strict | 4/9 | 5/9 |

**Against the pass criteria: FAIL.** Key accepted ✓; latency < 5 s ✓; quantity heard 3/3 ✗ (2/3: "30 for" → "34" again in both modes); end to end ≥ 8/9 ✗ (5/9); **no wrong proposal ✗** — with boosting, v01 produced a proposal for the right line and retailer with quantity **34**. That proposal would still need the employee's confirmation, and its dialog would show "from 24 to 34" plus the two warnings ("No 'for' was heard…", "'thirty for' as '34'"); nothing is applied without that click. Findings: (1) word boosting helped product names (0/4 → 2/4: Colgate, Dettol) and lowered no score, but did not fix "Aashirvaad" ("ashirvad attack" — the boosted spelling differs from how it is heard); (2) "30 for" → "34" is reproducible, so it cannot be treated as a one-off; (3) v03 and v06 lost words in both modes — **hypothesis, not confirmed**: these are the fastest synthetic clips (1.2–1.3 s for 4–7 words), so the synthetic voice speed may be the cause rather than Gnani; (4) spoken numbers came back as digits, including Hindi तीस → 30. Cost: ≈ ₹0.36 at the quoted rate (≤ ₹10 if billed per minute) — to be confirmed in the Gnani dashboard. Stage C not run.

**How to switch it off:** (1) leave or set `SPEECH_PROVIDER=` empty in `.env.local` and restart the dev server — the app then refuses all voice transcription (`FEATURE_DISABLED`); (2) the script never runs without `--allow-paid`; (3) to remove access entirely, delete the `GNANI_API_KEY` value from `.env.local` and revoke/rotate the key in the Gnani console.

### J.0.7 Parser regression tests after Gnani Stage A (v1.8, 2026-10-20; offline, network blocked)
`src/server/voice/parser.test.ts` (67 tests) + 1 UI test + updated expectations — **314 tests in 15 files pass**; `tsc` and `next build` pass; `npm run voice-eval -- --dry-run` 9/9 intents.
| Area | Covered |
|---|---|
| Phrasing | "<P> quantity to N for R", "the quantity of P to N for R", "<P> quantity for R to N", "the quantity of P for R to N", "P's quantity … at R", rate and unit fields, selected line ("the quantity to N", "the quantity of this product") |
| The real Gnani transcript | "change colagate quantity to 34 raju general store" → slots filled, two warnings; through the service "colagate" matches no product → clarification; with "colgate" → proposal whose question reads `Change the quantity of "Colgate 100g" for Raju General Store from "24" to "34"?` with the warnings first |
| Numbers | 13, 30, 34, 300, 1,000, 2.5, -3, "minus 3", "thirteen", "thirty", "thirty four", "three hundred", "a hundred", "one hundred and twenty", "two thousand five hundred"; "thirty for Raju" reads 30; "thirty forty", "four five", "thirty thirteen", "fourteen five" are **not** merged |
| Multi-word names | "Aashirvaad Atta" / "New Bharat Kirana", "Hide and Seek" ↔ "Hide & Seek 120g" |
| Refused, not guessed | no number, two numbers, two retailers, two fields, words after the number that are not a retailer on this document, no field |
| Clarified | product on two orders without a retailer, ambiguous retailer ("Raju" → Raju General Store / Raju Traders), unknown retailer, misspelled product |
| Validation (existing rules) | negative, zero, over 100,000, malformed ("3.5.1") → `VALIDATION_FAILED` |
| No mutation from parsing | 13 mixed commands interpreted in a row → review data, revision, status identical; no orders; no change/approval audit events |
| UI | warning and exact line/retailer/old/new value shown in the dialog; Cancel rejects, no confirm request, screen not updated |
Browser (scratch data, mock speech): the Gnani-style sentence produced exactly that dialog; Cancel → quantity stayed 24.

### J.0.8 Spoken-quantity safety and recording pipeline (v1.11, 2026-10-20; offline, network blocked)
**362 tests in 17 files pass**; `tsc` and `next build` pass; no provider key/host text in browser bundles; the development recording link is stripped from the production build.
| Requirement | Test |
|---|---|
| 30 vs 34 | `quantity-safety.test.ts`: Stage B transcript → proposal with `valueCheck {34, before 24, mustRetype}`; bare Apply → `CONFIRMATION_REQUIRED`; confirming 30 for a 34 proposal → refused; correct to 30 → new proposal, old superseded and no longer confirmable; confirm 30 → applied once; retry no-op; full audit chain incl. two `confirmation_refused`; undo → 24 |
| 13, 300 | digits and words ("thirteen", "three hundred") → exact `valueCheck`; wrong confirmation refused; 13 corrected to 30 |
| Ambiguous / invalid | "30 40", "thirty forty", "lots" → refused before any proposal; corrections to 0, −5, abc, 1,000,000, 3.5.1 → `VALIDATION_FAILED`, original proposal stays open |
| Scope | moves and manual changes have no number check; only spoken/typed quantity/rate changes can be corrected |
| Cancellation | reject → unchanged, closed for confirm and correct, audited; nothing to undo afterwards |
| Authorization | another organisation cannot confirm or correct |
| UI | misheard number not pre-filled, Apply disabled until typed; typing 30 → correct then confirm with 30; clear number pre-filled and confirmed as shown; impossible correction keeps the dialog open with the reason; Cancel never confirms; number field inside the keyboard focus cycle; "Discard recording" stops the microphone and sends nothing |
| Recording check | mock reports format and levels; warns when almost silent or clipped |

Browser (built-in browser, scratch data, mock speech): Gnani-style sentence → dialog with empty number field, Apply disabled, server still 24 → typed 30 → `correct` + `confirm` → 30, table "EDITED", audit created/superseded/applied → undo → 24 with source "extracted" → microphone replaced by a generated −20 dBFS tone (real microphone is blocked in the built-in browser): discard sent nothing; 3 s recording at device rate 44.1 kHz → 16 kHz mono 16-bit WAV, server measured −20 dBFS peak / −23.1 dBFS average; development download link present.
**Not verified:** a real microphone and a real voice (needs your browser; procedure in §E.14).

### J.0.9 Agent Phase 1 tests and verification (2026-10-22; offline, network blocked)
**390 tests in 19 files pass**; `tsc` and `next build` pass (8 new agent routes); no provider key/host text in browser bundles; `.env.local` untouched.
| Area | Tests (`src/server/agent/agent.test.ts`, 22; `src/components/agent-panel.test.tsx`, 6) |
|---|---|
| State machine | only defined transitions; no self-transitions; terminal states final; "today" in Asia/Kolkata across the UTC boundary |
| Happy path | 2 synthetic slips → plan (offline reader, no cost) → nothing changed before confirmation → read + checked → approval offered → no drafts before approval → 1 + 3 drafts, one per retailer, names as on the slips; outcome from backend results |
| Clarification | missing quantity → question; "lots" and "0" refused with reasons; "twelve" → proposal through the action layer; confirm without the number refused (D-033), with 12 applied; "skip" and "decline" → manual review, proposal rejected |
| Extraction safety | reading disabled → manual entry, document not modified; paid reader not called unless `allowPaidExtraction`, then called once |
| Scope | no documents today → yes/no question; invalid answer re-asked; "yes" includes earlier documents; nothing at all → completed with that message |
| Reliability | stale revision refused and task unchanged; replayed start/plan/approve act once (1 draft, not 2); two concurrent confirmations → one runs; one active task per user; partial failure (document edited after it was shown) → other document approved, failure reported; retry finishes without approving twice; interrupted task shown and retried; cancel withdraws the open proposal, is idempotent, blocks further steps |
| Authorization and tools | other user / organisation → NOT_FOUND for get, plan and cancel; tasks gather only their organisation's documents; unknown tool, extra arguments, invented id, name instead of id, wrong argument type refused; another organisation's known id refused by the service |
| Intent, voice, audit | non-task request reported "Not started" and not retryable; start from a mock-speech transcription; audit has start, each transition, each tool call, and document-level correlation |
| UI | plan shown before anything runs; revision and paid flag sent; a possibly misheard quantity must be typed; approval needs a dialog listing documents and retailer counts; refusals show the server's reason and reload; interrupted → Retry, not Cancel |

Browser (built-in browser, scratch data, synthetic reader, mock speech; synthetic slips s01 and s04): Start → plan (check 2 documents) → Confirm → s01 ready; s04 question about the unclear Fortune Oil quantity → "10" → change shown (from unclear to "10"), Apply → next question, missing unit → "box" → Apply → both ready → approval dialog listing both documents with retailer counts, server still `in_review` while it was open → Create → server: s01 → Shree Ganesh Kirana (4 lines); s04 → Om Sai Traders (2 lines), Gupta Brothers (1 line); panel "Completed", 3 drafts reported. Second run → both skipped ("already has draft orders"), completed. "Create an invoice…" → "Not started", nothing done. Malformed body → 400; unknown task → 404.

### J.0.10 P1/P2 fixes — regression results (2026-10-22; offline, network blocked)
Baseline before editing: HEAD `222ab94`, 43 uncommitted paths (earlier phases), **390/390 tests passing**, typecheck clean.
After: **405 tests in 20 files pass** (+14 in `src/server/agent/agent-concurrency.test.ts`, +1 UI test); typecheck and production build pass; no provider key/host text in browser bundles; `.env.local` untouched.
| Defect | Tests (real services and JSON storage; extraction/approval held at a gate for deterministic timing) |
|---|---|
| P1 | 2 and 5 simultaneous starts → exactly one succeeds, the rest `TASK_ACTIVE` naming the winner; one task stored, one `agent_task_started` event; same requestId concurrently → same task; storage refuses a second active insert directly; other users / other org start independently with org isolation intact; a new start works after cancel, after a finished task, and over an interrupted task; `isActiveTask` truth table |
| P2 | cancel while reading → recorded as a request (state still `executing`, label "Cancelling…"), repeated cancel no-op; the read completes, the second document is not read (extractor called once); outcome "Cancelled. Completed before stopping: s01.png: read (now in review). Not done: s01.png: not checked; s02.png: not read."; stored task, document states and audit (`agent_cancel_requested` → extract → `cancelled`) agree. Cancel while approving → document in progress approved and reported, next not started. Cancel while waiting after a confirmed change → change listed, kept. Nothing done → "did not change anything". Cancel after completion refused, result stands. Interrupted task reconciled from real document states. Interrupted-while-cancelling → only cancel possible; the late worker cannot overwrite the closed task |
| UI | panel shows the server's "Cancelling…" and then the server's final outcome (polling), never its own guess |
HTTP (dev server, scratch data, synthetic slip): 5 simultaneous starts → one 200, four 409; one task; one start event; cancel while waiting → accurate "did not change anything"; start afterwards → 200.
**Still open:** P3 (a request refused after its claim records its requestId; now narrower, because validation runs before the claim in every step) — not in scope of this fix.
### J.0.11 Final P1/P2 verification (2026-10-22; offline, network blocked)
Commands and results (re-run after the P-037 fixes):
| Command | Result |
|---|---|
| `npm test` (vitest run, outbound network blocked) | **411 passed, 0 failed** (20 files) |
| `npx tsc --noEmit` | 0 errors |
| lint | not configured (no ESLint config, no `lint` script) |
| `npx next build` | compiled successfully |
| `npx vitest run src/server/agent/agent-concurrency.test.ts src/server/agent/agent.test.ts src/components/agent-panel.test.tsx` | **49 passed** (20 concurrency/cancellation, 22 agent, 7 UI) |
**Deterministic overlap:** P2 tests hold extraction or approval at a promise gate and cancel while the worker is inside it; P1 tests fire starts with `Promise.all` against the real storage lock.
**Mutation checks** (each protection removed in an isolated copy of the code; the working tree was not touched): M1 no active check in storage → 5 tests fail; M2 check-then-insert outside the lock → 5 fail; M3 working state not saved before tools → 4 fail; M4 worker ignores the cancel request → 2 fail; M5 report ignores completed work → 4 fail; M6 cancel closes a working task immediately → 3 fail; M7 no active check on update → 3 fail; M8 no lease renewal → 1 fails; M9 cancel note dropped → 1 fails. **9/9 mutants detected.**
**Multi-process probe:** two Node processes, one JSON file, released together: both inserts reported ok, one task survived (5/5 rounds) — the limitation above.
**What passing tests do and do not establish:** they show the rules hold for the scenarios and interleavings tested, in one process. They do not prove every possible interleaving, multi-process safety, or behaviour under real-provider timing.
### J.0.12 Agent Phase 2 tests and verification (2026-10-22; offline, network blocked)
Baseline before Phase 2: HEAD `222ab94`, 43 uncommitted paths, **411/411** tests (agent 42). After: **462 tests in 22 files pass**; `tsc` 0 errors; `next build` passes (11 agent routes); lint not configured.
| Area | Tests |
|---|---|
| Selection (`src/server/agent/phase2.test.ts`) | plan lists actions per document; subset processed, others untouched and reported; unknown / duplicate / empty / other organisation's / already approved ids refused with the task unchanged |
| Reading & status | background request returns at once, per-document `reading → ready`; already-read document not re-read; a reading in progress elsewhere is waited for (one read only) and, past the limit, reported "still being read"; independent statuses (one fails, one ready, task continues); slow read keeps the lease alive (not interrupted, not retryable by others); read timeout reported while the extraction later completes; unexpected background error recorded as `failed`; cancel during background reading keeps and reports the read |
| Recovery | retry reading recovers only the failed document; after a timeout, retry uses the finished result (no second read); manual entry keeps the source file; refused for documents not in the task / not recoverable; re-opening a finished task blocked while another task is active |
| Review questions | review data fields; unlinked line → retailer from the slip only (names not on it refused, none created) → move after confirmation; missing retailer name; unrecognised unit kept or corrected (unknown replacement refused by existing rules); duplicate line removed after confirmation or kept |
| Corrections | typed quantity needs the exact number, approval re-offered at the new revision, old revision refused; misheard phrasing must be retyped; invalid / unsupported / unknown-product corrections change nothing (notice); ambiguous retailer asked back; stale proposal not applied; corrections refused outside review |
| Approval | blocked document not offered and refused; blocking issue added after review → that approval fails, the other succeeds; replayed approval and later task create no second drafts |
| Report | one row per selected document: approved (3 drafts, link), needs attention (corrected 1, reason), failed (reason, not read), not selected; drafts keep `source.batchId` |
| HTTP routes (`src/app/api/agent/agent-routes.test.ts`, real handlers + container) | full flow via routes with background reading; other user (same org) and other organisation → 404 on all 9 task routes and empty list; second active task 409, same requestId → same task, other org unaffected; bad body 400, invented document 422, stale revision 409, task unchanged; approval owner-only, revision-checked, replay creates no second drafts |
| UI (`agent-panel.test.tsx`, 13) | plan checkboxes (finished documents disabled, only chosen sent); live status by polling; Retry reading / Enter manually per failed document; typed correction and its notice; slip-only retailer choices; per-document report table |
| Phase 1 regressions | all 42 Phase 1 agent tests (concurrency, isolation, cancellation) pass; two existing tests were updated for deliberate changes only (an allowed new transition; renamed panel labels) |
Browser (built-in browser, scratch data, synthetic reader): 3 slips → s01 unticked → s03 and s04 processed in the background → s03's unlinked line assigned to "Sai Krupa Mart" (choices from the slip) and confirmed → s04 unclear quantity skipped, then corrected by typing "Change Fortune Oil quantity to 12 for Om Sai Traders" with the number confirmed → missing unit skipped → only s03 offered → approved: server created 2 drafts (Laxmi Provision, Sai Krupa Mart) → report: s01 not selected, s03 approved (1 correction, 2 drafts), s04 needs attention ("Unit is missing…"), each linked to its document.
### J.1.1 Workflow 1 automated tests (47 passing on 2026-10-18 incl. 6 UI regression tests; first 27 listed below, additions in §J.0)
| Required scenario (brief §7.8) | Tests |
|---|---|
| Incomplete documents | missing quantity / unit and unclear product block; missing optional rate/discount allowed, unclear ones block; empty document → NO_CONTENT; "present" but empty or unparseable values downgraded to missing/unclear |
| Ambiguous retailer association | unassigned rows block until assigned; unclear retailer name blocks; repeated retailer name warns; deleting a retailer makes its rows unassigned (never dropped); products of different stores stay in separate groups and orders |
| Extraction failures | failure recorded with reason; retry succeeds; manual entry after failure; unexpected internal errors hidden behind a generic message; cancellation during extraction is not undone by a late result; non-sales documents rejected |
| Duplicate submissions | same-revision re-approval returns the same orders; three concurrent approvals create exactly one set; stale revision refused; populated batch locked against edits, cancel, and other revisions; identical file re-upload refused (allowed after cancel) |
| Upload safety | empty, wrong-content (HTML named `.png`), oversized files rejected |

Mutation check: breaking the idempotency branch in `confirmPopulation` makes the duplicate-approval test fail (verified 2026-10-18).
Manual browser verification (demo data): upload → review → inline validation error → corrections → assignment of unassigned row → approval → two separate draft orders; HTTP re-approval returned the same order IDs.
**Not yet covered:** UI component tests, real Claude extraction accuracy, multi-user concurrency across processes.

### J.1 Use Case A
| Area | Test approach | Acceptance criteria (proposed) |
|---|---|---|
| Upload | Integration tests for types/sizes; e2e (Playwright) | Supported files accepted; unsupported rejected with message; manual entry never blocked |
| Extraction | Benchmark set of real, labeled documents (OPEN-Q6) | Field-level accuracy target [OPEN]; 100% of low-confidence fields flagged rather than silently filled |
| Matching | Unit tests with fixture catalogs incl. near-duplicates | No auto-match when ≥2 candidates are within ambiguity margin; zero cross-org matches |
| Voice | Recorded utterance fixtures through Gnani (once docs verified) | Each whitelisted operation reachable by voice; ambiguous commands produce clarification, not edits |
| Agent operations | Unit tests on operation validator; property tests on form state | Agent cannot produce operations outside whitelist; every applied op appears in audit log with undo |
| Manual editing | e2e | Manual edits never overwritten without confirmation |
| Validation | Unit tests per rule | All §F.6 rules enforced server-side |
| Save / submit | Integration tests incl. failure injection | UI never shows Saved/Submitted before backend confirmation; duplicate submission rejected |
| Security | RLS policy tests per table | User in org A cannot read/write org B data via any path |
| Efficiency | Pilot timing study | Time per order reduced by target % vs. manual baseline [OPEN] |

### J.2 Use Case B (Phase 2)
- Unauthorized sender rejected; ambiguous order triggers clarification; consequential change requires confirmation; reply text matches actual backend result in 100% of test cases, including failures.

---

## K. Change Log

| Date | Change | Author |
|---|---|---|
| 2026-10-18 | Created DESIGN.md v0.1 from product brief and repository inspection (empty repo). All sections initialized; design system intentionally left unpopulated pending legacy interface. | Claude Code |
| 2026-10-18 | v0.2: Documented legacy **Diamond Financial Accounting System** Purchase Bill screen from user's photo (§C.1–C.4, §F.0); saved photo to `docs/reference/legacy-ui/`. Extended data model (§E.4). Updated D-004, D-005; added proposed D-010 (legacy labels), D-011 (legacy software is authority for taxes/totals). Added OPEN-Q15–Q19. No design tokens recorded (photo not measurable). | Claude Code |
| 2026-10-18 | v0.3: Workflow 1 brief documented (§A.1, §B.0: end-of-day workflow, seven provisional fields, multi-store rule, assumptions). Added D-012–D-016. Implemented first end-to-end slice (§E.0) with 27 tests; logged P-002–P-006; added OPEN-Q20–Q22. | Claude Code |
| 2026-10-18 | v0.4: Documented extraction adapter as implemented (§E.7.1), confirmed runtime is mocked and no credentials exist, recorded provider privacy/cost/accuracy risks (§I.1) with verified pricing, kept D-014 pending, added P-007 and OPEN-Q23–Q25, recorded commit `6945499` and GitHub repo state. No code changes. | Claude Code |
| 2026-10-18 | v0.5: Extraction provider now defaults to `disabled` (D-017, P-007 resolved, 2 new tests, 29 total). OPEN-Q23 (repo privacy) and OPEN-Q25 answered. Provider choice (D-014) still pending. | Claude Code |
| 2026-10-18 | Repo made private and `main` pushed to GitHub (OPEN-Q23 resolved). | Claude Code |
| 2026-10-18 | v0.6: First Use Case made primary scope (§A.0, D-018); gap analysis G1–G8 (§B.0.6); implemented draft traceability, metrics, stuck-extraction recovery, storage/DB failure tests, synthetic document set + provider, accuracy scorer (§J.0); fixed P-008, P-009, P-010; Diamond integration investigated (§E.8, no public docs). 41 tests, production build passing. | Claude Code |
| 2026-10-18 | v0.7: Confirmed `7489acc` on GitHub and clean tree. Added 6 UI regression tests for quantity editing (P-009) with jsdom/Testing Library (47 tests). Recorded eval results and what eval does/doesn't measure (§J.0). Documented exact provider contract and missing configuration (§E.7.1), provider comparison with official pricing and privacy statements (§E.7.2), sanitized-slip procedure (§I.2); `eval/private/` git-ignored. Paid extraction still disabled. **Not committed** (user request). | Claude Code |
| 2026-10-19 | v0.8: Gemini chosen (D-019, supersedes D-014). Prepared `GeminiExtractor` (server-only, `store:false`, inline input, schema-validated output, safe error mapping, key redaction) — never called. Shared prompt module. `.env.local` organised with `GEMINI_API_KEY`/`GEMINI_MODEL` placeholders (existing value preserved); `.env.example` updated; `npm run eval` loads `.env.local` and refuses `gemini` without `--allow-paid`. Documented env vars and secret handling (§E.11), Gemini capabilities/pricing/limits/terms (§E.7.3), P-011, OPEN-Q27. 69 tests; build passing; client bundles verified free of secrets. **Not committed.** | Claude Code |
| 2026-10-19 | v0.9: Verified Gemini key configured safely (value never displayed), git protection, no conflicting env vars; key-format note. Re-verified gemini-3.8-flash capabilities and pricing (official docs). Adapter records token usage; eval separates `offline/` and `real/` results, adds `--case`, prints paid-tier cost estimate. Controlled test plan (§J.0.2) awaiting approval — **no Gemini call made**. 70 tests, build and offline eval passing. Not committed. | Claude Code |
| 2026-10-19 | v1.0: Backend-first phase (D-020). Proposal §E.12 and implementation: org-scoped actor auth (dev, fail-closed), response envelope, separate extractions/auditEvents/proposals/transcriptions collections, shared action layer with preview/confirm/clarification and rollback, idempotent edits/confirm/transcribe, voice ports with Gnani STT (prepared) + mock, rule-based and Gemini (prepared) interpreters, 8 new endpoints (17 total). Gnani docs verified; open questions Q28–Q34; problems P-012–P-014. 145 tests, build, offline eval and live API smoke test passing; no external calls. Not committed. | Claude Code |
| 2026-10-19 | v1.0 review: focused code review before commit. 17 routes verified authenticated and org-scoped; tests re-run with outbound network blocked (145 passed, 0 network attempts); build passing; no secrets or local artifacts in the diff. Findings recorded as unresolved P-015–P-021 (3 high, 2 medium, 2 low) and OPEN-Q35–Q36. No code changed by the review; temporary probe tests deleted. | Claude Code |
| 2026-10-19 | v1.1: Fixed review findings P-015–P-021 and P-022 (found during the live check): conditional proposal confirm, shared value bounds, server-side confirmation for destructive manual edits (OPEN-Q35), unique document hash on insert, payload-bound idempotency keys, exact-state rollback, structural + proposal audit events, transcription dedupe, early size refusal, retention purge, per-user rate limits, 400 for malformed uploads. Every org member may approve (OPEN-Q36). 168 tests (network blocked, 0 attempts), build, offline eval, live API check passing. UI confirm dialog for destructive edits not clicked through in a browser. Not committed. | Claude Code |
| 2026-10-19 | v1.2: Replaced native confirm dialogs with an accessible in-page confirmation using server-provided request wording (D-026); verified delete/move cancel and confirm, Keep upload and Cancel upload in the browser with data/audit checks (§J.0.4); documented soft-cancel behaviour (D-027); fixed page overflow (P-023) and focus loss (P-024); P-025 resolved; P-026 open (low). 180 tests (network blocked, 0 attempts), typecheck, build and offline eval passing. Not committed. | Claude Code |
| 2026-10-19 | v1.3: P-026 resolved — repeated/concurrent Cancel upload is an idempotent success (`alreadyCancelled`), no duplicate audit event; D-027 updated; 4 regression tests; browser + API re-verification. 184 tests (network blocked), typecheck, build, eval passing. Not committed. | Claude Code |
| 2026-10-19 | v1.4: Gnani voice assistant (§E.13, D-028–D-030). Gnani adapter hardened (timeout → `TIMEOUT`, `bias_list` from document names, 30 s limit with server-side WAV duration check). Interpreter covers the seven brief commands (change, needs-review query, move, remove "this product", undo, missing-info query, approve-request) plus a financial-request guard. Service: `answer` and `approval_requested` outcomes, undo of own last change, focused-line context, command retry replay, `command_rejected` audit. Minimal voice panel on the review page (WAV recorder, typed fallback, nine states, confirmations through the existing dialog). P-027–P-030. 242 tests passing with outbound network blocked; typecheck and build pass; browser-verified text path and API audio path with the offline mock. No Gnani or Gemini call made; nothing committed. | Claude Code |
| 2026-10-19 | v1.5: Gnani key saved by the user in `.env.local`; verified offline without displaying it (§E.11). Recording verified in the browser with a synthetic tone (built-in browser denies microphone access): WAV format, 25 s auto-stop, states, upload. Plain-language microphone errors (P-031); mock provider refuses real audio (P-032). 246 tests passing with network blocked; typecheck and build pass. No Gnani or Gemini call; nothing committed. | Claude Code |
| 2026-10-19 | v1.6: Controlled Gnani test plan written for approval (§J.0.6, D-031): 10 synthetic clips spoken by macOS system voices (`eval/voice`), guarded `npm run voice-eval` (refuses without `--allow-paid`, hard cap 20 calls, stops at first credential/rate/service error), offline dry run passing with network blocked. **No Gnani call made.** | Claude Code |
| 2026-10-19 | v1.7: Stage A of the controlled Gnani test run with user approval: exactly 1 request (clip v01, no bias list). Key accepted, 1.9 s latency; transcript "change colagate quantity to 34 raju general store" (WER 33%, number misheard, intent wrong, would have been refused by validation). Stage B not run. | Claude Code |
| 2026-10-20 | v1.8: Command parser fixed after Gnani Stage A (P-033, D-032): explicit slot rules for update commands, compound number words, missing-"for" handling checked against the document's retailers, misheard-number warnings shown in the confirmation, retailer named in every quantity confirmation. 68 new regression tests (parser, numbers, service, UI); 314 tests passing with network blocked; typecheck and build pass; browser-checked. No Gnani/Gemini call; `.env.local` untouched; nothing committed. | Claude Code |
| 2026-10-20 | v1.9: Voice evaluation scored in four separate layers (transcription incl. exact quantity, product and retailer words; parsing; entity resolution against the slip; end to end, plus strict) for baseline vs word boosting on the same audio (`src/eval/voice-score.ts`, rewritten `scripts/voice-eval.ts`). Expected entities added to the cases; v08/v09 re-generated to cover 300 and 13; real Stage A transcript replayable offline (30→34 counted as a quantity error, "colagate" fails end to end although parsed). 21 scorer tests; 335 tests passing with network blocked; typecheck and build pass. Final Stage B plan: 20 requests, synthetic audio only, ≈ ₹0.36 (≤ ₹10 worst case). No Gnani/Gemini call; `.env.local` untouched; nothing committed. | Claude Code |
| 2026-10-20 | v1.10: Stage B of the controlled Gnani test run with user approval: exactly 20 requests (10 synthetic clips × baseline/boosted), 0 errors, latency 0.33–1.27 s. End to end 5/9 in both modes; boosting improved product words heard (0/4 → 2/4) and strict (4/9 → 5/9); "30 for" → "34" reproduced, giving one wrong proposal (still needing confirmation). Pass criteria not met; Stage C not run. | Claude Code |
| 2026-10-20 | v1.11: Spoken-quantity safety (D-033, P-034): server-enforced number confirmation, correction endpoint and dialog field (empty when possibly misheard), recording discard, mock recording check, development-only recording download, `voice-eval --own/--check`. Browser audio pipeline inspected and measured (§E.14): device rate → 16 kHz mono PCM16, level preserved, box-filter resampling aliases above 8 kHz (OPEN-Q42); Stage A/B clips never used the browser pipeline. Own-microphone test without paid calls and a Stage C procedure documented (not executed). 362 tests passing with network blocked; typecheck and build pass; browser-verified. No Gnani/Gemini call; `.env.local` untouched; voice disabled by default; nothing committed. | Claude Code |
| 2026-10-22 | v1.12: Deterministic voice agent Phase 1 (D-034, §E.15): task state machine, persisted org-scoped tasks with revision-checked writes and claims, allowlisted typed tools over existing services, plan confirmation (paid reading only with explicit permission), clarification through the shared action layer with D-033 number confirmation, approval via the existing per-document approval (one draft per retailer), cancel/retry/interrupted-task recovery, audit of transitions and tool calls, 8 API routes, minimal panel on the documents page. 28 new tests; 390 passing with network blocked; typecheck and build pass; browser-verified with synthetic slips. No Gnani/Gemini call; `.env.local` untouched; nothing committed. | Claude Code |
| 2026-10-22 | v1.13: Fixed audit defects P1 (P-035: atomic one-active-task insert in storage) and P2 (P-036: deterministic cancellation with accurate reports; working state persisted before any tool runs; approving → cancelled). 15 regression tests; 405 passing with network blocked; typecheck and build pass; HTTP-verified. No paid calls; `.env.local` untouched; nothing committed. | Claude Code |
| 2026-10-22 | v1.14: Final verification of P1/P2: confirmed the fixes with 9/9 mutation checks; found and fixed P-037 (retry could create a second active task; lease not renewed at checkpoints; cancel note missing from the log); documented the single-process boundary with a two-process probe (lost writes) and the residual behaviours. 411 tests passing with network blocked; typecheck and build pass; lint not configured. No paid calls; `.env.local` untouched; nothing committed. | Claude Code |
| 2026-10-22 | v1.15: Agent Phase 2 (§E.16, D-035): document selection, per-document reading decisions incl. waiting for a reading in progress, in-process background reading with heartbeat and timeout, per-document retry reading / manual entry, review questions for unlinked lines, unrecognised units and duplicate lines, typed corrections through the existing parser, structured per-document report; HTTP route tests. 462 tests passing with network blocked; typecheck and build pass; browser-verified with synthetic slips. Prototype only. No paid calls; `.env.local` untouched; nothing committed. | Claude Code |
