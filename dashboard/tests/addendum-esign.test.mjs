// The change order is signed as a CONTINUATION of the proposal: the add-on is appended to the contract as
// a further page, and the customer signs that last page. Not a separate document, and not a re-signature
// of the proposal — the signature that already exists stays where it is, on the page that earned it.
//
// What these tests hold in place:
//   · the join — base pages + the add-on page, with every signature field moved onto the page it now sits
//     on (an off-by-one here puts the customer's signature on the contract);
//   · the binding — the signature binds to the ADD-ON's own content fingerprint, the same one the typed-
//     name approval bound to, so editing the add-on mid-signature invalidates the session;
//   · the record — completion writes exactly the fields the old approval wrote, so the balance, the
//     lifecycle and every existing read keep working untouched;
//   · the growth — once signed, the contract IS the longer document, so a second add-on appends to it;
//   · the base — the pages in front of that signature are an agreement that was accepted, never a later
//     revision that superseded one and was never signed itself.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "add-esign-"));
process.env.EMAIL_DISABLED = "1";
process.env.TZ = "America/New_York";

let db, A, S, store, P;
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

const PAYLOAD = { options: [{ id: "A", name: "Premium Security", services: [{ key: "camera", label: "Security Cameras", items: [{ id: "i1", name: "Camera", qty: 4, price: 150 }] }] }] };
const ADDON = { id: "a1", title: "Second-floor line drop", items: [{ id: "x1", name: "Line Drop", type: "pos", qty: 1, price: 200, techPay: 60 }], at: "2026-12-01T10:00:00.000Z", status: "pending" };

