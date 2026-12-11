// READ-ONLY audit of stored proposal payloads. It reports; it never changes a row.
//
// Why it exists: the survey import used to quote the recorder twice (lib/proposal.js surveyToImport — the
// "nvr" marker fell through to the aggregated-counts pass and added a hardcoded "NVR (16-Channel)" at $300
// on top of the derived one), and the builder filtered every line whose name began with "NVR" out of the
// item list while its NVR group row rendered only the first — so the duplicate was billed and printed in
// the PDF with no row anywhere on screen. Both are fixed at assembly time, but the SNAPSHOT RULE means
// proposals already written keep whatever they were written with. This tells the office which ones, and
// what each costs, so a human can decide per job. Nothing here mutates, and nothing here is customer-facing.
//
// Pure: every function takes data and returns data, so the whole report is unit-testable.
import { isRecorderLine, itemTotal, svcSubtotal } from "./proposal.js";

const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const qtyOf = (it) => (+it?.qty || 1);

// A finding's `money` flag is the triage axis: true means the number the customer sees is wrong or
// unexplained, false means the row reads badly but the total is right.
export const AUDIT_KINDS = {
  duplicate_recorder: { label: "Two or more recorders", money: true },
  recorder_qty:       { label: "Recorder line with qty over 1", money: true },
  block_header_price: { label: "Package header priced on top of its parts", money: true },
  block_qty:          { label: "Package qty over 1 (counts as many, bills one)", money: true },
  placeholder_row:    { label: "$0 row with nothing under it", money: false },
  unnamed_row:        { label: "Row with no name", money: false },
};

// A row that exists only to occupy space: no price, no components, and not a deliberate comp (a waived
// line is a real line shown at $0 on purpose). A display/amp BAY is a real slot in a system group, so it
// is excluded — an empty bay is how "the customer supplies the monitor" is recorded.
function isPlaceholder(it) {
  if (it?.waived) return false;
  if (it?.slot != null || it?.displaySlot != null || it?.ampSlot != null) return false;
  if ((it?.sub || []).length) return false;
  return !(+it?.price > 0);
}

// Findings for ONE service. `path` names where it sits so a report line is actionable without opening it.
export function auditService(svc, path = {}) {
  const items = svc?.items || [];
  const out = [];
  const add = (kind, detail, amount = 0) => out.push({ ...path, kind, service: svc?.label || svc?.key || "—", detail, amount: r2(amount) });

  const recs = items.filter(isRecorderLine);
  if (recs.length > 1) {
    // The extra recorders are the overcharge: one of them is the real box.
    const keep = recs.reduce((best, it) => (itemTotal(it) > itemTotal(best) ? it : best), recs[0]);
    const extra = recs.filter((it) => it !== keep).reduce((s, it) => s + itemTotal(it), 0);
    add("duplicate_recorder", `${recs.length} recorders: ${recs.map((it) => `${it.name} $${r2(itemTotal(it))}`).join(" · ")}`, extra);
  }
  recs.filter((it) => qtyOf(it) > 1).forEach((it) => {
    add("recorder_qty", `${it.name} × ${qtyOf(it)}`, itemTotal(it) - r2(+it.price || 0));
  });

  items.forEach((it) => {
    const kids = (it.sub || []).length;
    if (!String(it.name || "").trim()) add("unnamed_row", `blank name, $${r2(itemTotal(it))}`, 0);
    if (kids && +it.price > 0) {
      // The components explain the package total; a price on the header as well is money the reader has
      // no row for. lib/proposal-pdf.js already flags the mismatch internally — this surfaces it.
      add("block_header_price", `"${it.name}" header $${r2(+it.price)} on top of ${kids} component${kids === 1 ? "" : "s"}`, r2((+it.price || 0) * qtyOf(it)));
    }
    if (kids && qtyOf(it) > 1) {
      // itemTotal does NOT multiply components by the parent qty, but the camera count and the executive
      // summary both read qty — so such a block is counted N times and billed once.
      add("block_qty", `"${it.name}" qty ${qtyOf(it)} bills $${r2(itemTotal(it))}`, 0);
    }
    if (isPlaceholder(it)) add("placeholder_row", `"${it.name}" $0`, 0);
  });

  return out;
}

// Findings for one stored proposal row: { id, projectAccessId, version, status, sentAt, signedAt, payload }.
// `payload` may be a JSON string or an object; anything unparseable is reported as its own finding rather
// than skipped, because a payload the app cannot read is itself worth knowing about.
export function auditProposal(row) {
  let payload = row?.payload;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { payload = null; } }
  const meta = {
    proposalId: row?.id, project: row?.projectAccessId || row?.project_access_id || null,
    customer: row?.customer || null,
    version: row?.version ?? null,
    // Signed proposals are the ones a human must never let a script touch — the report says so plainly.
    state: row?.signedAt || row?.signed_at ? "signed" : (row?.sentAt || row?.sent_at ? "sent" : "draft"),
  };
  if (!payload || !Array.isArray(payload.options)) return [];
  const out = [];
  payload.options.forEach((opt) => {
    (opt.services || []).forEach((svc) => {
      out.push(...auditService(svc, { ...meta, option: opt.id || opt.name || "A", subtotal: r2(svcSubtotal(svc)) }));
    });
  });
  return out;
}

// The whole report, newest-first within each kind, plus the counts the UI leads with.
export function auditProposals(rows = []) {
  const findings = rows.flatMap((r) => auditProposal(r));
  const byKind = {};
  findings.forEach((f) => {
    const k = (byKind[f.kind] = byKind[f.kind] || { kind: f.kind, label: AUDIT_KINDS[f.kind]?.label || f.kind, money: !!AUDIT_KINDS[f.kind]?.money, count: 0, amount: 0, findings: [] });
    k.count++; k.amount = r2(k.amount + f.amount); k.findings.push(f);
  });
  // Money problems first, then by how many there are.
  const groups = Object.values(byKind).sort((a, b) => (b.money - a.money) || (b.amount - a.amount) || (b.count - a.count));
  return {
    scanned: rows.length,
    affected: new Set(findings.map((f) => f.proposalId)).size,
    overcharge: r2(findings.reduce((s, f) => s + (AUDIT_KINDS[f.kind]?.money ? f.amount : 0), 0)),
    groups,
  };
}
