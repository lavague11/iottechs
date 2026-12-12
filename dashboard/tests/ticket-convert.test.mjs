// docs/ticketing.md §2 — phase 7. A customer request opens a TICKET; a service call is what the
// office CREATES from one when triage says there is a field fault. The ticket is the conversation,
// the call is the work, and the ticket follows the call.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "tkt-conv-"));
process.env.EMAIL_DISABLED = "1";

import {
  SVC_CATEGORIES, DEFAULT_SVC_CATEGORY, svcCategoryKey, svcCategoryLabel, svcPriority,
  convertBlocker, canConvert, svcIntakeFromTicket, ticketCloseForSvcStage,
} from "../lib/ticket-convert.js";
import { SVC_CLOSED, SVC_STATUSES } from "../lib/svc-status.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const dbSrc = read("../lib/db.js");
const acts = read("../app/tickets/actions.js");

test("the fault axis is the CALL's, and is never guessed from the ticket", () => {
  assert.deepEqual(SVC_CATEGORIES.map((c) => c.key), ["camera", "dropout", "nvr", "other"]);
  assert.equal(DEFAULT_SVC_CATEGORY, "other", "the office picks it; we start from the honest answer");
  // A ticket category says what KIND OF REQUEST came in; a call's says WHICH FAULT. Neither the
  // other axis nor the customer's prose may decide it — same mistake as inferring a service from
  // item names.
  for (const ticketCat of ["service", "billing", "account", "scheduling", "equipment", "question", "other"]) {
    assert.equal(svcCategoryKey(ticketCat), ticketCat === "other" ? "other" : "other",
      "a ticket category is not a fault category");
  }
  assert.equal(svcCategoryKey("camera"), "camera");
  assert.equal(svcCategoryLabel("nvr"), "Recorder / NVR");
  assert.equal(svcCategoryLabel(undefined), "Something else");
  // Priority IS the same three words on both sides, so that one carries over.
  assert.equal(svcPriority("urgent"), "urgent");
  assert.equal(svcPriority("low"), "low");
  assert.equal(svcPriority("nonsense"), "medium");
});

test("what cannot be converted, and the reason says what to do", () => {
  assert.equal(convertBlocker({ status: "new" }), null);
  assert.equal(canConvert({ status: "open" }), true);
  assert.equal(canConvert({ status: "pending" }), true, "a request waiting on the customer can still be a job");
  assert.match(convertBlocker({ status: "open", service_call_id: 4 }), /Already a service call/);
  assert.match(convertBlocker({ status: "solved" }), /Reopen this first/, "a solved request isn't work");
  assert.match(convertBlocker({ status: "closed" }), /Reopen this first/);
  assert.match(convertBlocker(null), /not found/i);
});

test("the call inherits what we KNOW — the requester's own words first", () => {
  const ticket = {
    subject: "Front door camera is black", priority: "urgent", access_id: "ASC0050",
    requester_name: "Jane Smith", requester_email: "jane@example.com", requester_phone: "(201) 555-0100",
  };
  const project = { contact_name: "Buck Owner", contact_email: "owner@buck.com", contact_phone: "(201) 555-9999", address: "12 Main St", customer: "Buck N Up", business_name: "Buck N Up Store" };
  const i = svcIntakeFromTicket(ticket, project);
  assert.equal(i.issue, "Front door camera is black", "the subject is already derived from their first message");
  // The person who wrote in is the person to call back, even on a project with a different contact:
  // a project contact may be a different human in the same building.
  assert.equal(i.contact_name, "Jane Smith");
  assert.equal(i.contact_email, "jane@example.com");
  assert.equal(i.contact_phone, "(201) 555-0100");
  assert.equal(i.address, "12 Main St", "the address comes from the system, which is where the fault is");
  assert.equal(i.customer, "Buck N Up Store");
  assert.equal(i.project_access_id, "ASC0050");
  assert.equal(i.priority, "urgent");
  // With no project, what the requester typed is all there is — and that is enough.
  const bare = svcIntakeFromTicket({ subject: "No recordings", requester_name: "Ada", requester_phone: "(201) 555-0188" });
  assert.equal(bare.contact_name, "Ada");
  assert.equal(bare.address, null);
  assert.equal(bare.project_access_id, null);
  assert.equal(bare.priority, "medium");
  assert.equal(svcIntakeFromTicket(null), null);
});

test("the ticket follows the WORK, and only to a finished state", () => {
  assert.deepEqual(ticketCloseForSvcStage("completed"), { status: "solved", close_reason: "answered" });
  assert.deepEqual(ticketCloseForSvcStage("warranty"), { status: "solved", close_reason: "answered" });
  assert.deepEqual(ticketCloseForSvcStage("canceled"), { status: "closed", close_reason: "withdrawn" },
    "work called off did not answer the request");
  // Every other stage leaves the conversation open — including the ones that feel final.
  for (const s of SVC_STATUSES.map((x) => x.key).filter((k) => !SVC_CLOSED.has(k))) {
    assert.equal(ticketCloseForSvcStage(s), null, `${s} is not finished work`);
  }
  // And the three that close a ticket are exactly the call's own closed set — one definition.
  const closers = SVC_STATUSES.map((x) => x.key).filter((k) => ticketCloseForSvcStage(k));
  assert.deepEqual(new Set(closers), SVC_CLOSED);
});

