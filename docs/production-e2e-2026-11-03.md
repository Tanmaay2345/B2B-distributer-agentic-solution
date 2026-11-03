# Production end-to-end test — 2026-11-03

Upload → Gemini extraction → review → live Chrome microphone → Gnani → interpretation → confirmation → save →
database → audit trail → reload. Synthetic data only; Production demo workspace (shared, signed-out visitors).

**Result: passed.** One intended change (Colgate 100g at Raju General Store, 24 → 30) made by voice and confirmed by
the user. Two unplanned changes by the shared demo user were also found on the document (below); they were not part
of the test and have not been undone.

## Environment

| | |
|---|---|
| Production URL | https://b2-b-distributer-agentic-solution.vercel.app |
| Deployment tested | `dpl_WutkyaYnXKMwuFCAtbY7GudUVzhF`, commit `1ee321a` (D-069) |
| Gemini model | `gemini-3.5-flash` (Vercel `GEMINI_MODEL`, Production + Preview) |
| Speech | Gnani, `en-IN` (`GET /api/voice/transcriptions` → `provider: gnani, enabled: true`) |
| Command interpreter | rules (offline) |
| Actor | Production demo workspace: user `b94bbd57-f376-4684-b57b-bad14e5d4c2c`, org `00a7415c-577a-47c3-b239-0619a9e7455b`. The app grants this session only to a `kirana-synthetic-…@example.com` user whose organisation is named "SYNTHETIC TEST …" (`postgres.ts` `syntheticMember`, `synthetic-session.ts`). A direct SQL read of the organisation list was refused by the tool permission system. |
| Browser | Chrome 156, Claude in Chrome tab group |

## Document

| | |
|---|---|
| Document ID | `a3f1613f-90ef-4b31-8693-c8642169ec75` |
| File | `s02-e2e-run3.jpg` (170 KB): the synthetic s02 slip (`eval/synthetic`, case `s02-three-stores`) re-encoded so its hash is new; sha256 starts `8c09f15b` |
| Upload | 2026-11-03 15:30:58 UTC, revision 0 |
| Duplicate upload | same file again → "Upload failed. This exact document has already been uploaded." with a link to `a3f1613f…` |

## Gemini extraction

| Attempt | Time (UTC) | Outcome |
|---|---|---|
| 1 | 15:32:42 → 15:33:52 | Failed: HTTP 503 "gemini-3.5-flash is currently experiencing high demand" (Retry-After 30 s; 2 attempts within the 120 s limit). UI: "Gemini is temporarily unavailable (503) … Nothing was read. Retry in a few minutes, or enter the order manually." |
| 2 (Retry reading) | 15:37:37 → 15:38:16 (≈ 39 s) | Completed, revision 1 |

Extraction vs the answer key (all fields equal; units normalised pkt→packet, cs→case, pcs→piece):

| Retailer | Delivery | Product | Qty | Unit | Rate | Scheme | Line ID |
|---|---|---|---|---|---|---|---|
| Annapurna Stores | Deliver before 10 am | Surf Excel 1kg | 4 | packet | 135 | — | `5e00a817` |
| Annapurna Stores | | Good Day 100g | 2 | case | — | 1+1 free | `12043dbb` |
| Raju General Store | — | Colgate 100g | 24 | piece | 48 | — | `fdd077c4` |
| Raju General Store | | Dettol Soap 75g | 1 | box | — | 5% | `b41223e2` |
| Raju General Store | | Hide & Seek 120g | 3 | box | — | — | `3d4abf44` |
| New Bharat Kirana | Collect old crates | Aashirvaad Atta 5kg | 5 | bag | 245 | — | `d66b7533` |

No unassigned lines, no issues flagged (the answer key has no uncertain fields).

## Voice command (real Chrome microphone)

