// docs/ticketing.md §6 — phase 4. Four sends, one claim ledger, and the rule the whole internal/
// public distinction exists for: a note never reaches the customer.
//
// Every write here lands in a THROWAWAY DB_DIR, set before lib/db.js is imported, so the real
// dashboard/data database is never opened.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "tkt-email-"));
process.env.EMAIL_DISABLED = "1";

import { ticketEmailCopy, ticketRecipient } from "../lib/ticket-email-copy.js";
import { TICKET_CLOCK } from "../lib/ticket-status.js";
import { can } from "../lib/roles.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// Prose explains what the code must not do; a guard has to read the CODE, not the comment.
const code = (p) => read(p).split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const senders = read("../lib/ticket-emails.js");
const dbSrc = read("../lib/db.js");
const access = read("../lib/ticket-access.js");
const staffActs = read("../app/tickets/actions.js");
const route = read("../app/api/ticket/route.js");

const ctx = { ticketNo: "TKT-1042", subject: "Front door camera is black", firstName: "Jane", message: "it went black on Sunday" };
const all = (c) => [c.subject, c.heading, c.intro, ...(c.lines || []), c.ctaLabel, c.footNote].filter(Boolean).join("\n");

test("the confirmation gives back their own words, the number, and a way in", () => {
  const c = ticketEmailCopy("opened", ctx);
  const text = all(c);
  assert.match(c.subject, /TKT-1042/, "the number is in the subject line, where a reply keeps it");
  assert.match(text, /it went black on Sunday/, "their request is quoted back so they know we read it");
  assert.match(text, /TKT-1042/);
  assert.equal(c.ctaLabel, "View request");
  assert.match(c.footNote, /without a password/i, "a credential in a link says so");
});

test("the office copy carries what triage needs and nothing it has to go looking for", () => {
  const c = ticketEmailCopy("office", {
    ...ctx, category: "equipment", requesterName: "Jane Smith",
    requesterEmail: "jane@example.com", requesterPhone: "(201) 555-0100", accessId: "ASC0050",
  });
  const text = all(c);
  assert.match(c.subject, /New request — TKT-1042 · Equipment/);
  for (const want of ["Jane Smith", "jane@example.com", "(201) 555-0100", "ASC0050", "it went black on Sunday"]) {
    assert.ok(text.includes(want), `the office was not told: ${want}`);
  }
  assert.equal(c.ctaLabel, "Open ticket");
});

