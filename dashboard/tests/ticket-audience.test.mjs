// docs/ticketing.md §7 — the AUDIENCE promise. Unticking Customer under "Who can see this ticket"
// makes the staff page say "Internal — hidden from the customer." For one release it was not true:
// `audience` gated the staff queue and customer NOTIFICATION, but the customer's own reads resolved
// on identity alone, so an internal ticket's existence, subject and public replies stayed visible to
// whoever opened it — on exactly the tickets staff had decided to hide. Internal notes were stripped
// (`customerTicketView`), which is what made it easy to miss: the private part was safe, the label
// was not.
//
// So these tests guard the LABEL, not an implementation: every path a customer can learn about a
// ticket through — their list, their thread, a grant link, and mail that arrives uninvited — asks
// `ticketFacesCustomer` first. If one of them stops asking, or the label stops claiming it, this
// file fails.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "tkt-aud-"));
process.env.EMAIL_DISABLED = "1";

import { ticketFacesCustomer, customerTicketView } from "../lib/ticket-status.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// Prose explains what the code must not do; a guard has to read the CODE, not the comment.
const code = (p) => read(p).split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const bodyOf = (src, sig) => {
  const at = src.indexOf(sig);
  assert.ok(at >= 0, `not found: ${sig}`);
  return src.slice(at, src.indexOf("\n}", at));
};

const INTERNAL = "admin,manager";
const FACING = "admin,manager,tech,customer";

test("the predicate: a role list, not a substring, and silence means internal", () => {
  assert.equal(ticketFacesCustomer({ audience: FACING }), true);
  assert.equal(ticketFacesCustomer({ audience: INTERNAL }), false);
  assert.equal(ticketFacesCustomer({ audience: "admin, manager , customer" }), true, "the control writes a joined list; spacing is not meaning");
  // A decorated row carries audienceList; a raw one carries the column. Both are read the same way,
  // because ticket-access.js queries the table directly and db.js decorates.
  assert.equal(ticketFacesCustomer({ audienceList: ["admin", "customer"] }), true);
  assert.equal(ticketFacesCustomer({ audienceList: ["admin"] }), false);
  // Unticking everything is the control saying "nobody", which is the strongest internal there is.
  assert.equal(ticketFacesCustomer({ audience: "" }), false);
  assert.equal(ticketFacesCustomer({}), false);
  assert.equal(ticketFacesCustomer(null), false);
});

test("the UI's claim and the server's rule are the SAME rule", () => {
  // The label is the specification. If someone rewords it, they have to come here and decide.
  const client = read("../app/tickets/[id]/ticket-detail-client.jsx");
  assert.match(client, /Internal — hidden from the customer\./,
    "the audience control still promises the customer cannot see an internal ticket");
  assert.match(client, /Who can see this ticket/);

  // And every customer-side read keeps it. These are the four doors, and each one is checked here
  // because a filter added to only three of them is the bug this file exists for.
  assert.match(bodyOf(code("../lib/db.js"), "export function getTicketsForCustomer("), /ticketFacesCustomer\(t\)/,
    "the customer's own list/thread/project page/upload/file gate all resolve through this one function");
  assert.match(bodyOf(code("../lib/ticket-access.js"), "export function validateTicketGrant("), /ticketFacesCustomer\(/,
    "a grant link has no account to resolve, so it must ask on its own");
  assert.match(bodyOf(code("../lib/ticket-emails.js"), "async function sendToRequester("), /ticketFacesCustomer\(ticket\)/,
    "mail reaches the customer whether or not they go looking");
});

test("a customer's own reads: identity matches, audience refuses", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({
    subject: "Billing dispute — do not discuss with client", status: "open",
    audience: INTERNAL, opened_by_id: 4242, body: "they are disputing the deposit",
  });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_email = ?, requester_phone = ? WHERE id = ?")
    .run("jane@example.com", "(201) 555-0100", id);
  const who = { userId: 4242, email: "jane@example.com", phone: "(201) 555-0100" };

  // All three identity matches hit at once, and all three are overruled.
  assert.equal(db.getTicketsForCustomer(who).some((t) => t.id === id), false, "an internal ticket is not theirs to see");
  assert.equal(db.getTicketsForCustomer({ userId: 4242 }).some((t) => t.id === id), false, "not by account");
  assert.equal(db.getTicketsForCustomer({ email: "jane@example.com" }).some((t) => t.id === id), false, "not by email");
  assert.equal(db.getTicketsForCustomer({ phone: "(201) 555-0100" }).some((t) => t.id === id), false, "not by phone");

  // The ticket itself is untouched — staff still have the whole thing. Hiding is a READ rule.
  const staffSide = db.getTicketById(id);
  assert.equal(staffSide.subject, "Billing dispute — do not discuss with client");
  assert.deepEqual(staffSide.audienceList, ["admin", "manager"]);

  // Ticking Customer back on hands it over, so the rule reverses exactly as the control implies.
  db.updateTicket(id, { audience: FACING });
  assert.equal(db.getTicketsForCustomer(who).some((t) => t.id === id), true, "made customer-facing, it is theirs again");
  assert.ok(customerTicketView(db.getTicketById(id)).subject, "and it renders through the customer whitelist");

  // A customer-facing ticket was never in question; this is the regression half.
  const open = db.createTicket({ subject: "Front door camera is black", status: "new", audience: FACING, body: "black since Sunday" });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_email = ? WHERE id = ?").run("jane@example.com", open);
  assert.equal(db.getTicketsForCustomer({ email: "jane@example.com" }).some((t) => t.id === open), true);
});