// A real PNG (a diagonal stroke) so pdf-lib can actually embed it.
function makePng(w = 120, h = 40) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 4 + 1) + 1 + x * 4;
    if (Math.abs(x - (y * w) / h) < 3) raw.set([16, 32, 74, 255], o);
  }
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0); return Buffer.concat([len, t, data, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return "data:image/png;base64," + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const SIG = makePng();
const pin = (a, role = "customer") => ({ role, accessId: a, viaPin: true });
const addons = (a, list) => db.saveToolData(a, "addendum", JSON.stringify({ addendums: list }), "office");

before(async () => {
  db = await import("../lib/db.js");
  A = await import("../lib/esign/addendum-doc.js");
  S = await import("../lib/esign/addendum-session.js");
  store = await import("../lib/esign/store.js");
  P = await import("../lib/proposal.js");
});

let n = 0;
function project({ signed = false, list = [ADDON] } = {}) {
  const name = `Addendum Co ${++n}`;
  const r = db.createLeadProject(name, `addendum${n}@example.com`, `(201) 555-01${String(n).padStart(2, "0")}`, "2503 Jay Pl", "cctv", name);
  const a = r.accessId || r.access_id || r;
  db.saveProposalDraft(a, { payload: PAYLOAD, taxRate: 8, depositPct: 50 }, "T");
  db.markProposalSent(a, "T");
  if (signed) { db.selectProposalOption(a, "A"); db.signProposal(a, "Jordan Rivera", SIG, null); }
  addons(a, list);
  return a;
}

// A project whose PUBLISHED version is a later, unsigned revision of a signed one — the shape three live
// projects are in (ASC0034, ASC0058, ASC0118; docs/addendum-rerender-base.md). Signed v1, then the office
// sent v2, which nobody has signed.
function revisedAfterSigning({ signAgain = false } = {}) {
  const a = project({ signed: true });
  db.reviseProposal(a, "T");
  db.markProposalSent(a, "T");
  if (signAgain) { db.selectProposalOption(a, "A"); db.signProposal(a, "Jordan Rivera", SIG, null); }
  return a;
}

// Open → fill → the session is ready to complete.
async function ready(a, addendumId = "a1") {
  const r = await S.openAddendumSession({ accessId: a, addendumId, caller: pin(a), ip: "203.0.113.9", ua: "node-test/1.0" });
  assert.ok(r.ok, r.error);
  const placed = (r.doc.meta?.fields || []).filter((f) => f.type === "signature").map((f) => f.key);
  const sv = S.saveAddendumValues({ token: r.token, accessId: a, caller: pin(a), patch: { name: "jordan rivera", signature: { method: "draw", data: SIG }, placed } });
  assert.ok(sv.ok, sv.error);
  return r;
}

test("the add-on is APPENDED — base pages first, and every field lands on the new last page", async () => {
  const a = project();
  const built = await A.buildAddendumCombined(a, "a1");
  assert.ok(!built.error, built.error);
  assert.ok(built.basePageCount >= 1, "the contract is in front of it");
  assert.equal(built.pageCount, built.basePageCount + 1, "one change-order page, appended");
  const sig = built.fields.filter((f) => f.type === "signature");
  assert.equal(sig.length, 1, "one signature line, on the add-on");
  for (const f of built.fields) {
    assert.ok(f.page > built.basePageCount, `${f.key} landed on the contract (page ${f.page} of ${built.basePageCount} base pages)`);
    assert.ok(f.page <= built.pageCount, `${f.key} is on a page that doesn't exist`);
    for (const k of ["x", "y", "w", "h"]) assert.ok(f[k] > 0 && f[k] < 1, `${f.key}.${k} is not a page fraction`);
  }
  // The signature binds to the ADD-ON, not the proposal — the proposal is not being signed again.
  assert.equal(built.fingerprint, P.addendumFingerprint(ADDON));
});

test("an unsigned proposal is re-rendered as the base; a signed one brings its own PDF", async () => {
  const unsignedBase = A.baseProposalBytes(project());
  assert.equal(unsignedBase.source, "rendered", "no stored PDF to extend, so the contract is re-rendered");
  assert.equal(unsignedBase.docId, null);
  assert.ok(unsignedBase.bytes.length > 1000);
  // After an add-on is signed on a signed proposal, the contract IS the longer document (see below), and
  // that is what the next one extends.
  const a = project({ signed: true });
  await ready(a);
});

test("what cannot be signed, and why", async () => {
  assert.match(A.addendumSignBlocker(null), /no longer exists/);
  assert.match(A.addendumSignBlocker({ needsPricing: true, items: [{}] }), /hasn't been priced/);
  assert.match(A.addendumSignBlocker({ status: "voided", items: [{}] }), /voided/);
  assert.match(A.addendumSignBlocker({ status: "approved", items: [{}] }), /already signed/);
  assert.match(A.addendumSignBlocker({ status: "pending", items: [] }), /nothing on it/);
  assert.equal(A.addendumSignBlocker({ status: "pending", items: [{ name: "x" }] }), null);
  // A re-sign request reopens it — that is a NEW signature on the same add-on, not a second one.
  assert.equal(A.addendumSignBlocker({ status: "approved", resignRequired: true, items: [{ name: "x" }] }), null);
  // And the blocker is enforced at the door, not only in the UI.
  const a = project({ list: [{ ...ADDON, needsPricing: true }] });
  const r = await S.openAddendumSession({ accessId: a, addendumId: "a1", caller: pin(a) });
  assert.equal(r.ok, false);
  assert.match(r.error, /priced/);
});

test("signing it: the document, the record and the certificate all agree", async () => {
  const a = project();
  const r = await ready(a);
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a), ip: "203.0.113.9", ua: "node-test/1.0" });
  assert.ok(done.ok, done.error);

  // The add-on record — the SAME fields the typed-name approval wrote.
  const add = A.findAddendum(a, "a1");
  assert.equal(add.status, "approved");
  assert.equal(add.signedName, "Jordan Rivera", "the name is title-cased by the shared capture rules");
  assert.ok(add.signedAt);
  assert.equal(add.signedFingerprint, P.addendumFingerprint(ADDON), "bound to the add-on's own content");
  assert.equal(add.signatureData, SIG);
  assert.equal(add.signedDocId, done.signedDocId);
  assert.equal(add.certificateDocId, done.certificateDocId);
  assert.ok((add.history || []).some((h) => h.verb === "approved" && h.by === "Jordan Rivera"));
  assert.equal(P.addendumAwaitingCustomer(add), false, "it is no longer waiting on them");

  // The signed document: immutable, intact, and the same length as the one they were shown.
  const signed = store.getDocument(done.signedDocId);
  assert.equal(signed.kind, "signed");
  assert.equal(store.sha256Hex(signed.bytes), done.signedSha256);
  assert.ok(store.documentIntact(done.signedDocId));
  assert.equal(signed.meta.addendumId, "a1");
  assert.equal(signed.meta.pageCount, signed.meta.basePageCount + 1);
  assert.ok(store.getDocumentInfo(done.certificateDocId).kind === "certificate");

  // The unsigned original is kept, untouched — the signature is a NEW document.
  const unsigned = store.getDocumentInfo(add.unsignedDocId);
  assert.equal(unsigned.kind, "unsigned");
  assert.notEqual(unsigned.sha256, done.signedSha256);

  // And it is in the audit trail.
  const ev = store.listSignEvents(db.getPublishedProposal(a).id);
  assert.ok(ev.some((e) => e.kind === "opened"));
  assert.ok(ev.some((e) => e.kind === "completed"));
});

