// The read-only audit that tells the office which ALREADY-STORED proposals carry the faults closed in
// lib/proposal.js — duplicate recorders, package headers priced on top of their own parts, $0 placeholder
// rows. It reports and nothing else: a sent or signed proposal keeps exactly what the customer received
// (the snapshot rule), so which jobs to correct is a per-job decision taken by a human in the builder.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { auditService, auditProposal, auditProposals, AUDIT_KINDS } from "../lib/proposal-audit.js";

const kinds = (rows) => rows.map((r) => r.kind).sort();
const find = (rows, kind) => rows.find((r) => r.kind === kind);

test("two recorders: flagged, and the AMOUNT is the extra box, not both", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "n1", name: "NVR (8-Channel)", qty: 1, price: 150 },
    { id: "n2", name: "NVR (32-Channel)", qty: 1, price: 500 },
    { id: "n3", name: "NVR (32-Channel)", qty: 1, price: 500 },
  ] };
  const f = find(auditService(svc), "duplicate_recorder");
  assert.ok(f, "flagged");
  assert.equal(f.amount, 650, "one $500 recorder is real; $500 + $150 is the overcharge");
  assert.match(f.detail, /3 recorders/);
  assert.match(f.detail, /NVR \(8-Channel\) \$150/);
});

test("a recorder line with qty 2 is $300 of NVR for one box", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "n", name: "NVR (16-Channel)", qty: 2, price: 300 },
  ] };
  const f = find(auditService(svc), "recorder_qty");
  assert.equal(f.amount, 300, "the second unit");
  assert.match(f.detail, /NVR \(16-Channel\) × 2/);
  // One recorder LINE, so it is not also reported as a duplicate.
  assert.equal(find(auditService(svc), "duplicate_recorder"), undefined);
});

test("the NVR Setup labour line is not a recorder, so a service with one is clean", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "n", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "s", name: "NVR Setup", qty: 1, price: 85, nvrSetup: true },
  ] };
  assert.deepEqual(auditService(svc), []);
});

test("a package header priced on top of its components is money with no row explaining it", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "c", name: "Front Door Camera", qty: 1, price: 300,
      sub: [{ name: "Camera", qty: 1, price: 70 }, { name: "Cat6 Drop", qty: 1, price: 150 }] },
  ] };
  const f = find(auditService(svc), "block_header_price");
  assert.equal(f.amount, 300);
  assert.match(f.detail, /header \$300 on top of 2 components/);
});

test("a package with qty 2 counts twice and bills once", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "c", name: "Lobby Camera", qty: 2, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
  ] };
  const f = find(auditService(svc), "block_qty");
  assert.ok(f);
  assert.equal(f.amount, 0, "not an overcharge — an undercharge or a miscount, so it carries no figure");
  assert.match(f.detail, /qty 2 bills \$70/);
});

test("a $0 row with nothing under it is a placeholder; a deliberate comp and a bay are not", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "a", name: "ISP", qty: 1, price: 0 },                                              // placeholder
    { id: "b", name: "Customer Provided", qty: 1, price: 0, displaySlot: 1 },                // a real bay
    { id: "c", name: "Line Drop", qty: 1, price: 0, waived: true },                          // comped on purpose
    { id: "d", name: "ISP Router", qty: 1, price: 0, waived: true,
      sub: [{ name: "Line Drop", qty: 1, price: 150 }] },                                    // the core block
    { id: "e", name: "PoE Switch", qty: 1, price: 140 },                                     // priced
  ] };
  const rows = auditService(svc).filter((r) => r.kind === "placeholder_row");
  assert.equal(rows.length, 1);
  assert.match(rows[0].detail, /"ISP" \$0/);
});

test("a row with no name is reported even though it costs nothing", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [{ id: "x", name: "   ", qty: 1, price: 0 }] };
  assert.deepEqual(kinds(auditService(svc)), ["placeholder_row", "unnamed_row"]);
});

