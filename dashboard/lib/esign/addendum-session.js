// Signing the change order: the session and the completion, for the document lib/esign/addendum-doc.js
// builds (the proposal with the add-on appended).
//
// This is a sibling of session.js + complete.js, not a reuse of them, for one reason that matters: those
// two refuse the moment `proposals.signed_name` is set, because a signed proposal must never be signed
// again. An add-on is signed EXACTLY THEN — onto a contract that is already signed — so running it through
// the proposal's guards would mean loosening the guard that stops a proposal being re-signed. The parts
// that carry the security (the hashed expiring token, the per-step re-validation, the claim-once
// completion, the immutable documents, the audit trail) are the same shapes, and the shared pieces —
// store.js, flatten.js, certificate.js, capture.js, access.js — are imported, not copied.
//
// What binds the signature: the ADD-ON's own content fingerprint (addendumFingerprint), exactly as the
// typed-name approval bound it before, so a change to the add-on after it was opened invalidates the
// session instead of silently signing something else.
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { sqliteHandle, getPublishedProposal, getJobByAccessId, logProjectEvent, notifyRoles } from "../db.js";
import { addendumTotals, addendumFingerprint } from "../proposal.js";
import { getDocument, getDocumentInfo, documentIntact, storeDocument, setProposalSignPointers, recordSignEvent, listSignEvents, sha256Hex, newId, voidDocument } from "./store.js";
import { maySignProposal } from "./access.js";
import { mergeValues, cleanName, parsePngDataUrl } from "./capture.js";
import { flattenSigned } from "./flatten.js";
import { buildCertificate } from "./certificate.js";
import { ensureAddendumUnsigned, findAddendum, addendumSignBlocker, addendumBaseBlocker, patchAddendum } from "./addendum-doc.js";

export const SESSION_TTL_MS = 30 * 60 * 1000;
const h = () => sqliteHandle();
const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const fail = (code, error) => ({ ok: false, code, error });

// The add-on's session rides in the shared sign_sessions table; option_key names which add-on, the way it
// names which option for a proposal. One table, one set of guards, no second signing system.
export const optionKeyFor = (addendumId) => `addendum:${addendumId}`;
export const addendumIdFrom = (optionKey) => (String(optionKey || "").startsWith("addendum:") ? String(optionKey).slice(9) : null);

const MSG = {
  DENIED: "You can't sign this change order.",
  NO_SESSION: "This signing session isn't valid. Reopen the document.",
  EXPIRED: "This signing session expired. Reopen the document to continue.",
  VOID: "This signing session was cancelled because the change order moved on. Reopen it to review.",
  USED: "This change order was already signed.",
  CHANGED: "The change order was edited since you opened it. Reopen it to review the update.",
  TAMPERED: "The document failed its integrity check.",
};

export const publicSession = (s) => ({ id: s.id, expiresAt: s.expires_at, state: s.state, addendumId: addendumIdFrom(s.option_key), version: s.version });
const rowBy = (tokenHash) => h().prepare("SELECT * FROM sign_sessions WHERE token_hash=?").get(tokenHash) || null;
const parseValues = (s) => { try { return s.values_json ? JSON.parse(s.values_json) : {}; } catch { return {}; } };

function sameSigner(s, caller) {
  if (!caller || caller.role !== s.signer_role) return false;
  if (s.via_pin) return !!caller.viaPin && String(caller.accessId) === String(s.project_access_id);
  return !caller.viaPin && caller.id != null && Number(caller.id) === Number(s.signer_user_id);
}