test("a signed contract GROWS: the next add-on is appended to the document they just signed", async () => {
  const a = project({ signed: true, list: [ADDON, { ...ADDON, id: "a2", title: "Third camera run" }] });
  const first = await A.buildAddendumCombined(a, "a1");
  const basePages = first.basePageCount;

  const r = await ready(a, "a1");
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.ok(done.ok, done.error);
  // The contract is now the longer document.
  const row = db.getPublishedProposal(a);
  assert.equal(row.signed_doc_id, done.signedDocId, "the project's contract is the document they just signed");

  // So the SECOND add-on sits after the first one, not beside it.
  const second = await A.buildAddendumCombined(a, "a2");
  assert.ok(!second.error, second.error);
  assert.equal(second.baseSource, "signed", "it extends the signed PDF, not a re-render");
  assert.equal(second.basePageCount, basePages + 1, "the first change order is now part of the contract");
  assert.equal(second.pageCount, basePages + 2);
  for (const f of second.fields) assert.ok(f.page > second.basePageCount, `${f.key} landed on an earlier page`);
});

test("an UNSIGNED proposal never has its contract pointer moved by an add-on", async () => {
  const a = project();                                  // sent, not signed
  const r = await ready(a);
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.ok(done.ok, done.error);
  const row = db.getPublishedProposal(a);
  assert.equal(row.signed_name, null, "the proposal is still unsigned");
  assert.equal(row.signed_doc_id, null, "and an add-on signature must not make it look signed");
  assert.equal(A.findAddendum(a, "a1").signedDocId, done.signedDocId, "the add-on keeps its own document");
});

test("editing the add-on after they opened it invalidates the session rather than signing the old one", async () => {
  const a = project();
  const r = await ready(a);
  addons(a, [{ ...ADDON, items: [{ ...ADDON.items[0], price: 900 }] }]);   // the office changes the price
  const v = S.validateAddendumSession(r.token, a, pin(a));
  assert.equal(v.ok, false);
  assert.equal(v.code, "CHANGED");
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.equal(done.ok, false, "and it cannot be completed at the old price");
  assert.equal(A.findAddendum(a, "a1").status, "pending", "nothing was recorded");
});

test("the token alone is not a credential, and it only works once", async () => {
  const a = project();
  const other = project();
  const r = await ready(a);
  // Somebody else's PIN grant does not open it, even with the token.
  assert.equal(S.validateAddendumSession(r.token, a, pin(other)).ok, false);
  assert.equal(S.validateAddendumSession(r.token, a, { role: "tech", accessId: a, viaPin: true }).ok, false);
  assert.equal((await S.completeAddendumSession({ token: r.token, accessId: other, caller: pin(other) })).ok, false);

  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.ok(done.ok, done.error);
  const replay = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "USED");
});

test("nothing completes without a placed signature", async () => {
  const a = project();
  const r = await S.openAddendumSession({ accessId: a, addendumId: "a1", caller: pin(a) });
  assert.ok(r.ok, r.error);
  assert.deepEqual(S.missingForAddendum({}, r.doc).sort(), ["name", "placed", "signature"]);
  // A name and a signature, but never placed → still incomplete.
  S.saveAddendumValues({ token: r.token, accessId: a, caller: pin(a), patch: { name: "Jordan Rivera", signature: { method: "draw", data: SIG } } });
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.equal(done.ok, false);
  assert.equal(done.code, "MISSING");
});

test("one stored document per add-on, rebuilt only when it is out of date", async () => {
  const a = project();
  const one = await A.ensureAddendumUnsigned(a, "a1", { by: "customer" });
  assert.equal(one.reused, false);
  const two = await A.ensureAddendumUnsigned(a, "a1", { by: "customer" });
  assert.equal(two.reused, true, "the renderer stamps today's date — signing must target the stored bytes");
  assert.equal(two.doc.id, one.doc.id);

  addons(a, [{ ...ADDON, items: [{ ...ADDON.items[0], price: 275 }] }]);
  const three = await A.ensureAddendumUnsigned(a, "a1", { by: "customer" });
  assert.equal(three.reused, false, "the content changed, so the document did");
  assert.notEqual(three.doc.id, one.doc.id);
  assert.equal(store.getDocumentInfo(one.doc.id).voided, true, "the stale one is kept for history, not served");
});

