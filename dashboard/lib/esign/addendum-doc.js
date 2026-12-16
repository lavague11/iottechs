// The CHANGE-ORDER document: the proposal with the add-on appended as a further page, which the customer
// signs at the end. Not a second contract and not a re-signature — the same document, continued.
//
// Why continued rather than separate: an add-on changes what was agreed, so the agreement it changes has
// to be in front of the customer when they sign. A standalone change-order PDF asks someone to sign a page
// of line items with no contract attached to it, and leaves the project with two documents that each tell
// half the story. One growing PDF tells the whole of it, in order, with each signature on the page that
// earned it.
//
// The pieces are the proposal's own. The appended page is rendered by lib/addendum-source.js through the
// SAME renderer the proposal uses (so the two can never drift in layout, header, typography or totals),
// and the signature rectangles come back from it as page fractions, exactly as lib/esign/proposal-source.js
// gets them. The only new work here is joining the two files and moving the field page numbers.
import { PDFDocument } from "pdf-lib";
import { sqliteHandle, getPublishedProposal, getLatestSignedVersion, getJobByAccessId, getToolData, saveToolData } from "../db.js";
import { sanitizeProposal, addendumFingerprint } from "../proposal.js";
import { downloadProposalPdf } from "../proposal-pdf.js";
import { buildAddendumProposalPdf } from "../addendum-source.js";
import { projectFileBase, documentFilename, DOC } from "../doc-filename.js";
import { getDocument, getDocumentInfo, storeDocument, voidDocument } from "./store.js";

// ---- the add-on record -------------------------------------------------------------------------

export function addendumList(accessId) {
  try { const d = JSON.parse(getToolData(accessId, "addendum")?.data || "{}"); return Array.isArray(d.addendums) ? d.addendums : []; }
  catch { return []; }
}
export const findAddendum = (accessId, addendumId) => addendumList(accessId).find((a) => a && a.id === addendumId) || null;

// Write fields onto ONE add-on in the tool record, leaving every other add-on untouched. The add-on list
// is a JSON blob, so a careless write loses its siblings; this one reads, maps and writes the whole list
// back. Returns the updated add-on, or null when it has gone.
export function patchAddendum(accessId, addendumId, fields, by = "system") {
  let d; try { d = JSON.parse(getToolData(accessId, "addendum")?.data || "{}"); } catch { d = {}; }
  const list = Array.isArray(d.addendums) ? d.addendums : [];
  const at = list.findIndex((a) => a && a.id === addendumId);
  if (at < 0) return null;
  list[at] = { ...list[at], ...fields };
  saveToolData(accessId, "addendum", JSON.stringify({ ...d, addendums: list }), by);
  return list[at];
}

// Why this add-on can't be signed right now, or null when it can. The customer never reaches an add-on the
// office has not priced, and never signs one twice: a signed add-on is finished, and a CHANGE to it is a
// new add-on, not a second signature on this one.
export function addendumSignBlocker(add) {
  if (!add) return "That add-on no longer exists.";
  if (add.needsPricing) return "This add-on hasn't been priced yet.";
  if (add.status === "voided") return "This add-on was voided.";
  if (add.status === "approved" && !add.resignRequired) return "This add-on is already signed.";
  if (!(add.items || []).length) return "This add-on has nothing on it.";
  return null;
}