test("a grant link dies with the audience, and says only that it does not work", async () => {
  const db = await import("../lib/db.js");
  const { mintTicketGrant, validateTicketGrant, GRANT_MESSAGE } = await import("../lib/ticket-access.js");

  const id = db.createTicket({ subject: "Cutting out", status: "open", audience: FACING, body: "it freezes" });
  const g = mintTicketGrant(id, { email: "ada@example.com" });
  assert.ok(validateTicketGrant(g.token).ok, "a live link on a customer-facing ticket opens it");

  db.updateTicket(id, { audience: INTERNAL });
  const v = validateTicketGrant(g.token);
  assert.equal(v.ok, false, "the office made it internal, so the link stops opening it");
  assert.equal(v.code, "NO_GRANT", "the holder learns the link does not work, not that the thread was reclassified");
  assert.ok(GRANT_MESSAGE.NO_GRANT, "and there is already copy for that");

  // Checked live rather than revoked, so the decision is reversible in one place.
  db.updateTicket(id, { audience: FACING });
  assert.equal(validateTicketGrant(g.token).ok, true, "ticking Customer back restores the link they already hold");
});

test("mail to the requester is refused on an internal ticket, and does NOT burn the claim", async () => {
  const db = await import("../lib/db.js");
  const { emailTicketReply, emailTicketResolved, emailTicketNudge } = await import("../lib/ticket-emails.js");

  const id = db.createTicket({ subject: "Internal escalation", status: "open", audience: INTERNAL, body: "see notes" });
  db.sqliteHandle().prepare("UPDATE tickets SET requester_email = ?, requester_name = ? WHERE id = ?")
    .run("ada@example.com", "Ada", id);
  const t = () => db.getTicketById(id);

  assert.equal((await emailTicketReply(t(), { body: "We fixed it", messageId: 7 })).skipped, "internal");
  assert.equal((await emailTicketResolved(t(), { stamp: "2026-12-15 10:00:00" })).skipped, "internal");
  assert.equal((await emailTicketNudge(t(), { round: 1 })).skipped, "internal");
  assert.equal(db.getTicketEvents(id).length, 0, "nothing was claimed, so nothing is spent");

  // The asymmetry that matters (§6): this guard returns BEFORE the claim, like the demo guard and
  // unlike a dormant mailer — so a ticket made customer-facing again can still send its mail.
  db.updateTicket(id, { audience: FACING });
  const sent = await emailTicketReply(t(), { body: "We fixed it", messageId: 7 });
  assert.equal(sent.skipped, true, "it reached the mailer, which is dormant in tests: a no-op send, not a refusal");
  assert.equal(db.ticketEvent(id, "reply:7")?.result, "not-configured", "and NOW the claim is taken — by the send, not by the refusal");
});