// Everything is re-checked on every step against the CURRENT cookies and the CURRENT record: a leaked
// token on its own opens nothing, and a token that was valid a minute ago is not assumed to still be.
export function validateAddendumSession(token, accessId, caller, { now = Date.now() } = {}) {
  if (!token || typeof token !== "string" || token.length < 20) return fail("NO_SESSION", MSG.NO_SESSION);
  const s = rowBy(hashToken(token));
  if (!s || !same(s.token_hash, hashToken(token))) return fail("NO_SESSION", MSG.NO_SESSION);
  const addendumId = addendumIdFrom(s.option_key);
  if (!addendumId) return fail("NO_SESSION", MSG.NO_SESSION);
  if (String(s.project_access_id).toLowerCase() !== String(accessId || "").toLowerCase()) return fail("DENIED", MSG.DENIED);
  if (!maySignProposal(caller, s.project_access_id) || !sameSigner(s, caller)) return fail("DENIED", MSG.DENIED);
  if (s.state === "signed") return fail("USED", MSG.USED);
  if (s.state === "completing") return fail("BUSY", "This document is being signed.");
  if (s.state === "void") return fail("VOID", MSG.VOID);
  if (s.state === "expired" || Number(s.expires_at) <= now) {
    if (s.state === "open") h().prepare("UPDATE sign_sessions SET state='expired' WHERE id=? AND state='open'").run(s.id);
    return fail("EXPIRED", MSG.EXPIRED);
  }
  // The contract underneath has to be the one the document was built on: publishing a revision moves the
  // published row, which changes the base pages, which makes what the customer is looking at out of date.
  const row = getPublishedProposal(s.project_access_id);
  if (!row || row.id !== s.proposal_id || row.version !== s.version) return fail("VOID", MSG.VOID);
  const add = findAddendum(s.project_access_id, addendumId);
  const why = addendumSignBlocker(add);
  if (why) return fail(add?.status === "approved" ? "USED" : "CHANGED", why);
  // The contract underneath has to still be a signed one. Voiding the proposal's signature leaves the
  // published row unsigned at the SAME version, so the version check above cannot see it.
  const baseWhy = addendumBaseBlocker(s.project_access_id, row);
  if (baseWhy) return fail("VOID", baseWhy);
  // Against the LIVE add-on, not against the document's own record of it: the stored document and the
  // session agree with each other by construction, so comparing those two would never catch the thing
  // that actually matters — the office editing the add-on while the customer has it open.
  if (addendumFingerprint(add) !== s.fingerprint) return fail("CHANGED", MSG.CHANGED);
  const doc = getDocumentInfo(s.doc_id);
  if (!doc || doc.voided || doc.sha256 !== s.doc_sha256 || doc.proposal_id !== row.id) return fail("CHANGED", MSG.CHANGED);
  if (doc.meta?.fingerprint !== s.fingerprint) return fail("CHANGED", MSG.CHANGED);
  if (!documentIntact(s.doc_id)) return fail("TAMPERED", MSG.TAMPERED);
  return { ok: true, session: s, row, add, doc, values: parseValues(s) };
}

// Where the contract pointer goes when an add-on is signed, and where it goes back to if the rest of the
// completion then fails. Null when there is nothing to move (see the call site).
export function contractPointerFor(row, signedDocId) {
  if (!row?.signed_name) return null;
  return {
    advance: { signedDocId, signStatus: "signed" },
    undo: { signedDocId: row.signed_doc_id || null, signStatus: row.sign_status || "signed" },
  };
}

// Open (or resume) a signing session for one add-on.
export function startAddendumSession({ accessId, addendumId, caller, resumeToken = null, ip = null, ua = null, now = Date.now() }) {
  if (!maySignProposal(caller, accessId)) return fail("DENIED", MSG.DENIED);
  const optKey = optionKeyFor(addendumId);
  if (resumeToken) {
    const v = validateAddendumSession(resumeToken, accessId, caller, { now });
    if (v.ok && v.session.option_key === optKey) {
      h().prepare("UPDATE sign_sessions SET expires_at=? WHERE id=?").run(now + SESSION_TTL_MS, v.session.id);
      return { ok: true, token: resumeToken, session: publicSession({ ...v.session, expires_at: now + SESSION_TTL_MS }), doc: v.doc, values: v.values, row: v.row, add: v.add, resumed: true };
    }
  }
  return { ok: true, pending: true, optKey, accessId, addendumId, caller, ip, ua, now };
}