test("a converted call ADOPTS the ticket instead of minting a companion", () => {
  const at = dbSrc.indexOf("export function createServiceCall(");
  const body = dbSrc.slice(at, dbSrc.indexOf("\n}", at));
  assert.match(body, /const ticketId = ticket_id \? Number\(ticket_id\) : createTicket\(\{/,
    "a second ticket would split one conversation in two");
  // Office roles only: a tech does the work but does not decide there is a job.
  const a = acts.indexOf("export async function convertToServiceCallAction(");
  assert.match(acts.slice(a, acts.indexOf("\n}", a)), /\["admin", "manager", "sales"\]\.includes\(actor\.role\)/);
});

test("end to end, in the actual database: request → work → closure", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Front door camera is black", status: "new", audience: "admin,manager,customer", body: "it went black on Sunday" });
  db.sqliteHandle().prepare("UPDATE tickets SET category = 'service', requester_name = ?, requester_email = ?, requester_phone = ?, priority = 'urgent' WHERE id = ?")
    .run("Jane Smith", "jane@example.com", "(201) 555-0100", id);

  const r = db.convertTicketToServiceCall(id, { category: "camera", actor_role: "admin", actor_name: "Ahmed" });
  assert.ok(r.ok, r.error);
  const call = r.call;
  assert.match(call.svc_id, /^SVC[0-9A-Z]{4}$/);
  assert.equal(call.category, "camera");
  assert.equal(call.priority, "urgent", "priority carried over");
  assert.equal(call.issue, "Front door camera is black");
  assert.equal(call.contact_email, "jane@example.com");

  // Both halves of the link, and no second ticket.
  const t = db.getTicketById(id);
  assert.equal(t.service_call_id, call.id);
  assert.equal(Number(call.ticket_id), Number(id), "the call adopted THIS conversation");
  assert.equal(t.svc_id, call.svc_id, "and the ticket page can see the call");
  assert.equal(t.status, "open", "somebody has acted on it, so it is no longer new");
  assert.ok(db.getTicketEvents(id).some((e) => e.kind === "link" && e.detail.includes(call.svc_id)), "it is in the history");
  assert.equal(db.originatingTicket(call).ticket_no, t.ticket_no);

  // Converting twice is refused, not duplicated.
  assert.match(db.convertTicketToServiceCall(id, { category: "nvr" }).error, /Already a service call/);

  // Work in progress leaves the conversation open.
  db.setServiceCallStage(call.svc_id, "scheduled", { actor_role: "admin", actor_name: "Ahmed" });
  assert.equal(db.getTicketById(id).status, "open", "an open call means an open conversation");

  // Finished work answers the request.
  db.setServiceCallStage(call.svc_id, "completed", { actor_role: "admin", actor_name: "Ahmed" });
  const done = db.getTicketById(id);
  assert.equal(done.status, "solved");
  assert.equal(done.close_reason, "answered");
  assert.ok(done.solved_at);
  assert.ok(db.getTicketEvents(id).some((e) => /request solved/.test(e.detail || "")));
});

test("a companion ticket is never touched by a call closing", async () => {
  const db = await import("../lib/db.js");
  // A call opened at the door mints its own companion ticket — which is this call's shadow, not a
  // customer's request. service_call_id is what tells them apart, and it is null here.
  const call = db.createServiceCall({
    contact_name: "Walk In", contact_phone: "(201) 555-0123", issue: "No recordings",
    category: "nvr", priority: "medium", actor_role: "manager", actor_name: "Manager",
  });
  assert.ok(call.ticket_id);
  const companion = db.getTicketById(call.ticket_id);
  assert.equal(companion.service_call_id, null, "a companion is not a converted request");
  assert.equal(db.originatingTicket(call), null, "so the call shows no 'Request' card");

  db.setServiceCallStage(call.svc_id, "canceled", { actor_role: "manager", actor_name: "Manager" });
  const after = db.getTicketById(call.ticket_id);
  assert.equal(after.status, companion.status, "the companion's own state is left alone");
  assert.equal(after.close_reason, null);
});

test("a cancelled call closes the request as withdrawn, and a human's closure is never relabelled", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Cutting out", status: "new", audience: "admin", body: "it freezes" });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_name = 'Ada', requester_phone = '(201) 555-0199' WHERE id = ?").run(id);
  const { call } = db.convertTicketToServiceCall(id, { category: "dropout", actor_role: "admin", actor_name: "Ahmed" });

  db.setServiceCallStage(call.svc_id, "canceled", { actor_role: "admin", actor_name: "Ahmed" });
  let t = db.getTicketById(id);
  assert.equal(t.status, "closed");
  assert.equal(t.close_reason, "withdrawn");

  // The call moving again must not rewrite a closure that is already recorded.
  db.setServiceCallStage(call.svc_id, "completed", { actor_role: "admin", actor_name: "Ahmed" });
  t = db.getTicketById(id);
  assert.equal(t.status, "closed", "the sync only ever closes an OPEN ticket");
  assert.equal(t.close_reason, "withdrawn", "and never relabels one");
});

test("a request nobody can be reached on is a conversation, not yet a job", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Anonymous", status: "new", audience: "admin", body: "help" });
  // A call's PIN is the last 4 of the phone and an estimate has to go somewhere.
  assert.match(db.convertTicketToServiceCall(id, { category: "other" }).error, /No phone or email/);
  assert.equal(db.getTicketById(id).service_call_id, null, "and nothing was half-created");
});
