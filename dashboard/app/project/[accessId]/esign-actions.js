"use server";

// Server actions for the PDF-first proposal signer (lib/esign/). Every action re-derives the caller from
// the cookies and re-validates the signing session (ownership, signer, expiry, version, fingerprint,
// document hash) — the client's props, ids and fingerprints are display-only and never trusted.
import { headers } from "next/headers";
import { callerFromCookies } from "../../../lib/esign/access";
import { startSession, saveValues, publicSession } from "../../../lib/esign/session";
import { requiredAcks, missingRequired } from "../../../lib/esign/capture";
import { completeSession } from "../../../lib/esign/complete";
import { openAddendumSession, saveAddendumValues, completeAddendumSession, missingForAddendum, publicSession as publicAddendumSession } from "../../../lib/esign/addendum-session";
import { trustedClientIp } from "../../../lib/esign/client-ip";
import { sanitizeProposal } from "../../../lib/proposal";

async function ctx() {
  const h = await headers();
  // The signing IP goes on the legal certificate: trusted-proxy hop only, never the client-supplied leftmost XFF entry.
  return { caller: await callerFromCookies(h.get("cookie")), ip: trustedClientIp((n) => h.get(n)), ua: h.get("user-agent") || null };
}

// Public view of a stored document — never the bytes (those come through the gated /api/proposal-doc/[id]).
const docView = (d) => ({ id: d.id, sha256: d.sha256, version: d.version, fileName: d.meta?.fileName || null, pageCount: d.meta?.pageCount || 0, fields: d.meta?.fields || [], option: d.meta?.option || null });
const payloadOf = (row) => { try { return JSON.parse(row.payload || "{}"); } catch { return {}; } };
// Which acks apply is read from the STORED unsigned doc's meta (does it carry survey / mockup pages), so
// the survey/mockup sign-off tracks the actual document, not anything the client sends.
const factsOf = (doc) => ({ hasSurvey: !!doc?.meta?.hasSurvey, hasMockup: !!doc?.meta?.hasMockup, option: doc?.meta?.option || null });
// What the client may keep of the captured values (it already holds them; nothing here is secret from the signer).
const valuesView = (v, row, doc) => ({ name: v?.name || null, signature: v?.signature ? { method: v.signature.method, data: v.signature.data } : null, acks: v?.acks || {}, placed: Array.isArray(v?.placed) ? v.placed : [], missing: missingRequired(v, payloadOf(row), factsOf(doc)) });
const ackList = (row, doc) => requiredAcks(payloadOf(row), factsOf(doc)).map((a) => ({ key: a.key, required: !!a.required }));
const err = (r) => ({ error: r.error || "Couldn't sign.", code: r.code });

// A customer who asked to reopen an expired quote can't sign until staff re-send the proposal. Blocked while
// reopen_requested_at is set and the published proposal hasn't been re-sent since (newer sent_at clears it).
async function reopenBlocked(accessId) {
  try {
    const { getJobByAccessId, getPublishedProposal } = await import("../../../lib/db");
    const proj = getJobByAccessId(accessId);
    const req = proj?.reopen_requested_at;
    if (!req) return false;
    const sent = getPublishedProposal(accessId)?.sent_at;
    return !sent || new Date(sent).getTime() <= new Date(req).getTime();
  } catch { return false; }
}
const REOPEN_MSG = "This quote expired and your team is refreshing the price — you'll be able to sign once they send the updated proposal.";

// Open (or resume, with `resumeToken`) a signing session for one option. Generates + stores the unsigned
// PDF the first time (or when the content changed); returns the token, document and any saved values.
// The survey/mockup appendix is NOT passed here — it's multi-MB client-rendered images with nested
// arrays, which a server action can't carry (1–8 MB body cap + "Maximum array nesting" on the flight
// payload). The client POSTs it to /api/esign/prepare first (a route handler, no such caps), which builds
// the unsigned doc WITH those pages; this action then opens the session on that already-built doc.
export async function startSignAction(accessId, optKey, resumeToken = null) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  if (await reopenBlocked(accessId)) return { error: REOPEN_MSG, code: "REOPEN_PENDING" };
  let r;
  try { r = startSession({ accessId, optKey: String(optKey || ""), caller, resumeToken, ip, ua }); }
  catch (e) { return { error: "Couldn't prepare the document.", code: "ERROR" }; }
  if (!r.ok) return err(r);
  return { ok: true, token: r.token, session: publicSession(r.session), doc: docView(r.doc), values: valuesView(r.values, r.row, r.doc), acks: ackList(r.row, r.doc), resumed: !!r.resumed };
}