test("a reply quotes the deadline ONLY while the clock is actually running", () => {
  const open = all(ticketEmailCopy("reply", { ...ctx, body: "We've ordered the part.", authorName: "Carlos", pending: false }));
  assert.match(open, /Carlos replied/);
  assert.match(open, /We've ordered the part\./);
  assert.ok(!/closes/.test(open), "a ticket that owes the customer nothing must not threaten to close");

  const asked = all(ticketEmailCopy("reply", { ...ctx, body: "Which door is it?", authorName: "Carlos", pending: true }));
  assert.match(asked, new RegExp(`closes in ${TICKET_CLOCK.autoclose} days`), "and it quotes the number the sweep acts on");
});

test("the nudge counts the days that are LEFT, not the days gone", () => {
  const n = all(ticketEmailCopy("nudge", { ...ctx, ask: "Which door is it?" }));
  assert.match(n, /Which door is it\?/, "it repeats what we asked for");
  assert.match(n, new RegExp(`closes in ${TICKET_CLOCK.autoclose - TICKET_CLOCK.nudge} days`));
  assert.ok(!new RegExp(`closes in ${TICKET_CLOCK.autoclose} days`).test(n), "the nudge is sent mid-clock, not at its start");
});

test("every closure says how to undo it, and only 'no response' explains itself", () => {
  const solved = ticketEmailCopy("resolved", { ...ctx, reason: "answered" });
  assert.match(solved.subject, /solved/);
  assert.match(all(solved), /reopens/i, "a closure the customer disagrees with has a way back");
  assert.ok(!/didn't hear back/i.test(all(solved)), "a solved ticket is not blamed on the customer");

  const quiet = ticketEmailCopy("resolved", { ...ctx, reason: "no_response" });
  assert.match(quiet.subject, /closed/);
  assert.match(all(quiet), /didn't hear back/i);
  assert.match(all(quiet), /reopens/i);
  assert.equal(quiet.ctaLabel, "Reopen");

  const dupe = all(ticketEmailCopy("resolved", { ...ctx, reason: "duplicate" }));
  assert.match(dupe, /Closed as duplicate\./);
  assert.ok(!/didn't hear back/i.test(dupe), "only a silent ticket is closed for silence");
});

test("the requester's own address wins; a project contact is the fallback", () => {
  assert.equal(ticketRecipient({ requester_email: "jane@example.com", requester_name: "jane smith" }).email, "jane@example.com");
  assert.equal(ticketRecipient({ requester_email: "jane@example.com", requester_name: "Jane Smith" }).firstName, "Jane");
  assert.equal(ticketRecipient({ project_email: "owner@example.com", project_customer: "Buck N Up" }).email, "owner@example.com");
  assert.equal(ticketRecipient({ requester_email: "jane@example.com", project_email: "owner@example.com" }).email, "jane@example.com");
  assert.equal(ticketRecipient({ subject: "internal only" }), null, "an internal ticket has nobody to write to, which is not an error");
  assert.equal(ticketRecipient(null), null);
});

// A test run must never reach a real inbox, and a seeded @journey-test.local address is how a test
// run is recognised. Every recipient list in lib/email.js dropped them EXCEPT the office one, which
// read the users table raw — so a local demo-admin received every office send, and on a configured
// host that is a hard bounce against our own sending domain on every ticket and appointment.
test("every recipient list in email.js passes through the one demo-address rule", () => {
  const email = read("../lib/email.js");
  assert.match(email, /const DEMO_ADDR = \/@journey-test\\\.local\$\/i;/, "one definition");
  assert.match(email, /export const isDemoAddress = \(e\) => DEMO_ADDR\.test\(String\(e \|\| ""\)\.trim\(\)\);/);

  // The office list — the one that was missing it.
  const at = email.indexOf("export async function sendOfficeEmail(");
  const body = email.slice(at, email.indexOf("\n}", at));
  assert.match(body, /getUserEmailsByRoles\(\["admin", "manager"\]\)[\s\S]{0,160}!isDemoAddress\(u\.email\)/,
    "office mail must not be sent to a seeded test account");

  // And the customer BCC list, which builds the office copy on every customer send.
  const bat = email.indexOf("export async function customerCopyBcc(");
  assert.ok(bat > 0);
  const admins = email.slice(email.indexOf("async function adminNotifyRecipients("), bat);
  assert.match(admins, /!isDemoAddress\(e\)/);

  // The ticket sender uses the same rule rather than its own copy of the regex.
  assert.match(senders, /isDemoAddress\(to\.email\)\) return \{ skipped: "demo" \}/);
  assert.ok(!/journey-test/.test(code("../lib/ticket-emails.js")), "no second copy of the pattern");
  assert.ok(!/journey-test/.test(code("../lib/ticket-email-copy.js")));
});

test("an internal note is REFUSED by the sender, not filtered out of it", () => {
  const at = senders.indexOf("export async function emailTicketReply(");
  const body = senders.slice(at, senders.indexOf("\n}", at));
  assert.match(body, /if \(internal\) return \{ skipped: "internal-note" \}/,
    "a caller that gets the flag wrong must fail loudly, not mail a private note");
  // Nothing in the module takes a note as input anywhere else.
  assert.ok(!/internal:\s*(1|true)/.test(code("../lib/ticket-emails.js")));
  // And the customer's own surfaces have no email sender at all to get wrong.
  for (const p of ["../app/t/[token]/actions.js", "../app/my-tickets/actions.js"]) {
    assert.ok(!/ticket-emails|sendEmail/.test(code(p)), `${p} reaches the mailer`);
  }
});

test("the staff composer emails a public reply and logs a note instead", () => {
  const at = staffActs.indexOf("export async function postMessageAction(");
  const body = staffActs.slice(at, staffActs.indexOf("\nexport ", at + 10));
  assert.match(body, /if \(!internal\) \{[\s\S]*emailTicketReply/, "a public reply reaches the customer");
  assert.match(body, /\} else \{[\s\S]*logTicketEvent/, "a note is history, not mail");
  assert.match(body, /const after = getTicketById\(ticketId\)/, "re-read: the ladder moved underneath it");
});

test("solved tells the customer; the quiet solved → closed tidy-up does not", () => {
  const at = staffActs.indexOf("export async function updateTicketAction(");
  const body = staffActs.slice(at, staffActs.indexOf("\nexport ", at + 10));
  assert.match(body, /now === "solved" \|\| \(now === "closed" && was !== "solved"\)/,
    "one email per outcome — a second about the same outcome is noise");
  assert.match(body, /emailTicketResolved/);
  assert.match(route, /emailTicketOpened\(ticket, \{ message: f\.message \}\)/, "intake sends 1 + 2");
});

test("the office is claimed separately, so a quiet customer inbox never silences triage", () => {
  const at = senders.indexOf("export async function emailTicketOpened(");
  const body = senders.slice(at, senders.indexOf("\n}", at));
  assert.match(body, /"opened:customer"/);
  assert.match(body, /"opened:office"/);
  assert.ok(body.indexOf('"opened:office"') > body.indexOf('"opened:customer"'));
});

test("a failed send gives the claim back; a SKIPPED one does not", () => {
  const at = senders.indexOf("export async function onceForTicket(");
  const body = senders.slice(at, senders.indexOf("\n}\n", at));
  assert.match(body, /if \(!claimTicketEvent\(ticketId, key\)\) return \{ skipped: "already-sent", key \}/,
    "the claim is taken BEFORE the send");
  assert.match(body, /if \(!ok && !skipped\) \{[^}]*releaseTicketEvent/, "only a genuine failure is retryable");
  assert.match(body, /noteTicketEvent\(ticketId, key, ok \? "sent"/,
    "the result is recorded — phase 5 may only auto-close on a nudge that genuinely sent");
});

test("several of a requester's links stay live, so an older email of ours still opens", () => {
  assert.match(access, /export const GRANT_KEEP_LIVE = \d+/);
  const at = access.indexOf("export function mintTicketGrant(");
  const body = access.slice(at, access.indexOf("\n}", at));
  assert.match(body, /id NOT IN \(SELECT id FROM ticket_grants/, "only the oldest beyond the cap are retired");
  assert.match(body, /ORDER BY id DESC LIMIT \?/);
  // The plaintext is unrecoverable by design, so an existing grant can never be re-sent — which is
  // exactly why a second link has to be allowed to exist.
  assert.match(senders, /mintTicketGrant\(ticket\.id, \{ email \}\)/);
});

test("the claim ledger is one row per ticket per key — in the actual database", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Claim test", status: "new", audience: "admin" });
  assert.ok(id > 0);
  assert.equal(db.claimTicketEvent(id, "opened:customer"), true, "the first caller wins");
  assert.equal(db.claimTicketEvent(id, "opened:customer"), false, "the second never sends");
  assert.equal(db.ticketEventClaimed(id, "opened:customer"), true);
  db.noteTicketEvent(id, "opened:customer", "sent");
  assert.equal(db.getTicketEvents(id).find((e) => e.key === "opened:customer").result, "sent");

  // A failure hands the claim back, so the next attempt may try.
  assert.equal(db.claimTicketEvent(id, "reply:7"), true);
  db.releaseTicketEvent(id, "reply:7");
  assert.equal(db.claimTicketEvent(id, "reply:7"), true, "a released claim is retryable");

  // A different key on the same ticket, and the same key on another ticket, are both free.
  assert.equal(db.claimTicketEvent(id, "pending_nudge:2"), true);
  const other = db.createTicket({ subject: "Another", status: "new", audience: "admin" });
  assert.equal(db.claimTicketEvent(other, "opened:customer"), true);
  assert.ok(db.getTicketEvents(id).length >= 3);
});

test("addTicketMessage hands back the id a send is claimed against", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Message id", status: "new", audience: "admin", body: "opening words" });
  const mid = db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "a public reply" });
  assert.ok(Number(mid) > 0, "without it, two replies could share one claim key");
  const mid2 = db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "another", internal: 1 });
  assert.notEqual(mid, mid2);
});