test("a clean service produces no findings at all", () => {
  const svc = { key: "camera", label: "Security Cameras", items: [
    { id: "c", name: "Front Door Camera", qty: 1, price: 0, sub: [{ name: "Camera", qty: 1, price: 70 }] },
    { id: "n", name: "NVR (8-Channel)", qty: 1, price: 150 },
    { id: "d", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
    { id: "p", name: "Customer Provided", qty: 1, price: 0, displaySlot: 1 },
  ] };
  assert.deepEqual(auditService(svc), []);
});

// ---- a whole stored row -----------------------------------------------------------------------------

const row = (id, over = {}) => ({
  id, projectAccessId: "ASC0121", customer: "Jordan Sample", version: 1, ...over,
  payload: JSON.stringify({ options: [{ id: "A", services: [{ key: "camera", label: "Security Cameras", items: [
    { id: "n1", name: "NVR (8-Channel)", qty: 1, price: 150 },
    { id: "n2", name: "NVR (32-Channel)", qty: 1, price: 500 },
  ] }] }] }),
});

test("a finding names the job, the version and whether it is signed", () => {
  const f = auditProposal(row(117, { sentAt: "2026-12-01" }))[0];
  assert.equal(f.proposalId, 117);
  assert.equal(f.project, "ASC0121");
  assert.equal(f.customer, "Jordan Sample");
  assert.equal(f.state, "sent");
  assert.equal(f.service, "Security Cameras");
  assert.equal(f.subtotal, 650, "the service subtotal, so the finding can be judged against it");
  // signed wins over sent — that is the row a script must never be pointed at.
  assert.equal(auditProposal(row(118, { sentAt: "x", signedAt: "y" }))[0].state, "signed");
  assert.equal(auditProposal(row(119))[0].state, "draft");
});

test("an unreadable or empty payload is skipped, never thrown on", () => {
  assert.deepEqual(auditProposal({ id: 1, payload: "{not json" }), []);
  assert.deepEqual(auditProposal({ id: 2, payload: null }), []);
  assert.deepEqual(auditProposal({ id: 3, payload: "{}" }), []);
  assert.deepEqual(auditProposal(undefined), []);
  // An object payload works as well as a JSON string (either is a valid reader shape).
  assert.equal(auditProposal({ id: 4, payload: { options: [{ id: "A", services: [{ key: "camera", label: "C",
    items: [{ name: "NVR (8-Channel)", qty: 1, price: 150 }, { name: "NVR (16-Channel)", qty: 1, price: 300 }] }] }] } }).length, 1);
});

test("the report leads with money, counts the affected jobs, and totals the over-quote", () => {
  const rep = auditProposals([
    row(117, { sentAt: "x" }),
    row(118, { sentAt: "x" }),
    { id: 200, projectAccessId: "ASC0001", customer: "Admin", version: 7, signedAt: "x",
      payload: JSON.stringify({ options: [{ id: "A", services: [{ key: "toast", label: "Toast POS",
        items: [{ id: "a", name: "ISP", qty: 1, price: 0 }] }] }] }) },
  ]);
  assert.equal(rep.scanned, 3);
  assert.equal(rep.affected, 3);
  assert.equal(rep.overcharge, 300, "two jobs × the extra $150 recorder; the $0 placeholder adds nothing");
  assert.equal(rep.groups[0].kind, "duplicate_recorder", "money findings sort first");
  assert.equal(rep.groups[0].count, 2);
  assert.equal(rep.groups[0].money, true);
  assert.equal(rep.groups[1].kind, "placeholder_row");
  assert.equal(rep.groups[1].money, false);
  assert.equal(auditProposals([]).groups.length, 0);
});

test("every kind the audit can emit has a label and a money flag", () => {
  const emitted = new Set();
  const svc = { key: "camera", label: "C", items: [
    { id: "n1", name: "NVR (8-Channel)", qty: 2, price: 150 },
    { id: "n2", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "b", name: "", qty: 1, price: 0 },
    { id: "p", name: "Cam", qty: 2, price: 50, sub: [{ name: "Camera", qty: 1, price: 70 }] },
  ] };
  auditService(svc).forEach((f) => emitted.add(f.kind));
  assert.deepEqual([...emitted].sort(), ["block_header_price", "block_qty", "duplicate_recorder", "placeholder_row", "recorder_qty", "unnamed_row"]);
  for (const k of emitted) {
    assert.ok(AUDIT_KINDS[k], `${k} is declared`);
    assert.equal(typeof AUDIT_KINDS[k].label, "string");
    assert.equal(typeof AUDIT_KINDS[k].money, "boolean");
  }
});

test("the audit never writes: the reader is a SELECT and the action returns a report", () => {
  const dbSrc = readFileSync(new URL("../lib/db.js", import.meta.url), "utf8");
  const reader = dbSrc.slice(dbSrc.indexOf("export function listProposalsForAudit"));
  const body = reader.slice(0, reader.indexOf("\n}"));
  assert.match(body, /SELECT/);
  assert.ok(!/\b(UPDATE|INSERT|DELETE|DROP|ALTER)\b/i.test(body), "read-only");

  const actions = readFileSync(new URL("../app/dev/actions.js", import.meta.url), "utf8");
  const act = actions.slice(actions.indexOf("export async function runProposalAuditAction"));
  const actBody = act.slice(0, act.indexOf("\n}\n"));
  assert.match(actBody, /requireAdmin/, "admin only");
  assert.ok(!/revalidatePath|set[A-Z]|archiveAndDelete/.test(actBody), "nothing is mutated or invalidated");

  // The audit module reads the payload and builds its own array. It assigns to nothing it was handed:
  // no `x.items =`, no splice, no delete, no Object.assign onto an argument.
  const audit = readFileSync(new URL("../lib/proposal-audit.js", import.meta.url), "utf8");
  for (const bad of [/\.items\s*=[^=]/, /\.price\s*=[^=]/, /\.qty\s*=[^=]/, /\.splice\(/, /\bdelete\s+\w+\./, /Object\.assign\(/]) {
    assert.ok(!bad.test(audit), `the audit module mutates no payload (${bad})`);
  }
  // The only array it pushes to is its own accumulator.
  const pushes = audit.match(/[\w.]+\.push\(/g) || [];
  assert.deepEqual([...new Set(pushes)].sort(), ["k.findings.push(", "out.push("]);
});
