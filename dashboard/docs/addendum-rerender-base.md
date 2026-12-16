# The change order's base document: what the re-render branch actually produces

**Investigation only — no behaviour was changed.** Commit under review: `e099ca0c`.
Date: 2026-12-15. All figures from the local `dashboard/data/dashboard.db`.

`lib/esign/addendum-doc.js` → `baseProposalBytes()` builds the pages that sit in front of a change
order. It prefers the stored signed PDF (`proposals.signed_doc_id`) and re-renders the proposal when
there is none. This is an audit of what that re-render contains.

---

## Summary

The premise behind the question — that a re-render drops the customer's original signature — **is not
what the code does.** The re-render carries the original signature image, the signed name, the signed
date and the green ACCEPTED stamp, and I proved it on real rows rather than by reading.

The real defect is in a different place, and the "9 of 18 proposals" framing hides it. The base is
built from whatever `getPublishedProposal()` returns, which is **not necessarily a signed row**. Three
projects have signed history but a later, unsigned published proposal — and those produce a base that
is an *unsigned* proposal with empty signature boxes. That is the case worth fixing.

| | Projects | What the base looks like |
|---|---|---|
| Stored signed PDF | 7 | The exact bytes the customer signed |
| Re-rendered, published row **is** signed | 2 | Signature, name, date, ACCEPTED — faithful |
| Re-rendered, published row **is not** signed | 3 | **An unsigned proposal, empty signature boxes** |

---

## 1. What a re-render actually contains

**Finding: when the published row is signed, the original signature renders — image and all.**

The path, traced end to end:

1. `baseProposalBytes()` (`lib/esign/addendum-doc.js:63`) calls `sanitizeProposal(row, "customer")`.
2. `sanitizeProposal` (`lib/proposal.js:1565`) keeps `signed_name`, `signed_at` and
   **`signature_data`** in `base`, and the customer branch (line 1628) returns them unchanged. The PNG
   is not stripped from a customer payload.
3. `downloadProposalPdf` (`lib/proposal-pdf.js:798`) computes `accepted = (p.accepted_options ||
   []).includes(opt.id)` per option, and at line 838:

   ```js
   if (accepted && p.signature_data) {
     doc.addImage(p.signature_data, "PNG", sc[0], y + 56, 90, 16);   // the drawn signature
     doc.text("ACCEPTED", sc[1], y + 64);                            // green stamp
   } else if (accepted) {
     doc.text(p.signed_name || "Accepted", sc[0], y + 64);           // name only, no image
   }
   ```

   The name and date are printed just above it (line 808–809), gated on the same `accepted` flag.

**Evidence** — the two projects that actually take the signed re-render path, rendered three ways:

```
ASC0038  signedBy="Joe"           signedAt=2026-07-16 02:02:40
   as the base renders it   : 2 image(s)
   same, signature stripped : 0 image(s)   <- the difference IS the drawn signature
   same, as a clean unsigned: 0 image(s)
   bytes differ: yes, 456503 bytes

ASC0040  signedBy="Sofia Faican"  signedAt=2026-07-15 21:43:10
   as the base renders it   : 2 image(s)
   same, signature stripped : 0 image(s)
   same, as a clean unsigned: 0 image(s)
   bytes differ: yes, 456495 bytes
```

A clean unsigned render of these documents contains **no** embedded images at all, so the two that
appear are the signature and nothing else. Removing `signature_data` removes them and ~456 KB.

**Two conditions the signature depends on**, both worth stating because neither is guaranteed:

- `accepted_options` must contain the option being rendered. The signature block is keyed on the
  per-option `accepted` flag, not on `signed_name`.
- `signature_data` must be present. Three signed rows in this database have a `signed_name` and **no
  signature image** (ids 29 · ASC0034 v8, 44 · ASC0058 v1, 51 · ASC0058 v2). Those fall to the
  `else if (accepted)` branch and print the typed name with no drawn mark. None of them is currently
  a published row, so there is no live impact today — it is a latent case, not an active one.

**One behaviour I did not expect and should be recorded:** `lib/proposal-pdf.js:115` does

```js
if (p && p.signed_at && p.signedPayload) p = { ...p, payload: p.signedPayload };
```