// The open itself needs to build the PDF, which is async (pdf-lib). Split from the guard above so the
// synchronous checks fail fast and nothing is built for a caller who may not sign.
export async function openAddendumSession({ accessId, addendumId, caller, resumeToken = null, ip = null, ua = null, now = Date.now() }) {
  const pre = startAddendumSession({ accessId, addendumId, caller, resumeToken, ip, ua, now });
  if (!pre.pending) return pre;
  const r = await ensureAddendumUnsigned(accessId, addendumId, { by: caller.role });
  if (r.error) return fail("NOT_SIGNABLE", r.error);
  const { row, doc, add, fingerprint } = r;
  const optKey = optionKeyFor(addendumId);
  const viaPin = caller.viaPin ? 1 : 0;
  // One live session per signer per add-on: opening again replaces the earlier one.
  h().prepare("UPDATE sign_sessions SET state='void', void_reason='replaced' WHERE proposal_id=? AND option_key=? AND state='open' AND signer_role=? AND via_pin=? AND COALESCE(signer_user_id,0)=COALESCE(?,0)")
    .run(row.id, optKey, caller.role, viaPin, caller.id ?? null);
  const token = randomBytes(24).toString("base64url");
  const id = newId(12);
  const project = getJobByAccessId(accessId);
  // Their name is already on the contract; asking them to retype it to sign an addition to it is a
  // question we know the answer to.
  const seedName = cleanName(String(project?.contact_name || project?.customer || ""));
  const seedValues = seedName ? { name: seedName } : {};
  h().prepare(`INSERT INTO sign_sessions (id, token_hash, proposal_id, project_access_id, version, option_key, doc_id, doc_sha256, fingerprint,
      signer_role, signer_user_id, signer_email, via_pin, expires_at, ip, ua, values_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, hashToken(token), row.id, row.project_access_id, row.version, optKey, doc.id, doc.sha256, fingerprint,
      caller.role, caller.id ?? null, caller.email ? String(caller.email).toLowerCase() : null, viaPin, now + SESSION_TTL_MS, ip, ua ? String(ua).slice(0, 300) : null,
      seedName ? JSON.stringify(seedValues) : null);
  recordSignEvent({ accessId: row.project_access_id, proposalId: row.id, sessionId: id, kind: "opened", actor: caller.role, ip, ua,
    detail: { addendumId, docSha256: doc.sha256, pages: doc.meta?.pageCount, basePages: doc.meta?.basePageCount } });
  return { ok: true, token, session: publicSession(rowBy(hashToken(token))), doc, values: seedValues, row, add };
}

export function saveAddendumValues({ token, accessId, caller, patch: p, ip = null, ua = null, now = Date.now() }) {
  const v = validateAddendumSession(token, accessId, caller, { now });
  if (!v.ok) return v;
  const merged = mergeValues(v.values, p, new Date(now));
  if (merged.error) return fail("BAD_VALUE", merged.error);
  h().prepare("UPDATE sign_sessions SET values_json=?, expires_at=? WHERE id=?").run(JSON.stringify(merged.values), now + SESSION_TTL_MS, v.session.id);
  for (const k of ["name", "signature", "acks", "placed"]) {
    if (p?.[k] !== undefined) recordSignEvent({ accessId: v.session.project_access_id, proposalId: v.row.id, sessionId: v.session.id, kind: `set_${k}`, actor: caller.role, ip, ua,
      detail: k === "signature" ? { method: p.signature.method } : k === "placed" ? { placed: merged.values.placed } : null });
  }
  return { ok: true, values: merged.values, expiresAt: now + SESSION_TTL_MS, row: v.row, doc: v.doc, session: v.session };
}

// What an add-on signature needs: a name, a signature, and every signature field actually placed. No
// acknowledgments — the terms were agreed on the contract this page is being added to, and asking the
// customer to re-accept them for a line item would be asking a question that was already answered.
export function missingForAddendum(values, doc) {
  const out = [];
  if (!cleanName(values?.name)) out.push("name");
  if (!parsePngDataUrl(values?.signature?.data).ok) out.push("signature");
  const sigKeys = (doc?.meta?.fields || []).filter((f) => f.type === "signature").map((f) => f.key);
  const placed = new Set(Array.isArray(values?.placed) ? values.placed : []);
  if (sigKeys.some((k) => !placed.has(k))) out.push("placed");
  return out;
}

const ROLE_LABEL = { customer: "Customer", admin: "Admin (signing on the customer's behalf)", manager: "Manager (signing on the customer's behalf)" };
const EVENT_LABEL = { opened: "Document opened", set_name: "Name entered", set_signature: "Signature adopted", set_placed: "Signature placed", completed: "Signed" };
const METHOD = { draw: "Drawn", type: "Typed", upload: "Uploaded image" };

// Finish: flatten the signature onto the stored bytes, record it on the add-on the way the typed-name
// approval did, and store the signed document + its certificate. Claimed atomically, so a replayed token
// finds the session already taken rather than signing twice.
export async function completeAddendumSession({ token, accessId, caller, ip = null, ua = null, now = Date.now() }) {
  const v = validateAddendumSession(token, accessId, caller, { now });
  if (!v.ok) return v;
  const { session: s, row, add, doc, values } = v;
  const addendumId = addendumIdFrom(s.option_key);
  if (missingForAddendum(values, doc).length) return fail("MISSING", "Add your signature before the change order is complete.");

  const claim = h().prepare("UPDATE sign_sessions SET state='completing' WHERE id=? AND state='open'").run(s.id);
  if (claim.changes !== 1) return fail("USED", MSG.USED);
  const release = () => h().prepare("UPDATE sign_sessions SET state='open' WHERE id=? AND state='completing'").run(s.id);

  const created = [];
  let wrote = null;
  let advanced = null;          // the pointer move, and how to undo it, once it has actually been made
  try {
    const unsigned = getDocument(doc.id);
    const fields = doc.meta?.fields || [];
    // Dry run first: prove the signature embeds and every field is on a real page BEFORE the record moves.
    await flattenSigned({ unsignedBytes: unsigned.bytes, fields, values, signedAt: new Date().toISOString().replace("T", " ").slice(0, 19) });

    // The await above yielded: re-assert that nothing changed underneath while we were busy.
    const still = validateAddendumSession(token, accessId, caller, { now: Date.now() });
    if (!still.ok && still.code !== "BUSY") throw new Error(still.error);

    const signedAt = new Date().toISOString().replace("T", " ").slice(0, 19);
    const reference = `ADD-${String(row.id).padStart(4, "0")}-${addendumId}`;
    const signedBytes = await flattenSigned({ unsignedBytes: unsigned.bytes, fields, values, signedAt,
      title: `Signed change order — ${doc.meta?.fileName || ""}`.trim(),
      meta: { certify: true, reference, fingerprint: s.fingerprint, via: s.via_pin ? "Project PIN" : "Account sign-in", ip } });
    const signedSha = sha256Hex(signedBytes);
    const project = getJobByAccessId(accessId);

    const events = [...listSignEvents(row.id).filter((e) => e.session_id === s.id)
      .map((e) => ({ at: e.created_at, label: `${EVENT_LABEL[e.kind] || e.kind}${e.kind === "set_signature" ? (() => { try { return ` (${(METHOD[JSON.parse(e.detail || "{}").method] || "").toLowerCase()})`; } catch { return ""; } })() : ""}`, ip: e.ip })),
      { at: signedAt, label: "Signed", ip }];
    const certBytes = await buildCertificate({
      reference, version: row.version, optionKey: s.option_key, projectId: String(accessId), fileName: doc.meta?.fileName || null,
      fingerprint: s.fingerprint, unsignedSha256: doc.sha256, signedSha256: signedSha, signedAt,
      signer: { name: values.name, role: ROLE_LABEL[caller.role] || caller.role, email: s.signer_email || project?.contact_email || null, via: s.via_pin ? "Project PIN" : "Account sign-in" },
      ip, ua,
      fields: [
        { label: "Name", method: "Typed by the signer" },
        { label: "Signature", method: METHOD[values.signature.method] || values.signature.method },
        { label: "Date", method: "Stamped by the server at signing" },
      ],
      acks: [], events,
    });
    const cert = storeDocument({ proposalId: row.id, accessId, version: row.version, kind: "certificate", bytes: certBytes, createdBy: values.name,
      meta: { addendumId, signedSha256: signedSha, fileName: `Certificate of Completion - ${reference}.pdf` } });
    created.push(cert.id);
    const baseName = (doc.meta?.fileName || "Change order.pdf").replace(/\.pdf$/i, "");
    const stored = storeDocument({ proposalId: row.id, accessId, version: row.version, kind: "signed", bytes: signedBytes, createdBy: values.name,
      meta: { addendumId, fromDocId: doc.id, unsignedSha256: doc.sha256, fingerprint: s.fingerprint, certificateDocId: cert.id,
        signer: values.name, signedAt, pageCount: doc.meta?.pageCount, basePageCount: doc.meta?.basePageCount, fileName: `${baseName} - Signed.pdf` } });
    created.push(stored.id);

    // The add-on record — the SAME fields the typed-name approval wrote, so the balance, the lifecycle,
    // `addendumAwaitingCustomer` and every existing read keep working with nothing changed.
    const wasResign = !!add.signedFingerprint;
    wrote = patchAddendum(accessId, addendumId, {
      status: "approved", signedName: values.name, signedAt, signatureData: values.signature.data,
      signedFingerprint: s.fingerprint, resignRequired: undefined,
      signedDocId: stored.id, certificateDocId: cert.id, unsignedDocId: doc.id,
      history: [...(add.history || []), { verb: wasResign ? "re-signed" : "approved", at: signedAt, by: values.name }],
    }, values.name);
    if (!wrote) throw new Error("The change order couldn't be recorded.");

    // The contract becomes the longer document — but only where there IS a signed contract to extend. On a
    // proposal nobody has signed yet, advancing the pointer would make an unsigned proposal look signed.
    const ptr = contractPointerFor(row, stored.id);
    if (ptr) { setProposalSignPointers(row.id, ptr.advance); advanced = ptr; }

    h().prepare("UPDATE sign_sessions SET state='signed', completed_at=datetime('now','localtime') WHERE id=?").run(s.id);
    const total = addendumTotals(wrote).total;
    recordSignEvent({ accessId, proposalId: row.id, sessionId: s.id, kind: "completed", actor: values.name, ip, ua,
      detail: { addendumId, signedDocId: stored.id, certificateDocId: cert.id, unsignedSha256: doc.sha256, signedSha256: signedSha, fingerprint: s.fingerprint } });
    try { logProjectEvent(accessId, { kind: "sign", label: `Add-on ${wasResign ? "re-signed" : "approved"} (PDF) · ${wrote.title || "Job-site add-on"} — $${total.toFixed(2)}`, money: true, actor: values.name }); } catch { /* the log is best-effort */ }
    try { notifyRoles(["admin", "manager"], { type: "signature", title: `Add-on ${wasResign ? "re-signed" : "signed"}`, body: `${values.name} signed "${wrote.title || "Job-site add-on"}" (${accessId}) — $${total.toFixed(2)}.`, link: `/project/${accessId}` }); } catch { /* best-effort */ }
    try { const { revalidatePath } = await import("next/cache"); revalidatePath(`/project/${accessId}`); } catch { /* not in a request context */ }
    return { ok: true, addendum: wrote, signedDocId: stored.id, certificateDocId: cert.id, signedSha256: signedSha };
  } catch (e) {
    // Leave nothing half-signed: undo the record, stop serving the documents this attempt made.
    try {
      if (wrote) patchAddendum(accessId, addendumId, { status: add.status, signedName: add.signedName, signedAt: add.signedAt,
        signatureData: add.signatureData, signedFingerprint: add.signedFingerprint, history: add.history }, "system");
      for (const id of created) voidDocument(id);
      // Put the contract pointer back AFTER the void, because voidDocument clears a pointer that
      // references the document it withdraws, which is this one. Back, not cleared: unlike a first
      // signature, an add-on is signed onto a contract that ALREADY has a signed document, and nulling
      // the pointer would lose it.
      if (advanced) setProposalSignPointers(row.id, advanced.undo);
    } catch { /* best effort */ }
    release();
    return fail("ERROR", e?.message || "Couldn't finish signing. Please try again.");
  }
}
