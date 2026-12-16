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