so when a frozen signed snapshot exists the renderer substitutes it wholesale — which silently
discards the accepted-option filtering `baseProposalBytes` does at lines 68–73. That is the right
outcome (the signed snapshot *is* the artifact) but the filter is dead code on that path, and the
reverse case matters more: **8 of the 9 rows without a stored PDF also have no `signed_payload`**, so
their re-render uses the row's live `payload`. That is only safe because sent versions are immutable
row-per-version (a revision mints v+1 — see the locked PROPOSAL ARCHITECTURE in `CLAUDE.md`). The
re-render is correct *because of* that invariant, not independently of it.

## 2. The consequence, and whether the signature is retrievable

**It does not render unsigned where the published row is signed, so there is no missing-signature
consequence for those two projects.** The signature is retrievable in any case:
`proposals.signature_data` holds the PNG for **6 of the 9** rows without a stored PDF. For the other
three (ids 29, 44, 51) the image does not exist anywhere — only the typed name, date and
`signed_fingerprint`. No PDF can recover what was never stored.

**The consequence that does exist is for the three projects whose published row is unsigned:**

```
ASC0034  | id 38   v11  sent   signed=no  acc=[]  sig=no  | rendered | 0 images
         >> HAS signed versions (v7, v8, v10) but the PUBLISHED row is NOT one of them
ASC0058  | id 52   v3   sent   signed=no  acc=[]  sig=no  | rendered | 0 images
         >> HAS signed versions (v1, v2)
ASC0118  | id 116  v5   sent   signed=no  acc=[]  sig=no  | rendered | 0 images
         >> HAS signed versions (v1, v2)
```

If a change order were raised on one of these today, the customer would be shown **an unsigned
proposal with empty signature boxes on page 1** and asked to sign an addition to it on the last page.
That is incoherent rather than fraudulent — nobody's signature is misrepresented, and nothing claims
the contract was accepted — but it asks someone to sign an amendment to an agreement the document
itself shows as unsigned.