// Save the signer's name / adopted signature / acknowledgments on the session (validated server-side).
export async function saveSignValuesAction(accessId, token, patch) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  const r = saveValues({ token, accessId, caller, patch: patch || {}, ip, ua });
  if (!r.ok) return err(r);
  return { ok: true, values: valuesView(r.values, r.row, r.doc), expiresAt: r.expiresAt };
}

// Finish: flatten the signed PDF, run the existing accept + sign lifecycle, write the certificate.
// `acks` (optional) is merged first so the consent sheet can confirm and sign in one round trip.
export async function completeSignAction(accessId, token, acks = null) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  if (await reopenBlocked(accessId)) return { error: REOPEN_MSG, code: "REOPEN_PENDING" };
  if (acks) { const r = saveValues({ token, accessId, caller, patch: { acks }, ip, ua }); if (!r.ok) return err(r); }
  const r = await completeSession({ token, accessId, caller, ip, ua });
  if (!r.ok) return err(r);
  const { revalidatePath } = await import("next/cache");
  revalidatePath(`/project/${accessId}`);
  return { ok: true, stage: r.stage, proposal: sanitizeProposal(r.row, caller.role), signedDocId: r.signedDocId };
}

// ---- The change order ---------------------------------------------------------------------------
// Same three steps, same signer component, against lib/esign/addendum-session.js: the document is the
// proposal with the add-on appended, and the customer signs its last page. No acknowledgments — the terms
// were agreed on the contract this page is being added to (see missingForAddendum), so the signer's
// consent sheet is skipped by handing it an empty list rather than by a flag it has to understand.
const addDocView = (d) => ({ id: d.id, sha256: d.sha256, version: d.version, fileName: d.meta?.fileName || null,
  pageCount: d.meta?.pageCount || 0, fields: d.meta?.fields || [], option: d.meta?.addendumId || null,
  basePageCount: d.meta?.basePageCount || 0 });
const addValuesView = (v, doc) => ({ name: v?.name || null, signature: v?.signature ? { method: v.signature.method, data: v.signature.data } : null,
  acks: {}, placed: Array.isArray(v?.placed) ? v.placed : [], missing: missingForAddendum(v, doc) });

export async function startAddendumSignAction(accessId, addendumId, resumeToken = null) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  let r;
  try { r = await openAddendumSession({ accessId, addendumId: String(addendumId || ""), caller, resumeToken, ip, ua }); }
  catch { return { error: "Couldn't prepare the change order.", code: "ERROR" }; }
  if (!r.ok) return err(r);
  return { ok: true, token: r.token, session: publicAddendumSession(r.session), doc: addDocView(r.doc),
    values: addValuesView(r.values, r.doc), acks: [], resumed: !!r.resumed,
    title: r.add?.title || "Change order" };
}

export async function saveAddendumSignValuesAction(accessId, token, patch) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  const r = saveAddendumValues({ token, accessId, caller, patch: patch || {}, ip, ua });
  if (!r.ok) return err(r);
  return { ok: true, values: addValuesView(r.values, r.doc), expiresAt: r.expiresAt };
}

export async function completeAddendumSignAction(accessId, token) {
  const { caller, ip, ua } = await ctx();
  if (!caller) return { error: "Session expired — unlock the project again to sign.", code: "DENIED" };
  const r = await completeAddendumSession({ token, accessId, caller, ip, ua });
  if (!r.ok) return err(r);
  const { revalidatePath } = await import("next/cache");
  revalidatePath(`/project/${accessId}`);
  return { ok: true, addendum: r.addendum, signedDocId: r.signedDocId };
}