test("ticket_events is the ledger customer_email_log cannot be", () => {
  assert.match(dbSrc, /CREATE TABLE IF NOT EXISTS ticket_events/);
  assert.match(dbSrc, /CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_events_claim ON ticket_events\(ticket_id, key\)/,
    "the unique index is what makes an action unrepeatable");
  const at = dbSrc.indexOf("export function claimTicketEvent(");
  assert.match(dbSrc.slice(at, dbSrc.indexOf("\n}", at)), /INSERT OR IGNORE INTO ticket_events/, "the claim IS the insert");
  // A ticket may have no project, which is the whole reason this table exists.
  assert.ok(!/claimCustomerEmail\(/.test(code("../lib/ticket-emails.js")), "the project ledger is not reused for tickets");
});

// Found while tracing phase 4 with a customer session still signed in: the staff queue gated on the
// ticket's AUDIENCE, and every customer-facing ticket lists "customer" in it — so a signed-in
// customer could read the whole queue, and post into any ticket by id.
test("the staff queue is staff furniture — a customer never reaches it", () => {
  for (const role of ["admin", "manager", "sales", "tech", "readonly"]) {
    assert.equal(can(role, "ticket.queue.view"), true, `${role} works the queue`);
  }
  for (const role of ["customer", "vendor"]) {
    assert.equal(can(role, "ticket.queue.view"), false, `${role} must not see the office's queue`);
    assert.equal(can(role, "ticket.reply"), false);
  }
  // readonly is an auditor: the whole queue, and not one keystroke into it.
  assert.equal(can("readonly", "ticket.reply"), false, "view-everything-act-nothing");
  assert.equal(can("tech", "ticket.reply"), true);

  const list = read("../app/tickets/page.jsx"), detail = read("../app/tickets/[id]/page.jsx");
  assert.match(list, /if \(!can\(user\.role, "ticket\.queue\.view"\)\) redirect\("\/my-tickets"\)/);
  assert.match(detail, /if \(!can\(user\.role, "ticket\.queue\.view"\)\) redirect\(`\/my-tickets\/\$\{id\}`\)/,
    "sent to their own copy of it, not to a refusal that confirms the ticket exists");
  // Being signed in was never enough for the composer.
  const at = staffActs.indexOf("export async function postMessageAction(");
  assert.match(staffActs.slice(at, staffActs.indexOf("if (!String(body", at)),
    /if \(!can\(actor\.role, "ticket\.reply"\)\) return \{ error: "Unauthorized\." \}/);
});