The pointer guard holds in this case: `completeAddendumSession` advances `proposals.signed_doc_id`
only `if (row.signed_name)`, so an add-on signed against an unsigned proposal never makes that
proposal look signed. `tests/addendum-esign.test.mjs` covers this ("an UNSIGNED proposal never has its
contract pointer moved by an add-on").

## 3. Which branch the live test exercised

**ASC0128 is a re-render case — of an unsigned proposal.**

```
id 135 · v1 · status sent · signed_name NULL · signed_doc_id NULL · sign_status viewed
```

So the live run did exercise the re-render branch, and the resulting base was the 1-page unsigned
proposal visible in the screenshots. It did **not** exercise:

- the stored-signed-PDF branch (no live run on ASC0037 / ASC0096 / ASC00T0 / …), and
- the re-render-of-a-signed-proposal branch (ASC0038, ASC0040) — the only one where the original
  signature has to be carried forward.

Both are covered by `tests/addendum-esign.test.mjs`, and the signed re-render is covered by the
image-count evidence in §1, but neither has been driven through the browser.

## 4. Completion coverage, and the pointer on a void

**Completion has unit coverage only. There is no live coverage.** The browser run stopped at
"1 of 1 signature completed" without clicking **Sign & Approve**, so the final chain — flatten → store
signed PDF → write the add-on record → advance `signed_doc_id` → certificate → audit events — has
never run against the real database through the UI.

What does cover it: `tests/addendum-esign.test.mjs`, 10 tests against a real SQLite database in a
throwaway `DB_DIR`, including "signing it: the document, the record and the certificate all agree" and
"a signed contract GROWS", which asserts `row.signed_doc_id === done.signedDocId`.

**`signed_doc_id` is NOT rolled back when a document is voided.** Three separate facts:

- `voidDocument()` (`lib/esign/store.js:45`) is a bare `UPDATE sign_documents SET voided=1`. Nothing
  looks for proposals pointing at it. A voided combined document leaves `proposals.signed_doc_id`
  dangling.
- My completion's catch block voids the documents it created and restores the add-on record, but —
  unlike `lib/esign/complete.js:127`, which calls `setProposalSignPointers(row.id, { signedDocId:
  null, signStatus: "signing" })` — it never clears the pointer. In practice the pointer is set last
  and everything after it is individually try/caught, so it is very hard to reach; it is still a
  missing symmetry, not a defended one.
- **ASC0128 specifically: there was nothing to roll back.** Its proposal never had `signed_doc_id`
  (the proposal is unsigned), so voiding the test's document changed no pointer. Verified: the query
  for any proposal pointing at a voided signed document returns **zero rows** across the database.

Two consequences of a dangling pointer, should one ever occur:

- `baseProposalBytes` checks `!d.voided` and falls back to the re-render — degrades safely.
- `signedPdfAttachment` (`lib/email.js:306`) does **not** check `voided`, so a voided document would
  still be emailed to the customer as "Signed Proposal". This is pre-existing, but the proposal path
  keeps the two in sync (`voidProposalSignature` voids the documents *and* clears the pointer in one
  call, `lib/db.js:8268–8270`), whereas the addendum path has no equivalent "void this add-on's
  signature" operation at all.

**A related interaction, found while tracing and not previously written down:**
`voidProposalSignature` voids `sign_documents WHERE proposal_id=? AND kind IN ('signed','certificate')`.
Addendum documents are stored under the **same** `proposal_id`, so voiding a proposal's signature now
also voids every signed change order on that project and clears the pointer to the combined document.
That is probably the desired outcome — the contract they amended is no longer signed — but it is a
consequence nobody chose, and the add-on records would still say `approved` with their own
`signedFingerprint`.

---

## Verdict

**Not a correctness or legal defect in the two signed re-render cases.** The re-rendered base carries
the customer's original signature image, name, date and ACCEPTED stamp, drawn from
`proposals.signature_data`. Nothing is fabricated and nothing is dropped. The one real dependency —
that the signed row's `payload` still reflects what was signed — is guaranteed by the immutable
row-per-version model rather than by a frozen snapshot, which is worth knowing but is not a present
defect.

**It is a defect in the three unsigned-published cases** (ASC0034, ASC0058, ASC0118), where a change
order would be appended to a document showing empty signature boxes. The severity is "incoherent
paperwork", not "misrepresented signature": no false claim is made, the money is still bound to the
add-on's own fingerprint, and the contract pointer is correctly left alone. But it should not be
offered.

**Two smaller gaps worth closing in the same pass:** the missing pointer-clear symmetry in the
completion catch block, and `signedPdfAttachment` not checking `voided`.

## Recommended fix

Scoped deliberately small; none of this changes how a signature is captured or bound.

1. **Refuse rather than render an unsigned base.** In `addendumSignBlocker`/`buildAddendumCombined`,
   when the published proposal has no `signed_name` *and* the project has an earlier signed version,
   stop with a reason that says what to do — the office should send and have the current revision
   signed before raising a change order against it. Today's behaviour (proceed, don't move the
   pointer) is the safe half of the right answer; the missing half is not showing it at all.
   *Open question for the owner: on a project that was **never** signed — ASC0128's shape — should an
   add-on be signable at all? It works today and the pointer guard holds, but "an amendment to an
   unaccepted quote" may not be a thing you want to exist.*
2. **Prefer the signed row over the published row** when they differ, or state in the document which
   version is being amended. `baseProposalBytes` takes `row = getPublishedProposal(accessId)`; for an
   amendment, the contract in force is the latest **signed** version, which is not always the latest
   sent one.
3. **Clear the pointer with the document.** Give the addendum completion the same
   `setProposalSignPointers(..., { signedDocId: null })` the proposal's catch block has, and add a
   `voided` check to `signedPdfAttachment` so no voided PDF is ever emailed as the signed contract.
4. **Drive one live completion** on a stored-PDF project (e.g. a fresh journey-test clone of the
   ASC0037 shape) through to **Sign & Approve**, to cover the chain that unit tests reach but the
   browser never has.

## How to reproduce these figures

Both probes are throwaway scripts that write nothing; they live in this session's scratchpad. The
queries behind the tables:

```sql
-- the 18 signed rows, and which have a stored PDF
SELECT id, project_access_id, version, status, signed_name,
       accepted_options, length(signature_data), length(signed_payload), signed_doc_id
FROM proposals WHERE signed_name IS NOT NULL;

-- any dangling pointer to a voided document (currently zero rows)
SELECT p.id, p.project_access_id, p.signed_doc_id
FROM proposals p JOIN sign_documents s ON s.id = p.signed_doc_id WHERE s.voided = 1;
```

For the base itself, call `baseProposalBytes(accessId)` and count `/Subtype /Image` occurrences in the
returned bytes: zero on an unsigned render, two when a drawn signature is embedded.