// Why the CONTRACT UNDERNEATH can't carry a change order right now, or null when it can. A separate
// question from the add-on's own state: the change order is appended to the agreement in force and signed
// on its last page, so the pages in front of that signature have to be an agreement that was accepted.
//
// What this catches: a project with signed history whose PUBLISHED version is a later, unsigned revision.
// The base is built from the published row, so the customer would be shown a proposal with empty signature
// boxes and asked to sign an addition to it. Nothing is misrepresented — the contract pointer is correctly
// left alone — but it is incoherent paperwork, and the remedy is the office's: have the revision they sent
// signed, and the change order appends to that.
//
// And the case after it: a signature that was VOIDED. The void nulls every signed_* field, so the row
// reads exactly like one that was never signed — which would let a change order be signed onto a contract
// somebody has just repudiated. They are not the same thing, so the void now records itself
// (proposals.signature_voided_at) and this reads that rather than inferring it from an absence.
//
// A project that was NEVER signed is deliberately left as it is. An add-on can be signed against an
// unsigned quote today, the pointer guard holds, and whether that ought to exist at all is the owner's
// call rather than a decision to slip in here.
export function addendumBaseBlocker(accessId, row = getPublishedProposal(accessId)) {
  if (!row) return "There's no proposal on this project to add to.";
  if (row.signed_name) return null;
  if (row.signature_voided_at) return `The signature on version ${row.version} was voided — a change order is added to a signed agreement, so it has to be signed again first.`;
  const signed = getLatestSignedVersion(accessId);
  if (!signed) return null;
  return `Version ${row.version} of this proposal isn't signed yet — a change order is added to the signed agreement, so that has to come first.`;
}

// ---- the base document -------------------------------------------------------------------------

// The contract as it stands, in bytes. Preferred source is the PDF the customer actually signed, so the
// pages above the new one are the exact ones they agreed to. Half of this project's signed proposals
// predate the PDF signing path and have no stored document; those are re-rendered from the record through
// the same renderer, carrying their signature, so every project still gets ONE continuous document.
export function baseProposalBytes(accessId, row = getPublishedProposal(accessId)) {
  if (!row) return null;
  // A signed PDF already carries the addendum pages signed before it — that is the point of advancing
  // signed_doc_id — so this walks forward naturally without re-appending anything.
  if (row.signed_doc_id) {
    const d = getDocument(row.signed_doc_id);
    if (d && !d.voided) return { bytes: d.bytes, docId: d.id, source: "signed" };
  }
  const project = getJobByAccessId(accessId);
  const san = sanitizeProposal(row, "customer");
  let accepted = [];
  try { accepted = JSON.parse(row.accepted_options || "[]"); } catch { accepted = []; }
  // The option they took, when one was chosen; otherwise everything that was offered. Never a narrowing
  // this function invents — the base document has to show what the record says was agreed.
  const options = accepted.length
    ? (san.payload.options || []).filter((o) => accepted.includes(o.id))
    : (san.payload.options || []);
  const p = { ...san, payload: { ...san.payload, options: options.length ? options : san.payload.options } };
  const doc = downloadProposalPdf(p, {
    customerName: String(project?.contact_name || project?.customer || "").trim(),
    customerAddress: project?.address || "", customerPhone: project?.contact_phone || "", customerEmail: project?.contact_email || "",
    fileBase: projectFileBase(project || { access_id: accessId }), projectId: accessId, __return: true,
  }, {});
  return { bytes: Buffer.from(doc.output("arraybuffer")), docId: null, source: "rendered" };
}

// ---- joining them ------------------------------------------------------------------------------

// base + the add-on's page(s), and the add-on's signature fields moved onto the pages they now sit on.
// A field's `page` is 1-based within its own document, so appending shifts every one of them by exactly
// the number of pages already in front — get this wrong and the signature lands on the contract.
export async function buildAddendumCombined(accessId, addendumId) {
  const row = getPublishedProposal(accessId);
  if (!row) return { error: "There's no proposal on this project to add to." };
  const add = findAddendum(accessId, addendumId);
  const why = addendumSignBlocker(add) || addendumBaseBlocker(accessId, row);
  if (why) return { error: why };

  const base = baseProposalBytes(accessId, row);
  if (!base) return { error: "There's no proposal on this project to add to." };
  const project = getJobByAccessId(accessId);
  const page = buildAddendumProposalPdf(add, {
    customerName: String(project?.contact_name || project?.customer || "").trim(),
    projectId: accessId, project, signing: true,
  });

  const out = await PDFDocument.create();
  const basePdf = await PDFDocument.load(base.bytes);
  const addPdf = await PDFDocument.load(page.bytes);
  for (const p of await out.copyPages(basePdf, basePdf.getPageIndices())) out.addPage(p);
  const basePageCount = out.getPageCount();
  for (const p of await out.copyPages(addPdf, addPdf.getPageIndices())) out.addPage(p);

  const fields = (page.fields || []).map((f) => ({ ...f, page: f.page + basePageCount }));
  if (!fields.some((f) => f.type === "signature")) return { error: "The change order has no signature line." };

  const fileBase = projectFileBase(project || { access_id: accessId });
  return {
    bytes: Buffer.from(await out.save()),
    fields,
    pageCount: out.getPageCount(),
    basePageCount,
    baseDocId: base.docId,
    baseSource: base.source,
    fileName: documentFilename(fileBase, { type: DOC.ADDENDUM, revision: row.version }),
    fingerprint: addendumFingerprint(add),
    row, add,
  };
}

