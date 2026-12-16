// A withdrawn document is withdrawn EVERYWHERE. docs/addendum-rerender-base.md found three ways a voided
// sign_documents row could still act as the contract:
//
//   · voidDocument was a bare UPDATE, so a proposal kept pointing at the document it had just withdrawn;
//   · signedPdfAttachment never looked at `voided`, so that document could be emailed to the customer as
//     the signed agreement (the general contract path -- emailContractSigned AND emailProposalSigned);
//   · the add-on completion's failure path voided the documents it had created but left the contract
//     pointer advanced onto one of them.
//
// The rows themselves are never touched: voiding is the only way a document goes away, and the audit trail
// keeps it. What changes is who is still allowed to call it the contract.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "esign-void-"));
process.env.EMAIL_DISABLED = "1";
process.env.TZ = "America/New_York";

let db, store, email, S;
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const PAYLOAD = { options: [{ id: "A", name: "Premium", services: [{ key: "camera", label: "Security Cameras", items: [{ id: "i1", name: "Camera", qty: 4, price: 150 }] }] }] };

before(async () => {
  db = await import("../lib/db.js");
  store = await import("../lib/esign/store.js");
  email = await import("../lib/email.js");
  S = await import("../lib/esign/addendum-session.js");
});

let n = 0;
// A real project with a real sent + signed proposal, and a stored "signed" document it points at.
function signedProject() {
  const name = `Void Co ${++n}`;
  const r = db.createLeadProject(name, `void${n}@example.com`, `(201) 555-02${String(n).padStart(2, "0")}`, "2503 Jay Pl", "cctv", name);
  const a = r.accessId || r.access_id || r;
  db.saveProposalDraft(a, { payload: PAYLOAD, depositPct: 50 }, "T");
  db.markProposalSent(a, "T");
  db.selectProposalOption(a, "A");
  db.signProposal(a, "Jordan Rivera", null, null);
  const row = db.getPublishedProposal(a);
  const doc = store.storeDocument({ proposalId: row.id, accessId: a, version: row.version, kind: "signed",
    bytes: Buffer.from("%PDF-1.7\nnot a real pdf, but real bytes\n%%EOF"), meta: { fileName: "Contract - Signed.pdf" } });
  store.setProposalSignPointers(row.id, { signedDocId: doc.id, signStatus: "signed" });
  return { a, row, doc };
}
const rowOf = (a) => db.getPublishedProposal(a);

test("voiding a document takes the pointer with it, and keeps the row", () => {
  const { a, doc } = signedProject();
  assert.equal(rowOf(a).signed_doc_id, doc.id, "the fixture points at it");

  store.voidDocument(doc.id);

  assert.equal(rowOf(a).signed_doc_id, null, "no proposal still calls a withdrawn document its contract");
  const info = store.getDocumentInfo(doc.id);
  assert.ok(info, "the document is still there -- voiding is not deletion");
  assert.equal(info.voided, true);
  assert.ok(store.documentIntact(doc.id), "and its bytes are untouched, so the audit trail still holds");
});

test("a voided document is never emailed as the signed contract", async () => {
  const { a, row, doc } = signedProject();
  // While it stands, it IS the attachment.
  const before_ = await email.signedPdfAttachment(a);
  assert.ok(before_?.content, "the live signed PDF is attached");
  assert.match(before_.filename, /\.pdf$/);

  store.voidDocument(doc.id);
  assert.equal(await email.signedPdfAttachment(a), null, "nothing to attach once the pointer is cleared");

  // The guard that matters: a pointer that survives the void anyway. voidProposalSignature voids in bulk
  // by proposal_id, older rows predate the pointer-clearing, and a stale pointer is exactly the case where
  // a customer would otherwise receive a withdrawn agreement as their contract.
  db.sqliteHandle().prepare("UPDATE proposals SET signed_doc_id=? WHERE id=?").run(doc.id, row.id);
  assert.equal(rowOf(a).signed_doc_id, doc.id, "the stale pointer is back");
  assert.equal(await email.signedPdfAttachment(a), null, "and the voided document is still not the contract");
});

test("the two contract emails both read that one attachment, so neither can be fixed alone", () => {
  const src = read("../lib/email.js");
  const callers = src.split("\n").filter((l) => /await signedPdfAttachment\(/.test(l));
  assert.equal(callers.length, 2, "the office alert and the customer's own copy");
  for (const fn of ["emailContractSigned", "emailProposalSigned"]) {
    const at = src.indexOf(`export async function ${fn}(`);
    assert.ok(at > 0, `${fn} exists`);
    assert.match(src.slice(at, at + 3000), /await signedPdfAttachment\(accessId\)/, `${fn} attaches it`);
  }
  assert.match(src, /if \(!d\?\.bytes \|\| d\.voided\) return null;/, "one check, in the one place that reads the bytes");
});

// ---- the add-on completion's failure path ---------------------------------------------------------
// An add-on is signed onto a contract that ALREADY has a signed document. So a failed completion must put
// the pointer BACK, not clear it the way a failed first signature does (lib/esign/complete.js) -- clearing
// it would lose the contract that was already signed.
test("the contract pointer knows where it came from, and where it goes back to", () => {
  const { a, row, doc } = signedProject();
  const next = "f".repeat(32);

  const ptr = S.contractPointerFor(rowOf(a), next);
  assert.deepEqual(ptr.advance, { signedDocId: next, signStatus: "signed" });
  assert.deepEqual(ptr.undo, { signedDocId: doc.id, signStatus: "signed" }, "back to the contract that was already signed");

  // And the undo actually restores the row.
  store.setProposalSignPointers(row.id, ptr.advance);
  assert.equal(rowOf(a).signed_doc_id, next);
  store.setProposalSignPointers(row.id, ptr.undo);
  assert.equal(rowOf(a).signed_doc_id, doc.id);
  assert.equal(rowOf(a).sign_status, "signed");
});

test("an unsigned proposal has no pointer to move, so none to undo either", () => {
  const name = `Void Co ${++n}`;
  const r = db.createLeadProject(name, `void${n}@example.com`, "(201) 555-0299", "2503 Jay Pl", "cctv", name);
  const a = r.accessId || r.access_id || r;
  db.saveProposalDraft(a, { payload: PAYLOAD }, "T");
  db.markProposalSent(a, "T");
  assert.equal(S.contractPointerFor(rowOf(a), "f".repeat(32)), null,
    "advancing it would make an unsigned proposal look signed");
  assert.equal(S.contractPointerFor(null, "f".repeat(32)), null);
});

test("the failure path undoes the pointer AFTER voiding the documents it made", () => {
  const src = read("../lib/esign/addendum-session.js");
  const at = src.indexOf("  } catch (e) {", src.indexOf("export async function completeAddendumSession("));
  const body = src.slice(at, src.indexOf("return fail(\"ERROR\"", at));
  const voidAt = body.indexOf("voidDocument(id)");
  const undoAt = body.indexOf("setProposalSignPointers(row.id, advanced.undo)");
  assert.ok(voidAt > 0, "the documents this attempt created stop being served");
  assert.ok(undoAt > 0, "and the contract pointer goes back");
  assert.ok(voidAt < undoAt, "in that order -- voidDocument clears the very pointer we are restoring");
  assert.match(src, /let advanced = null;/, "only undone where the advance actually happened");
});