---

## Resolution — 2026-12-16

Recommendation 3 shipped in `a424b0f7` (voided documents, the pointer on a failed completion, the retired
typed-name route). This pass closes recommendations 1 and 2.

**The gate.** `addendumBaseBlocker(accessId, row)` in `lib/esign/addendum-doc.js` is the one place that
answers whether the contract underneath can carry a change order. It blocks exactly the case this audit
found: a project with signed history whose published row is a later, unsigned revision — the three
projects above. The reason it returns names the version that needs signing, and it releases the moment
that version is signed.

Applied at every point that offers a signature, not only the one that builds the document:

| where | what it stops |
|---|---|
| `buildAddendumCombined` | the combined PDF is never rendered on an unsigned base |
| `ensureAddendumUnsigned` | before the reuse path, so a document built under the looser rule isn't served either |
| `validateAddendumSession` | an open session dies when the signature underneath it is voided — the version doesn't change, so the session's own version check cannot see that |
| `emailAddendumApproval` | the approval email doesn't invite a signature that would be refused (`skipped: "base-unsigned"`, deliberately not a PERMANENT_SKIP: a scheduled send waits instead of being dropped) |
| `GET /api/addendum` → `signBlock` | the panel shows the reason where the button was, and the `?approve=` magic link stops auto-opening the signer |

Recommendation 2 is answered by the gate rather than separately: once the divergent case is refused, the
published row the base is built from IS the signed row in every project that has one, so preferring one
over the other has nothing left to choose between.

**Deliberately not changed.**

