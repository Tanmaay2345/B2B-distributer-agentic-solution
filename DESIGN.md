# DESIGN.md — Conversational AI Agent for Distributor Operations

> **Status of this document:** v0.6 (2026-10-18). Primary scope = First Use Case (§A.0); its workflow runs end to end on synthetic documents (§E.0). Workflow 1 first slice implemented and verified locally (§E.0). Extraction provider decision **pending** (D-014, §I.1).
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
| 8. Tests | **41 passing** (see §J.1.1, §J.0) | `src/domain/domain.test.ts`, `src/server/service.test.ts` |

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

### E.6 Gnani integration [OPEN-Q4]
- Intended role: speech-to-text (and possibly TTS / voice-agent features) for Indian languages.
- **No endpoints, SDKs, auth methods, streaming vs. batch modes, latency, or language lists are assumed.** These will be recorded here only after reading the documentation actually available to the project.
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
- Must handle handwritten notes, printed order sheets, and mixed Hindi/English [ASSUMPTION — confirm with real samples, OPEN-Q6].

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
| D-014 | 2026-10-18 *(status re-confirmed 2026-10-18: **pending**; user has not approved a paid provider or real-data processing; see §I.1)* | Extraction provider (OPEN-Q7) | Claude vision with structured output; OCR service + LLM; manual only | `Extractor` interface. First implementation: Claude (Anthropic API) vision with JSON-schema-validated output. A **fixture extractor** exists only for automated tests and an explicitly labeled demo mode. | Handles handwriting/mixed scripts; one call returns grouped structure | Requires `ANTHROPIC_API_KEY`; real accuracy unknown until real samples (OPEN-Q6). Demo mode must never be mistaken for real extraction. | **proposed** (pending user approval of provider) |
| D-017 | 2026-10-18 | What happens when no extraction provider is configured (P-007) | Default `claude`; default `fixture`; default `disabled` | Default is `disabled`: no network calls, clear message, manual entry. External/paid providers need explicit `EXTRACTION_PROVIDER` opt-in | Prevents accidental paid calls or data disclosure when a key is added later; `fixture` as default could be mistaken for real data | Fresh installs show "extraction turned off" until configured | **accepted** |
| D-018 | 2026-10-18 | First-use-case brief narrows the first release | Keep voice in Phase 1 (old §A.4); remove voice from first release | First release = document-to-order with human review, **no voice**, no WhatsApp/n8n, no autonomous agents, no financial posting. Supersedes the voice bullet of §A.4 Phase 1. D-002 (Gnani for voice) stays accepted for the later voice workflow. | Brief §7 scope boundaries; principle 7 (incremental automation) | Voice work deferred; review UI must remain fully usable by keyboard/mouse alone | **accepted** |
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
| P-009 | 2026-10-18 | Editing an unclear quantity pre-filled the partial reading ("1" from "1?") with the cursor at the end; typing "10" saved **110** | Typed value replaces the content | **Confirmed** in browser (edit log shows "Set quantity to 110"). A silent wrong quantity — direct accuracy risk | Options: keep prefill but select it; no prefill | Unclear fields open **empty** with the AI reading as placeholder; existing values are selected on focus so typing replaces them | Browser re-test: 110 → typed 10 → saved 10. No component test yet (no UI test setup) — regression risk noted |
| P-010 | 2026-10-18 | If the final save after extraction failed (or the server restarted mid-extraction) the batch stayed "extracting" forever | Recoverable | **Confirmed** by reasoning, reproduced in a failure-injection test | Options: retry from "extracting" any time (risks duplicate concurrent runs); time-out based | Extraction older than 5 minutes is "stale": Retry and manual entry become available (`EXTRACTION_STALE_MS`) | `service.test.ts`: stuck extraction not retryable before 5 min, retryable after |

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

Synthetic set (`eval/synthetic/cases.json`, images via `npm run synthetic:render`, macOS only): s01 single store clean · s02 three stores · s03 row not attributable to a store · s04 illegible quantity, missing unit, N/A scheme, rates · s05 Devanagari store name and digits. All store names fictional. Baselines on 2026-10-18: `synthetic` provider 100% (harness check only); `fixture` provider (ignores the document) 0% grouping, 3 wrong-store rows — confirms the scorer detects errors. **Real accuracy requires an approved provider (D-014) and `--allow-paid`; the eval script refuses paid providers otherwise.**

### J.1.1 Workflow 1 automated tests (41 passing on 2026-10-18; first 27 listed below, additions in §J.0)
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