// ---- one way to sign a change order ---------------------------------------------------------------
// The typed-name endpoint is retired. It wrote a name into the add-on record and called that a signature:
// no document, no certificate, nothing binding the name to the pages the customer read. Two ways to sign
// one thing, one of them weaker, is the thing worth removing -- not just the thing worth not using.
test("POST /api/addendum no longer signs anything", () => {
  const src = read("../app/api/addendum/route.js");
  // The handler is a route module (next/headers), so it is read, not imported, here; the live 410 is
  // checked against the running server.
  const at = src.indexOf("export async function POST()");
  assert.ok(at > 0, "it still answers, rather than 404ing a page that is already open");
  const body = src.slice(at);
  assert.match(body, /status: 410/, "gone, with a reason");
  assert.match(body, /ok: false/);
  assert.match(body, /signed on the document/i, "and it says where signing happens now");
  assert.ok(!/saveToolData|signProposal|addendumFingerprint/.test(body), "and writes nothing");

  for (const gone of ["saveToolData", "signedFingerprint", "addendumFingerprint", "notifyRoles", "logProjectEvent"]) {
    assert.ok(!src.includes(gone), `the route can no longer ${gone}`);
  }
  assert.match(src, /export async function GET\(req\)/, "the add-on LIST it also serves is untouched");
  assert.match(read("../app/project/[accessId]/install-addendum.jsx"), /fetch\(`\/api\/addendum\?project=/, "which the panel still reads");
  // Nothing in the app posts to it any more.
  for (const f of ["../app/project/[accessId]/install-addendum.jsx", "../app/project/[accessId]/proposal-footer.jsx", "../app/project/[accessId]/addendum-builder.jsx"]) {
    assert.ok(!/method: "POST"[\s\S]{0,200}api\/addendum[^-]/.test(read(f)), f);
  }
});

// ---- what the signer affirms ----------------------------------------------------------------------
// A change order carries no acknowledgments (the terms were agreed on the contract this page is added to),
// so the consent sheet is skipped and the capture sheet is the whole ceremony. One tick, next to the
// signature it gates, is what keeps "I signed something" from being the customer's only account of it.
// ---- the agreement underneath -------------------------------------------------------------------
// A change order is appended to the agreement in force and signed on its last page, so the pages in front
// of that signature have to be one that was accepted. The published row is not always a signed row: send a
// revision after a signature and the base becomes an UNSIGNED proposal with empty signature boxes, which
// is what the customer would then be asked to sign an addition to.
test("a revision sent after a signature cannot carry a change order", async () => {
  const a = revisedAfterSigning();
  const row = db.getPublishedProposal(a);
  assert.equal(row.version, 2);
  assert.equal(row.signed_name, null, "the published version is the unsigned revision");
  assert.ok(db.getLatestSignedVersion(a), "while the signature on version 1 is still on record");

  const why = A.addendumBaseBlocker(a);
  assert.match(why, /Version 2 of this proposal isn't signed yet/, "and the reason names the version to fix");

  // Enforced where the document is made, where it is stored, and at the door — not only in the panel.
  assert.equal((await A.buildAddendumCombined(a, "a1")).error, why);
  assert.equal((await A.ensureAddendumUnsigned(a, "a1", { by: "customer" })).error, why);
  const open = await S.openAddendumSession({ accessId: a, addendumId: "a1", caller: pin(a) });
  assert.equal(open.ok, false);
  assert.equal(open.code, "NOT_SIGNABLE");
  assert.equal(open.error, why);
  // Nothing was built: no document exists to be served or resumed.
  assert.equal(A.findAddendum(a, "a1").unsignedDocId, undefined);
});

test("the gate is exactly that case, and no wider", async () => {
  // Signed and published are the same row — the ordinary case, untouched.
  const signed = project({ signed: true });
  assert.equal(A.addendumBaseBlocker(signed), null);
  assert.ok(!(await A.buildAddendumCombined(signed, "a1")).error);

  // Signed again after the revision: the published row IS the signature again, so it reopens.
  const resigned = revisedAfterSigning({ signAgain: true });
  assert.equal(A.addendumBaseBlocker(resigned), null, "getting it signed is what unblocks it");
  assert.ok(!(await A.buildAddendumCombined(resigned, "a1")).error);

  // NEVER signed: deliberately still allowed. An add-on against an unsigned quote works today and the
  // contract pointer is still not moved (see the pointer test above); whether it ought to exist at all is
  // the owner's call, not this gate's.
  const never = project();
  assert.equal(A.addendumBaseBlocker(never), null);
  assert.ok(!(await A.buildAddendumCombined(never, "a1")).error);

  // And nothing sent at all is still its own answer, not this one.
  const bare = db.createLeadProject("No Proposal Co", "noprop@example.com", "(201) 555-0170", "2503 Jay Pl", "cctv", "No Proposal Co");
  assert.match(A.addendumBaseBlocker(bare.accessId || bare), /no proposal on this project/i);
});

test("voiding the signature under an open session stops it from completing", async () => {
  // Two signed versions, so voiding the second leaves a signature on record and the gate applies. The
  // version never changes, so the session's own version check cannot see this one.
  const a = revisedAfterSigning({ signAgain: true });
  const r = await ready(a);
  assert.ok(S.validateAddendumSession(r.token, a, pin(a)).ok);

  db.voidProposalSignature(a);                       // admin correction: the contract is no longer signed

  const v = S.validateAddendumSession(r.token, a, pin(a));
  assert.equal(v.ok, false);
  assert.equal(v.code, "VOID");
  assert.match(v.error, /isn't signed yet/);
  const done = await S.completeAddendumSession({ token: r.token, accessId: a, caller: pin(a) });
  assert.equal(done.ok, false);
  assert.equal(A.findAddendum(a, "a1").status, "pending", "and nothing was recorded against it");
});

// The approval email INVITES a signature, so it answers to the same gate. Asserted on the source because
// this suite runs with EMAIL_DISABLED=1, which returns before any of it (and turning that off here would
// mean a test that tries to send mail).
test("the approval email is not sent while the base is unsigned", () => {
  const email = read("../lib/email.js");
  const at = email.indexOf("export async function emailAddendumApproval(");
  assert.ok(at > 0);
  const body = email.slice(at, email.indexOf("export async function", at + 10));
  assert.match(body, /addendumBaseBlocker\(accessId\)\) return \{ skipped: "base-unsigned" \}/);
  assert.ok(body.indexOf('skipped: "not-pending"') < body.indexOf("base-unsigned"), "after the add-on's own checks");
  // Not a permanent skip: signing the revision unblocks it, and the scheduled send should then still go.
  assert.ok(!read("../lib/addendum-emails.js").includes("base-unsigned"));

  // The panel learns it from the list it already reads, and shows the reason where the button was.
  const route = read("../app/api/addendum/route.js");
  assert.match(route, /signBlock: addendumBaseBlocker\(accessId\)/);
  const panel = read("../app/project/[accessId]/install-addendum.jsx");
  assert.match(panel, /setSignBlock\(j\.signBlock \|\| null\)/);
  assert.match(panel, /signBlock && !isTech && \(\s*<span className="adn-void-note">\{signBlock\}<\/span>/);
  assert.match(panel, /isCustomer && !a\.needsPricing && !signBlock && \(/, "no sign button while it is blocked");
  assert.match(panel, /!a\.needsPricing && !signBlock && \(\s*<div className="adn-email-row">/, "and no send controls either");
  assert.match(panel, /!isCustomer \|\| readOnly \|\| signBlock\) return;/, "nor does the approval link auto-open it");
});

test("a change order cannot be adopted until the attestation is ticked", () => {
  const signer = read("../app/project/[accessId]/esign/esign-signer.jsx");
  const sheet = read("../app/project/[accessId]/esign/capture-sheet.jsx");

  assert.match(signer, /export const ATTESTATION = \{ addendum: "[^"]+" \}/, "per document, beside FINISH_LABEL");
  assert.ok(!/ATTESTATION = \{[^}]*proposal:/.test(signer), "the proposal has the consent sheet instead");
  assert.match(signer, /attestation=\{ATTESTATION\[kind\] \|\| null\}/, "handed to the capture sheet by kind");

  // The gate itself: Adopt is disabled until `ready`, and `ready` now requires the tick.
  assert.match(sheet, /attestation = null/, "absent for the proposal, so nothing changes there");
  assert.match(sheet, /const ready = clean\.length >= 2 && \(!attestation \|\| attested\)/);
  assert.match(sheet, /data-testid="esign-adopt" disabled=\{!ready \|\| busy\}/);
  assert.match(sheet, /data-testid="esign-attest"/);
  assert.match(sheet, /checked=\{attested\} onChange=\{\(e\) => setAttested\(e\.target\.checked\)\}/);

  // The name stays the customer's to correct: pre-filled from the contract, still an editable input, and
  // the Name field on the page reopens this sheet (esign-signer `tap`) rather than being read-only.
  assert.match(sheet, /<input id="esg-name" className="esg-in" value=\{name\} autoComplete="name" onChange=/);
  assert.match(signer, /setSheet\("capture"\);\s+\/\/ name/);
});