- The **never-signed** case (ASC0128's shape) still signs. The open question at recommendation 1 is still
  the owner's: should an amendment to an unaccepted quote exist at all? A voided signature reads as
  never-signed (`voidProposalSignature` nulls `signed_name`), so it falls in the same open case.
- `addendum_awaiting_signature` — the customer's required action and the portal's Change Order card still
  say "Sign" on a blocked project, and the customer lands on the panel's reason instead of a signer. The
  fact is counted in `getToolMeta` (`addendum.awaitingSignature`) and mirrored client-side in
  `gateway-client.jsx:1971`, so gating it means changing a canonical lifecycle fact that the card, the
  banner and the stage facts all read — a RED-lane change, and not this pass's.
- Recommendation 4 (a live completion through **Sign & Approve** on a stored-PDF project) is still open.

**Verified live** on a local journey-test project (ASC0130) built in the divergent shape — signed v1, v2
sent and unsigned, one pending add-on. The customer's approval link opened the portal with the reason and
no Approve & Sign button; signing v2 brought the button back.

---

## Close-out + base validity — 2026-12-16

### 1 · "Signed and attached" has to be true

`signedPdfAttachment` returning null did not stop either contract email. Both sent anyway, and the
customer's copy says, in both of its branches, *"Your agreement is signed and attached."*

- **`emailProposalSigned` (the customer's own copy) now does not send at all without the document.** It
  logs and returns `{ ok: false, error: "no-signed-pdf" }` — neither `ok` nor `skipped`, which is what
  makes `onceForProject` RELEASE the claim rather than record the email as sent, so it can still go out
  if the document appears later.
- **`emailContractSigned` (the office alert) still sends** — deliberately not aborted. It goes to
  `adminNotifyRecipients()` + Maya, never to the customer, and "a contract was signed" is worth knowing
  with or without the PDF; a signature captured through the typed-name panel never has one. What it does
  now is stop *claiming* an attachment it hasn't got (the footnote is conditional) and log that it had
  none.

**Consequence worth knowing:** `app/project/[accessId]/approval-panel.jsx` still offers a customer a
typed-name "Sign Agreement" (via `signProposalAction`), and that path stores no PDF — so a signature
captured there now sends the customer no confirmation email at all, where before it sent one claiming an
attachment. If the preferred answer is "send it, minus the word attached", that is a copy change in the
two branches of `emailProposalSigned`, not a structural one.

`tests/signed-email-requires-attachment.test.mjs` proves it on the wire rather than in the source: email
is enabled with a fake key and `fetch` is replaced, so "no email leaves" is an assertion about what was
actually sent.

### 2 · The failed-completion restore, actually failed

The restore was previously held by a source-order guard, because the throw has to land between the pointer
advance and the end of `completeAddendumSession`, and every binding in that window is an ESM import.

**It can be injected without mocking — through the database.** The statement immediately after the advance
is `UPDATE sign_sessions SET state='signed'`, so a trigger that refuses exactly that write puts the
completion into its catch block at precisely the point that matters:

```sql
CREATE TRIGGER inject_complete_fail BEFORE UPDATE ON sign_sessions
  WHEN NEW.state='signed' BEGIN SELECT RAISE(ABORT, 'injected'); END;
```

The test signs one add-on (so the contract pointer is a real prior document), arms the trigger, drives a
second to completion, and asserts `signed_doc_id` and `sign_status` are back on the first document, that
the first document is NOT voided, and that the second add-on is still `pending`. `recordSignEvent` was the
other candidate and is useless for this: it swallows its own errors by design.

### 3 · The combined document, rendered

Built for the ASC0038 shape — its payload, its `signed_name`, its `signature_data`, cloned into a
journey-test project (ASC0131) because adding an add-on to the real project would mean writing to it. The
only thing not faithful is the signing date, which is the clone's.

```
BASE SOURCE: rendered   basePages=1   totalPages=2
  field name_A (name) -> page 2
  field date_A (date) -> page 2
  field signature_A (signature) -> page 2
page 1: 1 image   <- the customer's drawn signature
page 2: 0 images  <- nothing signed there yet, which is the point
```

Page 1 carries ACCEPTANCE OF PROPOSAL with the drawn signature, the signer's name and the green ACCEPTED
stamp; page 2 is the change order with its own acceptance block and an empty signature field. All three
field offsets land on page 2 and none on the contract.

### 4 · A voided signature is a fact, not an absence

**Confirmed.** `voidProposalSignature` nulled `signed_name`, `signed_at`, `signature_data`,
`signed_fingerprint`, `signed_payload`, `signed_doc_id` and `sign_status` — after which the row is
**indistinguishable** from one that was never signed, and `addendumBaseBlocker` let a change order be
signed onto a contract somebody had just repudiated.

How the three states could be told apart:

| | never signed (a) | signed, then voided (b) | valid signature (c) |
|---|---|---|---|
| `signed_name` | null | null | set |
| voided `sign_documents` row, kind `signed` | none | one — **only on the PDF path** | none |
| `sign_events` kind `completed` | none | one — **only on the PDF path** | one |
| project event log | none | a line of prose | — |

Every inference available was partial: half of this project's signed proposals predate the PDF path, so a
typed-name signature that is then voided leaves no document and no sign event, and the event log is text.
So the void now **records itself**: `proposals.signature_voided_at` (ensure-column migration), stamped by
`voidProposalSignature` and cleared by `signProposal`. `addendumBaseBlocker` reads that and blocks state
(b) at the same five points, with its own reason naming the version. State (a) is unchanged.

One caller had to be separated out: `lib/esign/complete.js` calls `voidProposalSignature` to roll back a
completion that *failed*. Nobody signed anything in that case, so it passes `{ recordVoid: false }` — a
rollback is not a repudiation, and stamping it would block change orders on a project whose customer
simply has not signed yet.

### 5 · Voiding the contract no longer unsigns the change orders

**Confirmed, and they are distinguishable.** The bulk void was
`WHERE proposal_id=? AND kind IN ('signed','certificate')`, and add-on documents are stored under the same
`proposal_id`. They are told apart by their `meta`: an add-on's signed document and certificate carry
**`meta.addendumId`** (`lib/esign/addendum-session.js`), while the base contract's carry **`meta.option`**
(`lib/esign/complete.js`) and no `addendumId`. The void now skips any document carrying `addendumId`.

What still happens, and should: `signed_doc_id` is cleared, so the project has no contract document — on a
project with signed add-ons that pointer was the COMBINED document, which is itself an add-on document and
therefore survives as the add-on's own record rather than as the contract. The add-on record keeps its
`approved` status, its `signedFingerprint` and its certificate, and stays readable by the customer
(`lib/esign/serve.js` only restricts VOIDED documents to the office).

### Still open

- The never-signed case (a) — the owner's question from recommendation 1.
- `addendum_awaiting_signature` / customer-action wording — a RED-lane change, untouched by request.
- Recommendation 4: a live completion through **Sign & Approve** on a stored-PDF project.