// Every unsigned document still being served for this add-on, newest first.
export function liveUnsignedDocs(proposalId, addendumId) {
  const rows = sqliteHandle()
    .prepare("SELECT id FROM sign_documents WHERE proposal_id=? AND kind='unsigned' AND voided=0 ORDER BY rowid DESC")
    .all(Number(proposalId));
  return rows.map((r) => getDocumentInfo(r.id)).filter((d) => d && d.meta?.addendumId === addendumId);
}

// ---- the stored unsigned document ---------------------------------------------------------------

// Store it once and reuse it, the way the proposal does: the renderer stamps today's date, so it is not
// deterministic, and a signature has to target bytes that existed before the signing began. Rebuilt when
// the add-on's content changes (its fingerprint) or when the contract underneath it moved on.
export async function ensureAddendumUnsigned(accessId, addendumId, { by = null } = {}) {
  const add = findAddendum(accessId, addendumId);
  const why = addendumSignBlocker(add);
  if (why) return { error: why };
  const row = getPublishedProposal(accessId);
  if (!row) return { error: "There's no proposal on this project to add to." };
  // Before the reuse path, not after it: a document built on an unsigned base when the rule was looser
  // must not be handed back for signing now.
  const baseWhy = addendumBaseBlocker(accessId, row);
  if (baseWhy) return { error: baseWhy };
  const fp = addendumFingerprint(add);
  const want = { addendumId, fingerprint: fp, baseDocId: row.signed_doc_id || null };

  // Found by QUERY rather than by the pointer on the add-on: the add-on list is one JSON blob that any
  // surface may rewrite whole, so a pointer can go missing while its document is still live and being
  // served. The table is the record; the pointer is only a shortcut.
  const live = liveUnsignedDocs(row.id, addendumId);
  const prior = live.find((d) => d.meta?.fingerprint === want.fingerprint && (d.meta?.baseDocId || null) === want.baseDocId) || null;
  if (prior) {
    if (prior.id !== add.unsignedDocId) patchAddendum(accessId, addendumId, { unsignedDocId: prior.id }, by || "system");
    return { doc: prior, row, add: findAddendum(accessId, addendumId), fingerprint: fp, reused: true };
  }
  for (const d of live) voidDocument(d.id);   // stale: kept for history, no longer served

  const built = await buildAddendumCombined(accessId, addendumId);
  if (built.error) return { error: built.error };
  const stored = storeDocument({
    proposalId: row.id, accessId, version: row.version, kind: "unsigned", bytes: built.bytes, createdBy: by,
    meta: { addendumId, fingerprint: fp, fields: built.fields, pageCount: built.pageCount,
      basePageCount: built.basePageCount, baseDocId: built.baseDocId, baseSource: built.baseSource,
      fileName: built.fileName, title: add.title || "Change order" },
  });
  // The pointer lives on the add-on, which is where every other fact about it lives — so a reopen finds
  // the document the customer was already looking at rather than minting a second one.
  patchAddendum(accessId, addendumId, { unsignedDocId: stored.id }, by || "system");
  return { doc: getDocumentInfo(stored.id), row, add: findAddendum(accessId, addendumId), fingerprint: fp, reused: false, built };
}