| Step | Evidence |
|---|---|
| Recording | Console (diagnostics on, metadata only): `[mic] start requested` → `microphone opened` → `recording started` 21:35:33 IST → `recording stopped` 21:35:44 IST |
| Upload | `POST /api/voice/transcriptions` 16:05:44.810 UTC, WAV 350,934 bytes, 200 in 3.3 s |
| Gnani | transcription `a6f4f328-958c-41a4-93bd-53b74d5e0e99`, provider `gnani`, language `en-IN`, Gnani request `01a1a228-d482-7761-9397-7348e878998c`, audio sha256 `c2bbe1c1…` |
| Transcript | "change colgate quantity to 30 for raju general store" |
| Interpretation | `POST …/commands` (transcriptionId) → `proposal_created`, via `voice`; action `update_order_line`, retailer "raju general store", product "colgate", field quantity, new value 30 |
| Proposal | `c2d1d7d7-cb1c-49ea-befa-cf6db3a864eb`, base revision 3, exactly one op: `set_row_field` on `fdd077c4-d141-491f-bc0e-0d18d65b6f5c` quantity → 30. Question: Change the quantity of "Colgate 100g" for Raju General Store from "24" to "30"? valueCheck `{value 30, before 24, mustRetype: true, alternatives ["13"]}`; shown "Did you mean 30 or 13? … Type the exact quantity to apply it." (D-068) |
| Confirmation | The user typed 30 and pressed Apply: `POST …/proposals/c2d1d7d7…/confirm {"confirmedValue":"30"}` 16:06:03.941 UTC → `applied` |
| Database (via the app's authorised API) | Revision 3 → 4; only line `fdd077c4` changed: quantity 24 (extracted) → 30 (manual, original 24 kept); all other lines identical to the snapshot taken before the test; status `in_review`; population null; no draft orders |
| Audit trail | 16:05:48.413 `proposal_created` (voice, transcript, transcriptionId) · 16:06:04.242 `set_row_field` rev 4, target `fdd077c4`, before 24, after 30, proposal `c2d1d7d7` |
| Reload | Review screen: "Colgate 100g … 30 EDITED"; Activity: "Set quantity to "30" (… via voice command, revision 4)" |

## Unplanned changes on the same document (not part of the test; not undone)

| Time (UTC) | Change | How | Revision |
|---|---|---|---|
| 15:41:20 → 15:41:25 | Dettol Soap 75g (Raju General Store, `b41223e2`): 1 → 2 | Typed command "Change Dettol quantity to 2 for Raju General Store", proposal `7562786f`, applied with Apply | 1 → 2 |
| 15:45:54 | Empty product row under Annapurna Stores (`f0290177-2ba4-4cfc-a55b-b40eb8498ef2`) | "+ Add product row" in the app | 2 → 3 |

Both were made by the shared demo user (every signed-out visitor is the same user, so the person cannot be
identified); not by the automated test steps. The empty row blocks approval of this document (3 blocking issues).

## Cleanup (user-approved "Undo both", 2026-11-03)

Done in the app with its normal confirmations; nothing deleted outright, every step is in the audit trail.

| Time (UTC) | Action | Confirmation shown | Audit | Revision |
|---|---|---|---|---|
| 16:23:26 → 16:24:35 | Undo of "Set quantity to 2" → Dettol Soap 75g (`b41223e2`) 2 → 1 | Undo the change to the quantity of "Dettol Soap 75g": restore "1" (currently "2")? → Restore value | `proposal_created` (manual) · `restore_field` before 2, after 1 | 4 → 5 |
| 16:26:37 → 16:26:59 | Delete line → empty row `f0290177` under Annapurna Stores | Delete the line "unnamed product" for Annapurna Stores? → Delete line | `proposal_created` (manual) · `delete_row` | 5 → 6 |

Final state (after reload): revision 6, in review, not populated, 0 blocking issues, 6 lines — Surf Excel 1kg 4,
Good Day 100g 2, **Colgate 100g 30 (voice, the test change)**, Dettol Soap 75g 1, Hide & Seek 120g 3,
Aashirvaad Atta 5kg 5. Only line `b41223e2` changed in step 1 and only `f0290177` was removed in step 2.

## Other findings

- The paid-reading confirmation took ≈ 18 s to appear twice: cold start of the extract function (warm: 0.4–0.65 s for
  the same 409 answer). Not fixed.
- An earlier attempt granted microphone permission but no recording was sent (no `POST /api/voice/transcriptions`).
- Typed and spoken commands were both shown as "You asked:" → fixed by D-071 ("Typed:" / "Spoken — heard as:").
