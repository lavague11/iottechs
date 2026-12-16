// "Your agreement is signed and attached" has to be true. signedPdfAttachment returns null when there is
// no usable document — nothing stored (a signature captured outside the PDF path) or the stored one voided
// — and until now both contract emails sent anyway: the customer's own copy promised an attachment that
// was not there, and the office alert said the same in its footnote.
//
// These tests actually SEND: email is enabled with a fake key and `fetch` is replaced, so the assertion is
// about what reaches the wire (nothing, for the customer) rather than about the shape of the source.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "signed-email-"));
process.env.TZ = "America/New_York";
delete process.env.EMAIL_DISABLED;          // this file is the one that needs sending to be live
process.env.RESEND_API_KEY = "re_test_not_a_real_key";

let db, store, email;
const PAYLOAD = { options: [{ id: "A", name: "Premium", services: [{ key: "camera", label: "Security Cameras", items: [{ id: "i1", name: "Camera", qty: 4, price: 150 }] }] }] };

// Every outbound send is a fetch to Resend. Replacing it is what makes "no email leaves" an assertion
// rather than a reading of the code — and it also guarantees this suite can never send anything.
const sent = [];
const realFetch = globalThis.fetch;
before(async () => {
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init?.body || "{}") });
    return { ok: true, status: 200, json: async () => ({ id: `fake_${sent.length}` }), text: async () => "" };
  };
  db = await import("../lib/db.js");
  store = await import("../lib/esign/store.js");
  email = await import("../lib/email.js");
});
beforeEach(() => { sent.length = 0; });
after(() => { globalThis.fetch = realFetch; });

let n = 0;
// A signed proposal with a stored signed PDF the project points at — the shape every PDF-path signature
// leaves behind.
function signedProject({ withDoc = true } = {}) {
  const name = `Attach Co ${++n}`;
  const r = db.createLeadProject(name, `attach${n}@example.com`, `(201) 555-03${String(n).padStart(2, "0")}`, "2503 Jay Pl", "cctv", name);
  const a = r.accessId || r.access_id || r;
  db.saveProposalDraft(a, { payload: PAYLOAD, depositPct: 50 }, "T");
  db.markProposalSent(a, "T");
  db.selectProposalOption(a, "A");
  db.signProposal(a, "Jordan Rivera", null, null);
  const row = db.getPublishedProposal(a);
  if (!withDoc) return { a, row, doc: null };
  const doc = store.storeDocument({ proposalId: row.id, accessId: a, version: row.version, kind: "signed",
    bytes: Buffer.from("%PDF-1.7\nsigned contract bytes\n%%EOF"), meta: { option: "A", fileName: "Contract - Signed.pdf" } });
  store.setProposalSignPointers(row.id, { signedDocId: doc.id, signStatus: "signed" });
  return { a, row, doc };
}
const toCustomer = () => sent.filter((s) => /proposal is signed/i.test(s.body.subject || ""));

test("email really is live here — otherwise the rest of this file proves nothing", () => {
  assert.equal(email.emailEnabled(), true, "a fake key, a stubbed fetch, and sending ON");
});

test("the customer's copy goes out WITH the signed agreement attached", async () => {
  const { a } = signedProject();
  const r = await email.emailProposalSigned(a);
  assert.ok(r.ok || r.id, JSON.stringify(r));
  const mail = toCustomer();
  assert.equal(mail.length, 1, "one email");
  assert.equal(mail[0].url, "https://api.resend.com/emails");
  assert.equal(mail[0].body.attachments?.length, 1, "and the agreement is on it");
  assert.match(mail[0].body.attachments[0].filename, /Signed Proposal/);
  assert.match(mail[0].body.html, /signed and attached/i, "which is what the copy claims");
});

test("a VOIDED document means no email leaves at all", async () => {
  const { a, doc } = signedProject();
  store.voidDocument(doc.id);
  assert.equal(await email.signedPdfAttachment(a), null, "nothing to attach");

  const r = await email.emailProposalSigned(a);
  assert.equal(sent.length, 0, "and nothing was sent — the copy would have promised an attachment");
  assert.equal(r.ok, false, "no send to report");
  assert.equal(r.error, "no-signed-pdf");
  // onceForProject must RELEASE the claim on this outcome, or the email could never go out later.
  assert.equal(r.retryable, true, "not marked sent forever");

  // Proof of that: restore a usable document and the same call now sends.
  const row = db.getPublishedProposal(a);
  const fresh = store.storeDocument({ proposalId: row.id, accessId: a, version: row.version, kind: "signed",
    bytes: Buffer.from("%PDF-1.7\nreplacement\n%%EOF"), meta: { option: "A", fileName: "Contract - Signed.pdf" } });
  store.setProposalSignPointers(row.id, { signedDocId: fresh.id, signStatus: "signed" });
  const again = await email.emailProposalSigned(a);
  assert.ok(again.ok || again.id, JSON.stringify(again));
  assert.equal(toCustomer().length, 1);
});

test("a signature with no stored PDF at all is the same answer", async () => {
  const { a } = signedProject({ withDoc: false });        // the typed-name path leaves no document
  const r = await email.emailProposalSigned(a);
  assert.equal(sent.length, 0);
  assert.equal(r.error, "no-signed-pdf");
});

test("the OFFICE alert still goes without the PDF — but it stops saying one is attached", async () => {
  const { a, doc } = signedProject();
  await email.emailContractSigned(a, { signerName: "Jordan Rivera", version: 1 });
  const withDoc = sent.filter((s) => /signed proposal/i.test(s.body.subject || ""));
  assert.ok(withDoc.length >= 1, "the office is told");
  assert.equal(withDoc[0].body.attachments?.length, 1);
  assert.match(withDoc[0].body.html, /attached and saved to the project/);

  sent.length = 0;
  store.voidDocument(doc.id);
  await email.emailContractSigned(a, { signerName: "Jordan Rivera", version: 1 });
  assert.ok(sent.length >= 1, "a signed contract is still worth knowing about, PDF or not");
  assert.equal(sent[0].body.attachments, undefined, "there is nothing to attach");
  assert.ok(!/attached and saved to the project/.test(sent[0].body.html), "so it does not say there is");
  assert.match(sent[0].body.html, /open the project to review it/);
});
